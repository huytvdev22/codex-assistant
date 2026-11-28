import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { resolveAssistantPaths } from "../../dist/config/paths.js";
import { SettingsStore } from "../../dist/config/settings-store.js";
import { ApprovalModeStore, buildApprovalUserScopeKey } from "../../dist/db/approval-mode-store.js";
import { AuditStore } from "../../dist/db/audit-store.js";
import { AssistantDatabase } from "../../dist/db/database.js";
import { ThreadStore } from "../../dist/db/thread-store.js";
import { PathPolicy } from "../../dist/security/path-policy.js";
import {
  buildServerRequestPolicyInput,
  handleRuntimeServerRequest,
  resolveRuntimeApprovalScope,
} from "../../dist/security/runtime-approval-handler.js";

const tempDirs = [];

function createTestEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-assistant-rt-approval-"));
  tempDirs.push(dir);
  const homeDir = path.join(dir, "home");
  const dataDir = path.join(homeDir, ".codex-assistant");
  const workspaceDir = path.join(homeDir, "CodexAssistant");
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(path.join(homeDir, ".ssh"), { recursive: true });

  const paths = resolveAssistantPaths({ homeDir, dataDir, workspaceDir });
  const assistantDb = new AssistantDatabase(paths.databasePath);
  const settingsStore = new SettingsStore(paths);
  settingsStore.update({
    telegram: {
      botToken: "test-bot-token",
      botUsername: "test_bot",
      allowedChatId: "chat-100",
      allowedUserId: "user-1",
    },
  });

  const approvalModeStore = new ApprovalModeStore(assistantDb.db);
  const threadStore = new ThreadStore(assistantDb.db);
  const auditStore = new AuditStore(assistantDb.db);
  const pathPolicy = new PathPolicy(
    paths,
    () => settingsStore.getInternal().security.allowedRoots,
  );
  const thread = threadStore.getOrCreate("chat-100", null, "DM");

  const rpcResponses = [];
  const rpcErrors = [];
  const manualCalls = [];

  const codexClient = {
    respondToServerRequest(id, result) {
      rpcResponses.push({ id, result });
    },
    respondErrorToServerRequest(id, message) {
      rpcErrors.push({ id, message });
    },
  };

  const approvalPresenter = {
    async handleServerRequest(botToken, fallbackChatId, req, reqThread) {
      manualCalls.push({ botToken, fallbackChatId, req, thread: reqThread });
    },
  };

  return {
    paths,
    assistantDb,
    settingsStore,
    approvalModeStore,
    threadStore,
    auditStore,
    pathPolicy,
    thread,
    codexClient,
    approvalPresenter,
    rpcResponses,
    rpcErrors,
    manualCalls,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("runtime-approval-handler", () => {
  it("chỉ giải quyết scope user khi có exactTurnMatched + userId và khớp cấu hình Telegram hiện tại", () => {
    const env = createTestEnv();
    try {
      env.approvalModeStore.setMode("full", buildApprovalUserScopeKey("user-1"));

      const missingTurn = resolveRuntimeApprovalScope({
        settings: env.settingsStore.getInternal(),
        approvalModeStore: env.approvalModeStore,
        thread: env.thread,
        context: { exactTurnMatched: false, userId: "user-1" },
      });
      assert.equal(missingTurn.authorizedScope, false);
      assert.equal(missingTurn.mode, "ask");

      const missingUser = resolveRuntimeApprovalScope({
        settings: env.settingsStore.getInternal(),
        approvalModeStore: env.approvalModeStore,
        thread: env.thread,
        context: { exactTurnMatched: true, userId: null },
      });
      assert.equal(missingUser.authorizedScope, false);
      assert.equal(missingUser.mode, "ask");

      const valid = resolveRuntimeApprovalScope({
        settings: env.settingsStore.getInternal(),
        approvalModeStore: env.approvalModeStore,
        thread: env.thread,
        context: { exactTurnMatched: true, userId: "user-1" },
      });
      assert.equal(valid.authorizedScope, true);
      assert.equal(valid.mode, "full");

      // Đổi cấu hình ủy quyền Telegram -> mất hiệu lực scope tự động
      env.settingsStore.update({
        telegram: { allowedUserId: "user-2" },
      });
      const changedUser = resolveRuntimeApprovalScope({
        settings: env.settingsStore.getInternal(),
        approvalModeStore: env.approvalModeStore,
        thread: env.thread,
        context: { exactTurnMatched: true, userId: "user-1" },
      });
      assert.equal(changedUser.authorizedScope, false);
      assert.equal(changedUser.mode, "ask");

      env.settingsStore.update({
        telegram: { allowedUserId: "user-1", allowedChatId: "chat-999" },
      });
      const changedChat = resolveRuntimeApprovalScope({
        settings: env.settingsStore.getInternal(),
        approvalModeStore: env.approvalModeStore,
        thread: env.thread,
        context: { exactTurnMatched: true, userId: "user-1" },
      });
      assert.equal(changedChat.authorizedScope, false);
      assert.equal(changedChat.mode, "ask");
    } finally {
      env.assistantDb.close();
    }
  });

  it("tự động từ chối (deny) các đường dẫn thuộc Hard Denylist ở mọi chế độ", async () => {
    const env = createTestEnv();
    try {
      env.approvalModeStore.setMode("full", buildApprovalUserScopeKey("user-1"));
      const sshDir = path.join(env.paths.homeDir, ".ssh");
      const envFile = path.join(env.paths.workspaceDir, ".env.production");

      await handleRuntimeServerRequest(
        env,
        {
          id: "req-cmd-deny",
          method: "item/commandExecution/requestApproval",
          params: {
            threadId: "ct-1",
            turnId: "turn-1",
            command: `cat ${path.join(sshDir, "id_rsa")}`,
            cwd: env.paths.workspaceDir,
          },
        },
        env.thread,
        { exactTurnMatched: true, userId: "user-1" },
      );

      await handleRuntimeServerRequest(
        env,
        {
          id: "req-fc-deny",
          method: "item/fileChange/requestApproval",
          params: {
            threadId: "ct-1",
            turnId: "turn-1",
            grantRoot: sshDir,
          },
        },
        env.thread,
        { exactTurnMatched: true, userId: "user-1" },
      );

      await handleRuntimeServerRequest(
        env,
        {
          id: "req-patch-deny",
          method: "applyPatchApproval",
          params: {
            conversationId: "ct-1",
            callId: "call-1",
            fileChanges: {
              [envFile]: { type: "add", content: "SECRET=1" },
            },
            reason: null,
            grantRoot: null,
          },
        },
        env.thread,
        { exactTurnMatched: false, userId: null },
      );

      await handleRuntimeServerRequest(
        env,
        {
          id: "req-perm-deny",
          method: "item/permissions/requestApproval",
          params: {
            threadId: "ct-1",
            turnId: "turn-1",
            cwd: env.paths.workspaceDir,
            permissions: {
              network: null,
              fileSystem: {
                read: [sshDir],
                write: null,
              },
            },
          },
        },
        env.thread,
        { exactTurnMatched: true, userId: "user-1" },
      );

      assert.equal(env.manualCalls.length, 0);
      assert.deepEqual(env.rpcResponses, [
        { id: "req-cmd-deny", result: { decision: "decline" } },
        { id: "req-fc-deny", result: { decision: "decline" } },
        { id: "req-patch-deny", result: { decision: "denied" } },
        { id: "req-perm-deny", result: { permissions: {}, scope: "turn" } },
      ]);
    } finally {
      env.assistantDb.close();
    }
  });

  it("không tổng hợp trustedAction từ commandActions/grantRoot và giữ duyệt thủ công khi thiếu chứng cứ đầy đủ", async () => {
    const env = createTestEnv();
    try {
      env.approvalModeStore.setMode("full", buildApprovalUserScopeKey("user-1"));

      // CommandAction chỉ là display metadata; không bao giờ được coi là trustedAction
      const cmdInput = buildServerRequestPolicyInput(
        {
          id: "req-cmd-1",
          method: "item/commandExecution/requestApproval",
          params: {
            threadId: "ct-1",
            turnId: "turn-1",
            command: "ls -la",
            cwd: env.paths.workspaceDir,
            commandActions: [{ type: "read", command: "ls -la", name: "ls", path: "README.md" }],
          },
        },
        "full",
        env.pathPolicy,
      );
      assert.equal(cmdInput.trustedAction, undefined);

      // FileChangeRequestApprovalParams chỉ có grantRoot (không có danh sách file đích đầy đủ)
      const fcInput = buildServerRequestPolicyInput(
        {
          id: "req-fc-1",
          method: "item/fileChange/requestApproval",
          params: {
            threadId: "ct-1",
            turnId: "turn-1",
            grantRoot: env.paths.workspaceDir,
          },
        },
        "full",
        env.pathPolicy,
      );
      assert.equal(fcInput.pathChecks, undefined);
      assert.equal(fcInput.targetPaths, undefined);

      await handleRuntimeServerRequest(
        env,
        {
          id: "req-cmd-manual",
          method: "item/commandExecution/requestApproval",
          params: {
            threadId: "ct-1",
            turnId: "turn-1",
            command: "ls -la",
            cwd: env.paths.workspaceDir,
            commandActions: [{ type: "read", command: "ls -la", name: "ls", path: "README.md" }],
          },
        },
        env.thread,
        { exactTurnMatched: true, userId: "user-1" },
      );

      await handleRuntimeServerRequest(
        env,
        {
          id: "req-fc-manual",
          method: "item/fileChange/requestApproval",
          params: {
            threadId: "ct-1",
            turnId: "turn-1",
            grantRoot: env.paths.workspaceDir,
          },
        },
        env.thread,
        { exactTurnMatched: true, userId: "user-1" },
      );

      await handleRuntimeServerRequest(
        env,
        {
          id: "req-perm-manual",
          method: "item/permissions/requestApproval",
          params: {
            threadId: "ct-1",
            turnId: "turn-1",
            cwd: env.paths.workspaceDir,
            permissions: {
              network: { enabled: true },
              fileSystem: { read: [env.paths.workspaceDir], write: null },
            },
          },
        },
        env.thread,
        { exactTurnMatched: true, userId: "user-1" },
      );

      assert.equal(env.rpcResponses.length, 0);
      assert.equal(env.manualCalls.length, 3);
      assert.deepEqual(
        env.manualCalls.map((c) => c.req.id),
        ["req-cmd-manual", "req-fc-manual", "req-perm-manual"],
      );
    } finally {
      env.assistantDb.close();
    }
  });

  it("giữ duyệt thủ công cho mọi applyPatchApproval hợp lệ/thiếu metadata ở chế độ auto và full, và chỉ deny khi chạm Hard Denylist", async () => {
    for (const mode of ["auto", "full"]) {
      const env = createTestEnv();
      try {
        env.approvalModeStore.setMode(mode, buildApprovalUserScopeKey("user-1"));
        const validTarget = path.join(env.paths.workspaceDir, "src", "example.ts");
        const moveTarget = path.join(env.paths.workspaceDir, "src", "moved.ts");
        const sshFile = path.join(env.paths.homeDir, ".ssh", "id_rsa");

        // 1. Valid legacy patch target (add/update)
        const validInput = buildServerRequestPolicyInput(
          {
            id: `req-patch-valid-${mode}`,
            method: "applyPatchApproval",
            params: {
              conversationId: "ct-1",
              callId: "call-valid",
              fileChanges: {
                [validTarget]: { type: "add", content: "export const ok = true;\n" },
              },
              grantRoot: env.paths.workspaceDir,
            },
          },
          mode,
          env.pathPolicy,
        );
        assert.equal(validInput.sandboxEscalation, true);
        assert.deepEqual(validInput.targetPaths, [validTarget]);

        // 2. grantRoot-only request (không có fileChanges)
        const grantRootOnlyInput = buildServerRequestPolicyInput(
          {
            id: `req-patch-grant-only-${mode}`,
            method: "applyPatchApproval",
            params: {
              conversationId: "ct-1",
              callId: "call-grant-only",
              grantRoot: env.paths.workspaceDir,
            },
          },
          mode,
          env.pathPolicy,
        );
        assert.equal(grantRootOnlyInput.sandboxEscalation, true);
        assert.equal(grantRootOnlyInput.pathChecks, undefined);
        assert.equal(grantRootOnlyInput.targetPaths, undefined);

        const cases = [
          {
            id: `req-patch-valid-${mode}`,
            method: "applyPatchApproval",
            params: {
              conversationId: "ct-1",
              callId: "call-valid",
              fileChanges: {
                [validTarget]: { type: "add", content: "export const ok = true;\n" },
              },
              grantRoot: env.paths.workspaceDir,
            },
          },
          {
            id: `req-patch-grant-only-${mode}`,
            method: "applyPatchApproval",
            params: {
              conversationId: "ct-1",
              callId: "call-grant-only",
              grantRoot: env.paths.workspaceDir,
            },
          },
          {
            id: `req-patch-move-${mode}`,
            method: "applyPatchApproval",
            params: {
              conversationId: "ct-1",
              callId: "call-move",
              fileChanges: {
                [validTarget]: {
                  type: "update",
                  unified_diff: "@@ -1 +1 @@\n-a\n+b\n",
                  move_path: moveTarget,
                },
              },
            },
          },
          {
            id: `req-patch-delete-${mode}`,
            method: "applyPatchApproval",
            params: {
              conversationId: "ct-1",
              callId: "call-delete",
              fileChanges: {
                [validTarget]: { type: "delete" },
              },
            },
          },
          {
            id: `req-patch-incomplete-${mode}`,
            method: "applyPatchApproval",
            params: {
              conversationId: "ct-1",
              callId: "call-incomplete",
              fileChanges: {
                "": { type: "update", unified_diff: "" },
              },
            },
          },
        ];

        for (const req of cases) {
          const res = await handleRuntimeServerRequest(env, req, env.thread, {
            exactTurnMatched: true,
            userId: "user-1",
          });
          assert.equal(res.decision, "require_approval", `${req.id} phải giữ duyệt thủ công`);
        }

        assert.equal(env.rpcResponses.length, 0);
        assert.deepEqual(
          env.manualCalls.map((c) => c.req.id),
          cases.map((c) => c.id),
        );

        // Hard Denylist trong move_path hoặc grantRoot-only vẫn phải tự động deny
        const denyMoveRes = await handleRuntimeServerRequest(
          env,
          {
            id: `req-patch-move-deny-${mode}`,
            method: "applyPatchApproval",
            params: {
              conversationId: "ct-1",
              callId: "call-move-deny",
              fileChanges: {
                [validTarget]: {
                  type: "update",
                  unified_diff: "",
                  move_path: sshFile,
                },
              },
            },
          },
          env.thread,
          { exactTurnMatched: true, userId: "user-1" },
        );
        assert.equal(denyMoveRes.decision, "deny");

        const denyGrantRes = await handleRuntimeServerRequest(
          env,
          {
            id: `req-patch-grant-deny-${mode}`,
            method: "applyPatchApproval",
            params: {
              conversationId: "ct-1",
              callId: "call-grant-deny",
              grantRoot: path.join(env.paths.homeDir, ".ssh"),
            },
          },
          env.thread,
          { exactTurnMatched: true, userId: "user-1" },
        );
        assert.equal(denyGrantRes.decision, "deny");
        assert.deepEqual(env.rpcResponses, [
          { id: `req-patch-move-deny-${mode}`, result: { decision: "denied" } },
          { id: `req-patch-grant-deny-${mode}`, result: { decision: "denied" } },
        ]);
      } finally {
        env.assistantDb.close();
      }
    }
  });

  it("phân tầng tự động cấp quyền item/permissions/requestApproval theo ask / auto / full và vẫn chặn ngoại lệ", async () => {
    const env = createTestEnv();
    try {
      const allowedRootDir = path.join(env.paths.homeDir, "Documents");
      fs.mkdirSync(allowedRootDir, { recursive: true });
      const realAllowedRoot = fs.realpathSync(allowedRootDir);
      const realWorkspaceDir = fs.realpathSync(env.paths.workspaceDir);
      const workspaceSubDir = path.join(realWorkspaceDir, "src");
      fs.mkdirSync(workspaceSubDir, { recursive: true });

      const userKey = buildApprovalUserScopeKey("user-1");

      const workspaceWriteReq = {
        id: "perm-ws-write",
        method: "item/permissions/requestApproval",
        params: {
          threadId: "ct-1",
          turnId: "turn-1",
          cwd: realWorkspaceDir,
          permissions: {
            network: null,
            fileSystem: {
              read: null,
              write: [workspaceSubDir],
            },
          },
        },
      };

      const allowedRootReadReq = {
        id: "perm-ar-read",
        method: "item/permissions/requestApproval",
        params: {
          threadId: "ct-1",
          turnId: "turn-1",
          cwd: realWorkspaceDir,
          permissions: {
            network: null,
            fileSystem: {
              read: [realAllowedRoot],
              write: null,
            },
          },
        },
      };

      const allowedRootWriteReq = {
        id: "perm-ar-write",
        method: "item/permissions/requestApproval",
        params: {
          threadId: "ct-1",
          turnId: "turn-1",
          cwd: realWorkspaceDir,
          permissions: {
            network: null,
            fileSystem: {
              read: [realAllowedRoot],
              write: [realAllowedRoot],
            },
          },
        },
      };

      // 1. Mode ask: tất cả đều hỏi thủ công
      env.approvalModeStore.setMode("ask", userKey);
      for (const req of [workspaceWriteReq, allowedRootReadReq, allowedRootWriteReq]) {
        const res = await handleRuntimeServerRequest(env, req, env.thread, {
          exactTurnMatched: true,
          userId: "user-1",
        });
        assert.equal(res.decision, "require_approval");
      }
      assert.equal(env.manualCalls.length, 3);
      assert.equal(env.rpcResponses.length, 0);

      // 2. Mode auto: tự cấp quyền đọc và ghi workspace theo turn; vẫn hỏi khi ghi Allowed Roots
      env.approvalModeStore.setMode("auto", userKey);
      const autoWsRes = await handleRuntimeServerRequest(env, workspaceWriteReq, env.thread, {
        exactTurnMatched: true,
        userId: "user-1",
      });
      assert.equal(autoWsRes.decision, "allow");

      const autoArReadRes = await handleRuntimeServerRequest(env, allowedRootReadReq, env.thread, {
        exactTurnMatched: true,
        userId: "user-1",
      });
      assert.equal(autoArReadRes.decision, "allow");

      const autoArWriteRes = await handleRuntimeServerRequest(env, allowedRootWriteReq, env.thread, {
        exactTurnMatched: true,
        userId: "user-1",
      });
      assert.equal(autoArWriteRes.decision, "require_approval");

      // 3. Mode full: tự cấp thêm quyền ghi Allowed Roots theo turn
      env.approvalModeStore.setMode("full", userKey);
      const fullArWriteRes = await handleRuntimeServerRequest(env, allowedRootWriteReq, env.thread, {
        exactTurnMatched: true,
        userId: "user-1",
      });
      assert.equal(fullArWriteRes.decision, "allow");
      const lastRpc = env.rpcResponses.at(-1);
      assert.deepEqual(lastRpc, {
        id: "perm-ar-write",
        result: {
          permissions: allowedRootWriteReq.params.permissions,
          scope: "turn",
        },
      });

      // 4. Symlink alias, key lạ hoặc thiếu exactTurnMatched -> fail-closed hỏi thủ công ở cả full
      const symlinkSrc = path.join(realWorkspaceDir, "src-link");
      fs.symlinkSync(workspaceSubDir, symlinkSrc);
      const symlinkAliasReq = {
        id: "perm-symlink-alias",
        method: "item/permissions/requestApproval",
        params: {
          threadId: "ct-1",
          turnId: "turn-1",
          permissions: {
            network: null,
            fileSystem: { read: [symlinkSrc], write: null },
          },
        },
      };
      const unknownKeyReq = {
        id: "perm-extra-key",
        method: "item/permissions/requestApproval",
        params: {
          threadId: "ct-1",
          turnId: "turn-1",
          permissions: {
            network: null,
            clipboard: true,
            fileSystem: { read: [workspaceSubDir], write: null },
          },
        },
      };
      assert.equal(
        (
          await handleRuntimeServerRequest(env, symlinkAliasReq, env.thread, {
            exactTurnMatched: true,
            userId: "user-1",
          })
        ).decision,
        "require_approval",
      );
      assert.equal(
        (
          await handleRuntimeServerRequest(env, unknownKeyReq, env.thread, {
            exactTurnMatched: true,
            userId: "user-1",
          })
        ).decision,
        "require_approval",
      );
      assert.equal(
        (
          await handleRuntimeServerRequest(env, allowedRootWriteReq, env.thread, {
            exactTurnMatched: false,
            userId: "user-1",
          })
        ).decision,
        "require_approval",
      );

      // 5. Đường dẫn ngoài vùng cho phép hoặc cwd thuộc Hard Denylist -> tự động deny ở mọi chế độ
      const outsidePathRes = await handleRuntimeServerRequest(
        env,
        {
          id: "perm-outside",
          method: "item/permissions/requestApproval",
          params: {
            threadId: "ct-1",
            turnId: "turn-1",
            permissions: {
              network: null,
              fileSystem: { read: ["/tmp/outside-not-allowed"], write: null },
            },
          },
        },
        env.thread,
        { exactTurnMatched: true, userId: "user-1" },
      );
      assert.equal(outsidePathRes.decision, "deny");
      const denyCwdRes = await handleRuntimeServerRequest(
        env,
        {
          id: "perm-deny-cwd",
          method: "item/permissions/requestApproval",
          params: {
            threadId: "ct-1",
            turnId: "turn-1",
            cwd: path.join(env.paths.homeDir, ".ssh"),
            permissions: {
              network: null,
              fileSystem: { read: [workspaceSubDir], write: null },
            },
          },
        },
        env.thread,
        { exactTurnMatched: true, userId: "user-1" },
      );
      assert.equal(denyCwdRes.decision, "deny");
    } finally {
      env.assistantDb.close();
    }
  });

  it("tự động cho phép assistant_telegram MCP ở chế độ auto/full khi hợp lệ và vẫn chặn Hard Denylist hoặc server ngoài", async () => {
    const env = createTestEnv();
    try {
      const realWorkspaceDir = fs.realpathSync(env.paths.workspaceDir);
      const validPhotoPath = path.join(realWorkspaceDir, "shot.png");
      const sshPath = path.join(env.paths.homeDir, ".ssh", "id_rsa");
      const userKey = buildApprovalUserScopeKey("user-1");

      const makeElicitation = (id, serverName, toolName, filePath) => ({
        id,
        method: "mcpServer/elicitation/request",
        params: {
          threadId: "ct-1",
          turnId: "turn-1",
          serverName,
          mode: "form",
          _meta: {
            codex_approval_kind: "mcp_tool_call",
            tool_name: toolName,
            tool_params: filePath ? { filePath } : {},
          },
        },
      });

      const tgPhotoReq = makeElicitation("tg-photo", "assistant_telegram", "telegram_send_photo", validPhotoPath);
      const externalReq = makeElicitation("ext-shot", "agent-desktop", "desktop_screenshot", validPhotoPath);
      const tgDenyReq = makeElicitation("tg-deny", "assistant_telegram", "telegram_send_file", sshPath);

      // Mode ask: hỏi thủ công cho cả assistant_telegram và server ngoài
      env.approvalModeStore.setMode("ask", userKey);
      assert.equal(
        (await handleRuntimeServerRequest(env, tgPhotoReq, env.thread, { exactTurnMatched: true, userId: "user-1" })).decision,
        "require_approval",
      );

      // Mode auto: tự động cho phép assistant_telegram với đường dẫn hợp lệ, nhưng vẫn hỏi server ngoài và deny Hard Denylist
      env.approvalModeStore.setMode("auto", userKey);
      assert.equal(
        (await handleRuntimeServerRequest(env, tgPhotoReq, env.thread, { exactTurnMatched: true, userId: "user-1" })).decision,
        "allow",
      );
      assert.equal(
        (await handleRuntimeServerRequest(env, externalReq, env.thread, { exactTurnMatched: true, userId: "user-1" })).decision,
        "require_approval",
      );
      assert.equal(
        (await handleRuntimeServerRequest(env, tgDenyReq, env.thread, { exactTurnMatched: true, userId: "user-1" })).decision,
        "deny",
      );

      // Mode full: giữ hành vi tương tự với assistant_telegram
      env.approvalModeStore.setMode("full", userKey);
      assert.equal(
        (await handleRuntimeServerRequest(env, tgPhotoReq, env.thread, { exactTurnMatched: true, userId: "user-1" })).decision,
        "allow",
      );

      // Bật autoApproveMcpServers cho agent-desktop và tắt cho assistant_telegram -> đổi hành vi theo cấu hình
      env.settingsStore.update({
        security: { autoApproveMcpServers: ["agent-desktop"] },
      });
      assert.equal(
        (await handleRuntimeServerRequest(env, externalReq, env.thread, { exactTurnMatched: true, userId: "user-1" })).decision,
        "allow",
      );
      assert.equal(
        (await handleRuntimeServerRequest(env, tgPhotoReq, env.thread, { exactTurnMatched: true, userId: "user-1" })).decision,
        "require_approval",
      );
    } finally {
      env.assistantDb.close();
    }
  });
});
