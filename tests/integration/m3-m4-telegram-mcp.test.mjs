import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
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
import { GatewayHealthWatcher } from "../../dist/gateway/gateway-health-watcher.js";
import { MemoryLoader } from "../../dist/memory/memory-loader.js";
import { PathPolicy } from "../../dist/security/path-policy.js";
import { ApprovalPresenter } from "../../dist/telegram/approval-presenter.js";
import { InboxDownloader } from "../../dist/telegram/inbox-downloader.js";
import { TelegramApiClient } from "../../dist/telegram/telegram-api-client.js";
import { TelegramBotService } from "../../dist/telegram/telegram-bot-service.js";

test("M3+M4: TelegramBotService chặn user lạ, chống replay tin cũ, xử lý /new & GatewayHealthWatcher cảnh báo đúng", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-assistant-m34-"));
  const homeDir = path.join(root, "home");
  fs.mkdirSync(path.join(homeDir, ".codex-m365-copilot"), { recursive: true });
  fs.writeFileSync(
    path.join(homeDir, ".codex-m365-copilot", "catalog.json"),
    JSON.stringify({ models: [{ slug: "gemini/gemini-2.5-flash", display_name: "Gemini" }] }),
    "utf8",
  );

  const sentTelegramCalls = [];
  const fakeFetch = async (url, init) => {
    const strUrl = String(url);
    if (strUrl.includes("/healthz")) {
      return new Response(JSON.stringify({ status: "ok", version: "6.14.0" }), { status: 200 });
    }
    if (strUrl.includes("/v1/limits")) {
      return new Response(
        JSON.stringify({
          entries: [
            {
              providerId: "chatgpt",
              profileId: "work",
              profileName: "Work",
              status: "challenge",
              windows: [{ usedPercent: 92 }],
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (strUrl.includes("api.telegram.org")) {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      sentTelegramCalls.push({ url: strUrl, body });
      return new Response(
        JSON.stringify({ ok: true, result: { message_id: sentTelegramCalls.length } }),
        { status: 200 },
      );
    }
    return new Response("Not Found", { status: 404 });
  };

  const paths = resolveAssistantPaths({
    homeDir,
    dataDir: path.join(homeDir, ".codex-assistant"),
    workspaceDir: path.join(homeDir, "CodexAssistant"),
  });
  const db = new AssistantDatabase(paths.databasePath);
  const settingsStore = new SettingsStore(paths);
  settingsStore.update({
    telegram: {
      botToken: "123456:TEST_TOKEN",
      allowedChatId: "777",
      allowedUserId: "888",
      maxReplayAgeSec: 120,
    },
  });

  const threadStore = new ThreadStore(db.db);
  const approvalStore = new ApprovalStore(db.db);
  const tgState = new TelegramStateStore(db.db);
  const auditStore = new AuditStore(db.db);
  const memoryLoader = new MemoryLoader(paths);
  const pathPolicy = new PathPolicy(paths, () => settingsStore.getInternal().security.allowedRoots);
  const homeSync = new CodexHomeSynchronizer(
    paths,
    "/tmp/mcp.js",
    () => "http://127.0.0.1:17920/internal/mcp",
    () => "sec",
  );
  const codexClient = new CodexAppServerClient({ codexHomeDir: paths.codexHomeDir });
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

  try {
    // 1. User lạ nhắn -> bị bỏ qua hoàn toàn.
    await botService.handleUpdate({
      update_id: 1,
      message: {
        message_id: 10,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 777, type: "supergroup", is_forum: true },
        from: { id: 999 },
        message_thread_id: 5,
        is_topic_message: true,
        text: "/status",
      },
    });
    assert.equal(sentTelegramCalls.length, 0);

    // 2. Tin nhắn cũ quá 120s -> bị bỏ qua chống replay.
    await botService.handleUpdate({
      update_id: 2,
      message: {
        message_id: 11,
        date: Math.floor(Date.now() / 1000) - 600,
        chat: { id: 777, type: "supergroup", is_forum: true },
        from: { id: 888 },
        message_thread_id: 5,
        is_topic_message: true,
        text: "/status",
      },
    });
    assert.equal(sentTelegramCalls.length, 0);

    // 3. Đúng user & đúng chat trên Topic #5 gửi /status -> trả lời đúng message_thread_id=5.
    await botService.handleUpdate({
      update_id: 3,
      message: {
        message_id: 12,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 777, type: "supergroup", is_forum: true },
        from: { id: 888 },
        message_thread_id: 5,
        is_topic_message: true,
        text: "/status",
      },
    });
    assert.equal(sentTelegramCalls.length, 1);
    assert.equal(sentTelegramCalls[0].body.message_thread_id, 5);

    // 4. GatewayHealthWatcher phát hiện challenge + vượt ngưỡng quota 92% -> bắn 2 cảnh báo chống lặp.
    const alerts = [];
    const watcher = new GatewayHealthWatcher(
      settingsStore,
      auditStore,
      async (title, body) => {
        alerts.push({ title, body });
      },
      fakeFetch,
    );
    const snap = await watcher.pollOnce();
    assert.equal(snap.online, true);
    assert.equal(snap.profileIssues.length, 1);
    assert.equal(snap.limitWarnings.length, 1);
    assert.equal(alerts.length, 2);

    // Poll lần 2 cùng lỗi -> không gửi trùng.
    await watcher.pollOnce();
    assert.equal(alerts.length, 2);
  } finally {
    await codexClient.stop();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("M4: assistant-telegram-mcp định tuyến đúng threadToken và gọi IPC loopback", async () => {
  const received = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    received.push({ auth: req.headers.authorization, body });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, message: "Sent!" }));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  const mcpScript = path.resolve("dist/mcp/assistant-telegram-mcp.js");
  const child = spawn(process.execPath, [mcpScript], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      CODEX_ASSISTANT_IPC_URL: `http://127.0.0.1:${port}/internal/mcp`,
      CODEX_ASSISTANT_IPC_SECRET: "secret-abc",
    },
  });

  const frames = [];
  child.stdout.on("data", (d) => {
    for (const line of d.toString("utf8").split("\n")) {
      if (line.trim()) frames.push(JSON.parse(line));
    }
  });

  try {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "telegram_send_file",
          arguments: { threadToken: "thd_123", path: "/tmp/demo.txt", caption: "Hi" },
        },
      }) + "\n",
    );

    await new Promise((r) => setTimeout(r, 300));
    assert.equal(frames.length, 2);
    assert.equal(received.length, 1);
    assert.equal(received[0].auth, "Bearer secret-abc");
    assert.equal(received[0].body.threadToken, "thd_123");
    assert.equal(received[0].body.kind, "document");
  } finally {
    child.kill();
    server.close();
  }
});

test("M4: TelegramApiClient hỗ trợ MarkdownV2 và fallback plain text khi lỗi parse entities", async () => {
  const calls = [];
  const fakeFetch = async (url, init) => {
    const body = JSON.parse(String(init?.body || "{}"));
    calls.push({ url: String(url), body });
    if (body.parse_mode === "MarkdownV2" && body.text.includes("TRIGGER")) {
      return new Response(
        JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: can't parse entities" }),
        { status: 400 },
      );
    }
    return new Response(JSON.stringify({ ok: true, result: { message_id: calls.length } }), { status: 200 });
  };

  const api = new TelegramApiClient({ fetchImpl: fakeFetch });

  const okRes = await api.sendMessage({
    botToken: "123456:TEST_TOKEN",
    chatId: "777",
    textHtml: "*bold* `code`",
    parseMode: "MarkdownV2",
    fallbackPlainText: "**bold** `code`",
  });
  assert.equal(okRes.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.parse_mode, "MarkdownV2");

  const fallbackRes = await api.editMessageText({
    botToken: "123456:TEST_TOKEN",
    chatId: "777",
    messageId: 1,
    textHtml: "TRIGGER\\_PARSE\\_ERR",
    parseMode: "MarkdownV2",
    fallbackPlainText: "TRIGGER_PARSE_ERR",
  });
  assert.equal(fallbackRes.ok, true);
  assert.equal(calls.length, 3);
  assert.equal(calls[1].body.parse_mode, "MarkdownV2");
  assert.equal(calls[2].body.parse_mode, undefined);
  assert.equal(calls[2].body.text, "TRIGGER_PARSE_ERR");
});
