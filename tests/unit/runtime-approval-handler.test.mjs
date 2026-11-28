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
});
