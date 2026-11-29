import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { CodexHomeSynchronizer } from "../../dist/config/codex-home-sync.js";
import { resolveAssistantPaths } from "../../dist/config/paths.js";
import { SettingsStore } from "../../dist/config/settings-store.js";
import { ApprovalStore } from "../../dist/db/approval-store.js";
import { AuditStore } from "../../dist/db/audit-store.js";
import { AssistantDatabase } from "../../dist/db/database.js";
import { TelegramStateStore } from "../../dist/db/telegram-state-store.js";
import { ThreadStore } from "../../dist/db/thread-store.js";
import { MemoryLoader } from "../../dist/memory/memory-loader.js";
import { PathPolicy } from "../../dist/security/path-policy.js";
import { ApprovalPresenter } from "../../dist/telegram/approval-presenter.js";
import { InboxDownloader } from "../../dist/telegram/inbox-downloader.js";
import { TelegramBotService } from "../../dist/telegram/telegram-bot-service.js";
import { AdminServer } from "../../dist/web/admin-server.js";

function createTestHarness() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-assistant-mcp-propose-"));
  const homeDir = path.join(root, "home");
  const paths = resolveAssistantPaths({
    homeDir,
    dataDir: path.join(homeDir, ".codex-assistant"),
    workspaceDir: path.join(homeDir, "CodexAssistant"),
  });

  const db = new AssistantDatabase(paths.databasePath);
  const settingsStore = new SettingsStore(paths);
  settingsStore.update({
    telegram: {
      botToken: "123456:TEST_TOKEN_SECRET",
      botUsername: "test_assistant_bot",
      allowedChatId: "-100123456",
      allowedUserId: "99887766",
    },
    webUi: { host: "127.0.0.1", port: 18945 },
  });

  const threadStore = new ThreadStore(db.db);
  const approvalStore = new ApprovalStore(db.db);
  const tgStateStore = new TelegramStateStore(db.db);
  const auditStore = new AuditStore(db.db);
  const memoryLoader = new MemoryLoader(paths);
  memoryLoader.ensureWorkspaceScaffold();
  const pathPolicy = new PathPolicy(
    paths,
    () => settingsStore.getInternal().security.allowedRoots,
  );

  const thread = threadStore.getOrCreate("-100123456", 42, "Demo Topic");

  const sentMessages = [];
  const editedMessages = [];
  const callbackAnswers = [];
  const fakeApi = {
    async sendMessage(params) {
      const msgId = sentMessages.length + 100;
      sentMessages.push({ ...params, messageId: msgId });
      return { ok: true, result: { message_id: msgId } };
    },
    async editMessageText(params) {
      editedMessages.push(params);
      return { ok: true, result: { message_id: params.messageId } };
    },
    async answerCallbackQuery(params) {
      callbackAnswers.push(params);
      return { ok: true, result: true };
    },
  };

  let reloadCount = 0;
  let activeTurnEnabled = true;
  const fakeTurnQueue = {
    hasActiveTurnForToken(tok) {
      return activeTurnEnabled && tok === thread.threadToken ? thread : null;
    },
    async reloadMcpServers() {
      reloadCount += 1;
    },
  };

  const fakeCodexClient = {
    getStatus: () => ({ running: true, initialized: true, pid: 123, lastError: null }),
    async reloadMcpServers() {
      reloadCount += 1;
    },
  };

  const homeSync = new CodexHomeSynchronizer(
    paths,
    path.join(root, "fake-mcp.js"),
    () => "http://127.0.0.1:18945/internal/mcp",
    () => "secret",
  );
  const approvalPresenter = new ApprovalPresenter(fakeApi, approvalStore, fakeCodexClient, auditStore);
  const inboxDownloader = new InboxDownloader(paths, fakeApi);
  const telegramBot = new TelegramBotService(
    fakeApi,
    settingsStore,
    tgStateStore,
    threadStore,
    fakeTurnQueue,
    approvalPresenter,
    inboxDownloader,
    homeSync,
    auditStore,
  );

  const adminServer = new AdminServer({
    paths,
    uiDistDir: path.join(root, "ui-missing"),
    settingsStore,
    threadStore,
    approvalStore,
    auditStore,
    memoryLoader,
    pathPolicy,
    getHomeSync: () => homeSync,
    getCodexClient: () => fakeCodexClient,
    getTurnQueue: () => fakeTurnQueue,
    getTelegramApi: () => fakeApi,
    getTelegramBot: () => telegramBot,
    getGatewayWatcher: () => ({ getSnapshot: () => ({}) }),
  });

  return {
    root,
    paths,
    db,
    settingsStore,
    auditStore,
    memoryLoader,
    thread,
    sentMessages,
    editedMessages,
    callbackAnswers,
    telegramBot,
    adminServer,
    setActiveTurnEnabled: (val) => {
      activeTurnEnabled = val;
    },
    getReloadCount: () => reloadCount,
    cleanup() {
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

describe("telegram_propose_mcp_server & luồng xác nhận MCP qua Telegram", () => {
  it("kiểm tra bảo mật endpoint /internal/mcp/propose-server và gửi thẻ xác nhận lên đúng topic", async () => {
    const h = createTestHarness();
    try {
      await h.adminServer.start();
      const url = `${h.adminServer.getPublicUrl()}/internal/mcp/propose-server`;

      // 1. Sai secret -> 401
      const unauth = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ threadToken: h.thread.threadToken, id: "demo", name: "Demo", command: "node" }),
      });
      assert.equal(unauth.status, 401);

      // 2. Không có active turn -> 403
      h.setActiveTurnEnabled(false);
      const inactive = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${h.adminServer.getInternalSecret()}`,
        },
        body: JSON.stringify({ threadToken: h.thread.threadToken, id: "demo", name: "Demo", command: "node" }),
      });
      assert.equal(inactive.status, 403);
      h.setActiveTurnEnabled(true);

      // 3. Trùng assistant_telegram hoặc id sai định dạng -> 400
      const badId = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${h.adminServer.getInternalSecret()}`,
        },
        body: JSON.stringify({
          threadToken: h.thread.threadToken,
          id: "assistant_telegram",
          name: "Fake",
          command: "node",
        }),
      });
      assert.equal(badId.status, 400);

      // 4. Đề xuất hợp lệ -> gửi thẻ xác nhận lên Telegram và KHÔNG lộ giá trị env secret
      const okRes = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${h.adminServer.getInternalSecret()}`,
        },
        body: JSON.stringify({
          threadToken: h.thread.threadToken,
          id: "vercel_desktop",
          name: "Agent Desktop",
          command: "npx",
          args: ["-y", "agent-desktop", "mcp"],
          env: { MY_API_KEY: "SUPER_SECRET_VALUE_999" },
        }),
      });
      assert.equal(okRes.status, 200);
      assert.equal(h.sentMessages.length, 1);

      const card = h.sentMessages[0];
      assert.equal(card.chatId, "-100123456");
      assert.equal(card.topicId, 42);
      assert.ok(card.textHtml.includes("vercel_desktop"));
      assert.ok(card.textHtml.includes("MY_API_KEY"));
      assert.ok(!card.textHtml.includes("SUPER_SECRET_VALUE_999"));

      const buttons = card.replyMarkup.inline_keyboard[0];
      assert.match(buttons[0].callback_data, /^mcpadd:ok:[a-f0-9]+$/);
      assert.match(buttons[1].callback_data, /^mcpadd:no:[a-f0-9]+$/);
    } finally {
      await h.adminServer.stop();
      h.cleanup();
    }
  });

  it("chặn replay/sai user/sai topic và chỉ lưu + reload MCP khi chủ nhân bấm xác nhận", async () => {
    const h = createTestHarness();
    try {
      const prop = await h.telegramBot.submitMcpServerProposal({
        chatId: "-100123456",
        topicId: 42,
        threadKey: h.thread.threadKey,
        server: {
          id: "custom_demo",
          name: "Custom Demo MCP",
          command: "node",
          args: ["/tmp/demo.js"],
        },
      });
      assert.equal(prop.ok, true);
      const card = h.sentMessages[0];

      // Sai topic -> từ chối, không lưu
      await h.telegramBot.handleCallbackQuery({
        id: "cb_wrong_topic",
        from: { id: 99887766 },
        message: { chat: { id: -100123456 }, message_id: card.messageId, is_topic_message: true, message_thread_id: 999 },
        data: `mcpadd:ok:${prop.token}`,
      });
      assert.equal(h.getReloadCount(), 0);
      assert.ok(!h.settingsStore.getInternal().mcp.servers.some((s) => s.id === "custom_demo"));

      // Đúng user, đúng chat & topic -> lưu SettingsStore, sync config.toml và reloadMcpServers
      await h.telegramBot.handleCallbackQuery({
        id: "cb_ok",
        from: { id: 99887766 },
        message: { chat: { id: -100123456 }, message_id: card.messageId, is_topic_message: true, message_thread_id: 42 },
        data: `mcpadd:ok:${prop.token}`,
      });
      assert.equal(h.getReloadCount(), 1);
      const saved = h.settingsStore.getInternal();
      assert.ok(saved.mcp.servers.some((s) => s.id === "custom_demo" && s.enabled === true));
      // Bảo đảm MCP mới không tự thêm vào autoApproveMcpServers
      assert.ok(!saved.security.autoApproveMcpServers.includes("custom_demo"));
      const toml = fs.readFileSync(path.join(h.paths.codexHomeDir, "config.toml"), "utf8");
      assert.match(toml, /\[mcp_servers\.custom_demo\]/);

      // Replay lần 2 -> không reload lại
      await h.telegramBot.handleCallbackQuery({
        id: "cb_replay",
        from: { id: 99887766 },
        message: { chat: { id: -100123456 }, message_id: card.messageId, is_topic_message: true, message_thread_id: 42 },
        data: `mcpadd:ok:${prop.token}`,
      });
      assert.equal(h.getReloadCount(), 1);

      // Kiểm tra trường hợp bấm Hủy
      const prop2 = await h.telegramBot.submitMcpServerProposal({
        chatId: "-100123456",
        topicId: 42,
        threadKey: h.thread.threadKey,
        server: { id: "cancel_demo", name: "Cancel Demo", command: "npx", args: ["x"] },
      });
      assert.equal(prop2.ok, true);
      await h.telegramBot.handleCallbackQuery({
        id: "cb_no",
        from: { id: 99887766 },
        message: { chat: { id: -100123456 }, message_id: h.sentMessages[1].messageId, is_topic_message: true, message_thread_id: 42 },
        data: `mcpadd:no:${prop2.token}`,
      });
      assert.ok(!h.settingsStore.getInternal().mcp.servers.some((s) => s.id === "cancel_demo"));

      // Kiểm tra developer instructions của MemoryLoader có đủ hướng dẫn mới
      const devText = h.memoryLoader.buildDeveloperInstructions({
        threadToken: h.thread.threadToken,
        allowedRoots: [],
        hardDenylistSummary: ["~/.ssh"],
      });
      assert.match(devText, /telegram_propose_mcp_server/);
      assert.match(devText, /query đơn lẻ "assistant_telegram"/);
      assert.match(devText, /desktop_screenshot/);
    } finally {
      h.cleanup();
    }
  });
});
