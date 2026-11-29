import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CodexAppServerClient } from "../../dist/codex/codex-app-server-client.js";
import { TurnQueueManager } from "../../dist/codex/turn-queue-manager.js";
import { CodexHomeSynchronizer } from "../../dist/config/codex-home-sync.js";
import { resolveAssistantPaths } from "../../dist/config/paths.js";
import { SettingsStore } from "../../dist/config/settings-store.js";
import { ApprovalStore } from "../../dist/db/approval-store.js";
import { AuditStore } from "../../dist/db/audit-store.js";
import { AssistantDatabase } from "../../dist/db/database.js";
import { TelegramStateStore } from "../../dist/db/telegram-state-store.js";
import { ThreadStore } from "../../dist/db/thread-store.js";
import { TurnLogStore } from "../../dist/db/turn-log-store.js";
import { MemoryLoader } from "../../dist/memory/memory-loader.js";
import { PathPolicy } from "../../dist/security/path-policy.js";
import { ApprovalPresenter } from "../../dist/telegram/approval-presenter.js";
import { InboxDownloader } from "../../dist/telegram/inbox-downloader.js";
import { TelegramApiClient } from "../../dist/telegram/telegram-api-client.js";
import { TelegramBotService } from "../../dist/telegram/telegram-bot-service.js";

async function waitFor(fn, timeoutMs = 6000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Timeout chờ điều kiện test");
}

function writeMockCodexActivityServer(filePath) {
  const code = `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
let tSeq = 1;
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "mock" } }) + "\\n");
    return;
  }
  if (msg.method === "thread/start") {
    const id = "thr_" + (tSeq++);
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { thread: { id }, model: msg.params?.model || "gpt-5.4", reasoningEffort: "high" } }) + "\\n");
    return;
  }
  if (msg.method === "turn/start") {
    const turnId = "turn_act_" + (tSeq++);
    const threadId = msg.params.threadId;
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: turnId } } }) + "\\n");

    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "model/rerouted",
        params: { threadId, turnId, fromModel: "gpt-5.4", toModel: "gpt-5.4-turbo", reason: "capacity" }
      }) + "\\n");

      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "item/started",
        params: {
          threadId,
          turnId,
          item: {
            id: "cmd_1",
            type: "commandExecution",
            command: "cat package.json",
            commandActions: [{ type: "read", command: "cat", name: "package.json", path: "package.json" }]
          }
        }
      }) + "\\n");
    }, 20);

    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          threadId,
          turnId,
          item: {
            id: "cmd_1",
            type: "commandExecution",
            command: "cat package.json",
            commandActions: [{ type: "read", command: "cat", name: "package.json", path: "package.json" }],
            status: "completed",
            exitCode: 0,
            durationMs: 120
          }
        }
      }) + "\\n");

      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "item/started",
        params: {
          threadId,
          turnId,
          item: {
            id: "cmd_2",
            type: "commandExecution",
            command: "/bin/zsh -lc 'npm run verify'",
            commandActions: [{ type: "unknown", command: "npm run verify" }]
          }
        }
      }) + "\\n");

      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: 700,
        method: "item/commandExecution/requestApproval",
        params: { threadId, turnId, itemId: "cmd_2", command: "npm run verify", cwd: "/tmp" }
      }) + "\\n");
    }, 60);
    return;
  }

  if (msg.id === 700) {
    // Sau khi user duyệt lệnh, cmd_2 chạy và fail exitCode 1.
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          threadId: "thr_1",
          turnId: "turn_act_2",
          item: {
            id: "cmd_2",
            type: "commandExecution",
            command: "/bin/zsh -lc 'npm run verify'",
            commandActions: [{ type: "unknown", command: "npm run verify" }],
            status: "failed",
            exitCode: 1,
            durationMs: 850,
            aggregatedOutput: "FAIL src/demo.test.mjs\\nExpected 1 to equal 2"
          }
        }
      }) + "\\n");

      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "item/agentMessage/delta",
        params: { threadId: "thr_1", turnId: "turn_act_2", delta: "Mình đã kiểm tra " }
      }) + "\\n");

      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "item/agentMessage/delta",
        params: { threadId: "thr_1", turnId: "turn_act_2", delta: "và thấy lỗi test." }
      }) + "\\n");

      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: { threadId: "thr_1", turn: { id: "turn_act_2", status: "completed", durationMs: 2500 } }
      }) + "\\n");
    }, 40);
  }
});
`;
  fs.writeFileSync(filePath, code, "utf8");
}

test("M7: Telegram hiển thị live checklist, footer model/thinking/worked, lưu SQLite và mở/đóng chi tiết + output lỗi", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-m7-"));
  const paths = resolveAssistantPaths({
    homeDir: root,
    dataDir: path.join(root, ".codex-assistant"),
    workspaceDir: path.join(root, "CodexAssistant"),
  });
  fs.mkdirSync(paths.workspaceDir, { recursive: true });
  const mockScriptPath = path.join(root, "mock-codex-m7.mjs");
  writeMockCodexActivityServer(mockScriptPath);

  let nextMsgId = 500;
  const calls = [];
  const fakeFetch = async (url, init) => {
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    calls.push({ url: String(url), body });
    const msgId = nextMsgId++;
    return new Response(JSON.stringify({ ok: true, result: { message_id: msgId } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  const db = new AssistantDatabase(paths.databasePath);
  const settingsStore = new SettingsStore(paths);
  settingsStore.update({
    telegram: {
      botToken: "12345:TEST_TOKEN",
      allowedChatId: "777",
      allowedUserId: "888",
      maxReplayAgeSec: 120,
    },
    gateway: {
      defaultModel: "gpt-5.4",
      reasoningEffort: "high",
    },
  });

  const threadStore = new ThreadStore(db.db);
  const approvalStore = new ApprovalStore(db.db);
  const tgState = new TelegramStateStore(db.db);
  const auditStore = new AuditStore(db.db);
  const turnLogStore = new TurnLogStore(db.db);
  const memoryLoader = new MemoryLoader(paths);
  const pathPolicy = new PathPolicy(paths, () => []);
  const homeSync = new CodexHomeSynchronizer(
    paths,
    "/tmp/mcp.js",
    () => "http://127.0.0.1:17920/internal/mcp",
    () => "sec",
  );
  const codexClient = new CodexAppServerClient({
    codexHomeDir: paths.codexHomeDir,
    command: process.execPath,
    args: [mockScriptPath],
  });
  const turnQueue = new TurnQueueManager(
    codexClient,
    paths,
    settingsStore,
    homeSync,
    threadStore,
    memoryLoader,
    pathPolicy,
    auditStore,
  );
  const apiClient = new TelegramApiClient({ fetchImpl: fakeFetch });
  const approvalPresenter = new ApprovalPresenter(apiClient, approvalStore, codexClient, auditStore);
  const inboxDownloader = new InboxDownloader(paths, apiClient);
  const botService = new TelegramBotService(
    apiClient,
    settingsStore,
    tgState,
    threadStore,
    turnQueue,
    approvalPresenter,
    inboxDownloader,
    homeSync,
    auditStore,
  );
  botService.setTurnLogStore(turnLogStore);

  turnQueue.setServerRequestHandler(async (req, thread) => {
    await approvalPresenter.handleServerRequest("12345:TEST_TOKEN", "777", req, thread);
  });

  try {
    await botService.handleUpdate({
      update_id: 1,
      message: {
        message_id: 10,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 777, type: "private" },
        from: { id: 888 },
        text: "chạy verify đi",
      },
    });

    // Đợi approval card xuất hiện, chờ 220ms rồi bấm Cho phép để test approvalWaitMs.
    const approvalCardCall = await waitFor(() =>
      calls.find((c) => c.url.endsWith("/sendMessage") && c.body.text?.includes("Yêu cầu duyệt chạy lệnh")),
    );
    const approveCb = approvalCardCall.body.reply_markup.inline_keyboard[0][0].callback_data;
    await new Promise((r) => setTimeout(r, 220));

    await botService.handleUpdate({
      update_id: 2,
      callback_query: {
        id: "cb_ap_ok",
        from: { id: 888 },
        data: approveCb,
        message: { chat: { id: 777, type: "private" }, message_id: 505 },
      },
    });

    const finalRich = await waitFor(() =>
      calls.find(
        (c) =>
          c.url.endsWith("/sendRichMessage") &&
          c.body.rich_message?.markdown?.includes("Mình đã kiểm tra và thấy lỗi test."),
      ),
    );

    const md = finalRich.body.rich_message.markdown;
    assert.ok(md.includes("🤖 `gpt-5.4-turbo`"));
    assert.ok(md.includes("🧠 `high`"));
    assert.ok(md.includes("⏱ Worked "));

    const buttons = finalRich.body.reply_markup.inline_keyboard[0];
    assert.equal(buttons.length, 2);
    assert.equal(buttons[0].text, "📋 Chi tiết 2 bước (⚠️ 1 lỗi)");
    assert.equal(buttons[1].text, "🪵 Xem lỗi");

    const showCbData = buttons[0].callback_data;
    const savedLogId = Number(showCbData.split(":")[2]);
    const stored = turnLogStore.getById(savedLogId);
    assert.ok(stored);
    assert.equal(stored.activities.length, 2);
    assert.ok(stored.workedMs < 2500);

    // Kiểm tra placeholder đã hiển thị checklist qua editMessageText, không dùng sendRichMessageDraft và không stream chữ dang dở.
    const draftCalls = calls.filter((c) => c.url.endsWith("/sendRichMessageDraft"));
    assert.equal(draftCalls.length, 0);

    const progressEdits = calls.filter((c) => c.url.endsWith("/editMessageText"));
    assert.ok(
      progressEdits.some((c) => c.body.text?.includes("📖 Đọc package.json")),
    );
    assert.equal(
      progressEdits.some((c) => c.body.text?.includes("Mình đã kiểm tra")),
      false,
    );
    assert.equal(
      progressEdits.some((c) => c.body.text?.includes("▌")),
      false,
    );

    // 2. Bấm 📋 Chi tiết -> gửi card <blockquote expandable>.
    const beforeShow = calls.length;
    await botService.handleUpdate({
      update_id: 3,
      callback_query: {
        id: "cb_lg_show",
        from: { id: 888 },
        data: showCbData,
        message: { chat: { id: 777, type: "private" }, message_id: 510 },
      },
    });
    const logCardCall = calls.slice(beforeShow).find((c) => c.url.endsWith("/sendMessage"));
    assert.ok(logCardCall);
    assert.ok(logCardCall.body.text.includes("<blockquote expandable>"));
    assert.ok(logCardCall.body.text.includes("1. ✅ 📖 Đọc package.json"));
    assert.ok(logCardCall.body.text.includes("2. ❌ ⚡ npm run verify (exit 1"));

    // 3. Bấm 🪵 Xem output lỗi trên card -> sửa tại chỗ bằng editMessageText.
    const beforeErr = calls.length;
    const errCardCb = logCardCall.body.reply_markup.inline_keyboard[0][0].callback_data;
    await botService.handleUpdate({
      update_id: 4,
      callback_query: {
        id: "cb_lg_ecard",
        from: { id: 888 },
        data: errCardCb,
        message: { chat: { id: 777, type: "private" }, message_id: 600 },
      },
    });
    const errEdit = calls.slice(beforeErr).find((c) => c.url.endsWith("/editMessageText"));
    assert.ok(errEdit);
    assert.ok(errEdit.body.text.includes("FAIL src/demo.test.mjs"));
    assert.equal(errEdit.body.reply_markup.inline_keyboard[0][0].callback_data, `lg:scard:${savedLogId}`);

    // 4. Bấm 🗑️ Đóng -> gọi deleteMessage.
    const beforeClose = calls.length;
    const closeCb = errEdit.body.reply_markup.inline_keyboard[0][1].callback_data;
    await botService.handleUpdate({
      update_id: 5,
      callback_query: {
        id: "cb_lg_close",
        from: { id: 888 },
        data: closeCb,
        message: { chat: { id: 777, type: "private" }, message_id: 600 },
      },
    });
    assert.ok(calls.slice(beforeClose).some((c) => c.url.endsWith("/deleteMessage") && c.body.message_id === 600));
  } finally {
    await codexClient.stop();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
