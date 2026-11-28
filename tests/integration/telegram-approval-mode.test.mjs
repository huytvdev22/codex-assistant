import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { ApprovalModeStore } from "../../dist/db/approval-mode-store.js";
import { AuditStore } from "../../dist/db/audit-store.js";
import { AssistantDatabase } from "../../dist/db/database.js";
import { TelegramStateStore } from "../../dist/db/telegram-state-store.js";
import { ThreadStore } from "../../dist/db/thread-store.js";
import { TelegramBotService } from "../../dist/telegram/telegram-bot-service.js";

const tempDirs = [];

function createHarness(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-assistant-tg-approval-"));
  tempDirs.push(dir);
  const assistantDb = new AssistantDatabase(path.join(dir, "assistant.db"));
  const approvalModeStore = new ApprovalModeStore(assistantDb.db);
  const telegramStateStore = new TelegramStateStore(assistantDb.db);
  const threadStore = new ThreadStore(assistantDb.db);
  const auditStore = new AuditStore(assistantDb.db);

  const allowedChatId = options.allowedChatId ?? "1001";
  const allowedUserId = options.allowedUserId ?? "2002";

  const sentMessages = [];
  const editedMessages = [];
  const callbackAnswers = [];
  const presenterCallbacks = [];
  let nextMessageId = 10;

  const apiClient = {
    async sendMessage(params) {
      const messageId = nextMessageId++;
      sentMessages.push({ ...params, messageId });
      return { ok: true, result: { message_id: messageId } };
    },
    async editMessageText(params) {
      editedMessages.push(params);
      return { ok: true, result: true };
    },
    async answerCallbackQuery(params) {
      callbackAnswers.push(params);
      return { ok: true, result: true };
    },
  };

  const settingsStore = {
    getInternal() {
      return {
        telegram: {
          botToken: "12345:test-token",
          botUsername: "test_bot",
          allowedChatId,
          allowedUserId,
          maxReplayAgeSec: 300,
        },
        gateway: {
          baseUrl: "http://127.0.0.1:8787",
          allowM365Copilot: false,
          defaultModel: "gpt-5.3-codex",
          reasoningEffort: "medium",
          healthPollIntervalSec: 60,
          limitWarnThresholdPercent: 80,
        },
      };
    },
  };

  const turnQueue = {
    getActiveTurnsSnapshot() {
      return [];
    },
    async interruptByThreadKey() {
      return false;
    },
  };

  const approvalPresenter = {
    setOnMessageSent() {},
    async handleCallback(botToken, cbId, prefix, action, token) {
      presenterCallbacks.push({ botToken, cbId, prefix, action, token });
    },
    async tryHandleAwaitingTextInput() {
      return false;
    },
  };

  const inboxDownloader = {
    async downloadMessageAttachments() {
      return [];
    },
  };

  const homeSync = {
    resolveEffectiveModel(settings) {
      return settings.gateway.defaultModel;
    },
  };

  const bot = new TelegramBotService(
    apiClient,
    settingsStore,
    telegramStateStore,
    threadStore,
    turnQueue,
    approvalPresenter,
    inboxDownloader,
    homeSync,
    auditStore,
    { info() {}, warn() {}, error() {} },
  );
  bot.setApprovalModeStore(approvalModeStore);

  return {
    assistantDb,
    approvalModeStore,
    auditStore,
    bot,
    sentMessages,
    editedMessages,
    callbackAnswers,
    presenterCallbacks,
    allowedChatId: Number(allowedChatId),
    allowedUserId: Number(allowedUserId),
  };
}

function makeMessageUpdate({ chatId, userId, text, messageId = 1 }) {
  return {
    update_id: messageId,
    message: {
      message_id: messageId,
      date: Math.floor(Date.now() / 1000),
      chat: { id: chatId, type: "private" },
      from: { id: userId, is_bot: false },
      text,
    },
  };
}

function makeCallbackUpdate({ chatId, userId, data, messageId = 10, cbId = "cb-1" }) {
  return {
    update_id: 100 + messageId,
    callback_query: {
      id: cbId,
      from: { id: userId, is_bot: false },
      message: {
        message_id: messageId,
        chat: { id: chatId, type: "private" },
      },
      data,
    },
  };
}

function flattenButtons(replyMarkup) {
  const rows = replyMarkup?.inline_keyboard ?? [];
  return rows.flat();
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Telegram /approval", () => {
  it("hiển thị chế độ mặc định 'ask', đủ 3 lựa chọn, cảnh báo sandbox/hard-deny và giới hạn thực thi runtime hiện tại", async () => {
    const h = createHarness();
    try {
      await h.bot.handleUpdate(
        makeMessageUpdate({ chatId: h.allowedChatId, userId: h.allowedUserId, text: "/approval" }),
      );

      assert.equal(h.sentMessages.length, 1);
      const sent = h.sentMessages[0];
      assert.match(sent.textHtml, /Ask for approval/);
      assert.match(sent.textHtml, /Approve for me/);
      assert.match(sent.textHtml, /Full access/);
      assert.match(sent.textHtml, /sandbox/i);
      assert.match(sent.textHtml, /hard-deny|PathPolicy/i);
      assert.match(sent.textHtml, /Chính sách duyệt đã chạy ở runtime/);
      assert.match(sent.textHtml, /vẫn giữ xác nhận thủ công trên Telegram/i);
      assert.match(sent.textHtml, /applyPatchApproval/);

      const buttons = flattenButtons(sent.replyMarkup);
      const askBtn = buttons.find((b) => b.callback_data.startsWith("apr:s:ask:"));
      const autoBtn = buttons.find((b) => b.callback_data.startsWith("apr:s:auto:"));
      const fullBtn = buttons.find((b) => b.callback_data.startsWith("apr:s:full:"));

      assert.ok(askBtn, "Phải có nút Ask for approval");
      assert.ok(autoBtn, "Phải có nút Approve for me");
      assert.ok(fullBtn, "Phải có nút Full access");
      assert.match(askBtn.text, /^✓ /);
      assert.equal(h.approvalModeStore.getMode("tg_user:2002"), "ask");
    } finally {
      h.assistantDb.close();
    }
  });

  it("chuyển sang 'Approve for me' và 'Ask for approval', lưu bền vững theo user Telegram", async () => {
    const h = createHarness();
    try {
      await h.bot.handleUpdate(
        makeMessageUpdate({ chatId: h.allowedChatId, userId: h.allowedUserId, text: "/approval" }),
      );

      const sent = h.sentMessages[0];
      const buttons = flattenButtons(sent.replyMarkup);
      const autoData = buttons.find((b) => b.callback_data.startsWith("apr:s:auto:")).callback_data;
      const staleAskData = buttons.find((b) => b.callback_data.startsWith("apr:s:ask:")).callback_data;

      await h.bot.handleUpdate(
        makeCallbackUpdate({
          chatId: h.allowedChatId,
          userId: h.allowedUserId,
          data: autoData,
          messageId: sent.messageId,
          cbId: "cb-auto",
        }),
      );

      assert.equal(h.approvalModeStore.getMode("tg_user:2002"), "auto");
      assert.equal(h.approvalModeStore.getMode(), "ask");
      assert.equal(h.callbackAnswers.at(-1).callbackQueryId, "cb-auto");
      assert.match(h.callbackAnswers.at(-1).text, /Approve for me/);
      assert.equal(h.editedMessages.length, 1);
      assert.match(h.editedMessages[0].textHtml, /Approve for me.*auto/);

      // Token cũ sau khi xoay vòng phải bị từ chối
      await h.bot.handleUpdate(
        makeCallbackUpdate({
          chatId: h.allowedChatId,
          userId: h.allowedUserId,
          data: staleAskData,
          messageId: sent.messageId,
          cbId: "cb-stale-ask",
        }),
      );
      assert.equal(h.approvalModeStore.getMode("tg_user:2002"), "auto");
      assert.equal(h.callbackAnswers.at(-1).callbackQueryId, "cb-stale-ask");
      assert.equal(h.callbackAnswers.at(-1).showAlert, true);

      // Lấy token mới từ menu vừa cập nhật để chuyển về ask
      const freshAskData = flattenButtons(h.editedMessages.at(-1).replyMarkup).find((b) =>
        b.callback_data.startsWith("apr:s:ask:"),
      ).callback_data;

      await h.bot.handleUpdate(
        makeCallbackUpdate({
          chatId: h.allowedChatId,
          userId: h.allowedUserId,
          data: freshAskData,
          messageId: sent.messageId,
          cbId: "cb-ask",
        }),
      );

      assert.equal(h.approvalModeStore.getMode("tg_user:2002"), "ask");
      assert.equal(h.editedMessages.length, 2);
      assert.match(h.editedMessages[1].textHtml, /Ask for approval.*ask/);
    } finally {
      h.assistantDb.close();
    }
  });

  it("yêu cầu xác nhận tường minh khi chọn Full access và hỗ trợ hủy quay lại", async () => {
    const h = createHarness();
    try {
      await h.bot.handleUpdate(
        makeMessageUpdate({ chatId: h.allowedChatId, userId: h.allowedUserId, text: "/approval" }),
      );

      const sent = h.sentMessages[0];
      const fullData = flattenButtons(sent.replyMarkup).find((b) =>
        b.callback_data.startsWith("apr:s:full:"),
      ).callback_data;

      // Bước 1: bấm Full access -> chưa đổi mode ngay, hiển thị màn hình xác nhận
      await h.bot.handleUpdate(
        makeCallbackUpdate({
          chatId: h.allowedChatId,
          userId: h.allowedUserId,
          data: fullData,
          messageId: sent.messageId,
          cbId: "cb-full-prompt",
        }),
      );

      assert.equal(h.approvalModeStore.getMode("tg_user:2002"), "ask");
      const confirmEdit = h.editedMessages.at(-1);
      assert.match(confirmEdit.textHtml, /Xác nhận bật chế độ Full access/);
      const confirmBtns = flattenButtons(confirmEdit.replyMarkup);
      const cancelData = confirmBtns.find((b) => b.callback_data.startsWith("apr:bk:")).callback_data;

      // Bước 2: bấm Hủy -> vẫn giữ nguyên ask và xoay vòng token
      await h.bot.handleUpdate(
        makeCallbackUpdate({
          chatId: h.allowedChatId,
          userId: h.allowedUserId,
          data: cancelData,
          messageId: sent.messageId,
          cbId: "cb-full-cancel",
        }),
      );
      assert.equal(h.approvalModeStore.getMode("tg_user:2002"), "ask");

      // Token fullData cũ trước khi hủy phải bị từ chối
      await h.bot.handleUpdate(
        makeCallbackUpdate({
          chatId: h.allowedChatId,
          userId: h.allowedUserId,
          data: fullData,
          messageId: sent.messageId,
          cbId: "cb-full-stale",
        }),
      );
      assert.equal(h.approvalModeStore.getMode("tg_user:2002"), "ask");
      assert.equal(h.callbackAnswers.at(-1).callbackQueryId, "cb-full-stale");
      assert.equal(h.callbackAnswers.at(-1).showAlert, true);

      // Bước 3: lấy token mới sau khi hủy để bấm Full access lại rồi bấm Xác nhận -> chuyển sang full
      const freshFullData = flattenButtons(h.editedMessages.at(-1).replyMarkup).find((b) =>
        b.callback_data.startsWith("apr:s:full:"),
      ).callback_data;
      await h.bot.handleUpdate(
        makeCallbackUpdate({
          chatId: h.allowedChatId,
          userId: h.allowedUserId,
          data: freshFullData,
          messageId: sent.messageId,
          cbId: "cb-full-prompt-2",
        }),
      );
      const confirmEdit2 = h.editedMessages.at(-1);
      const confirmData = flattenButtons(confirmEdit2.replyMarkup).find((b) =>
        b.callback_data.startsWith("apr:cf:"),
      ).callback_data;

      await h.bot.handleUpdate(
        makeCallbackUpdate({
          chatId: h.allowedChatId,
          userId: h.allowedUserId,
          data: confirmData,
          messageId: sent.messageId,
          cbId: "cb-full-confirm",
        }),
      );

      assert.equal(h.approvalModeStore.getMode("tg_user:2002"), "full");
      assert.match(h.editedMessages.at(-1).textHtml, /Full access.*full/);
    } finally {
      h.assistantDb.close();
    }
  });

  it("từ chối callback trái phép hoặc callback cũ/đã hết hạn", async () => {
    const h = createHarness();
    try {
      await h.bot.handleUpdate(
        makeMessageUpdate({ chatId: h.allowedChatId, userId: h.allowedUserId, text: "/approval" }),
      );
      const firstSent = h.sentMessages[0];
      const firstAutoData = flattenButtons(firstSent.replyMarkup).find((b) =>
        b.callback_data.startsWith("apr:s:auto:"),
      ).callback_data;
      const firstFullData = flattenButtons(firstSent.replyMarkup).find((b) =>
        b.callback_data.startsWith("apr:s:full:"),
      ).callback_data;

      // Unauthorized user cố bấm callback
      await h.bot.handleUpdate(
        makeCallbackUpdate({
          chatId: h.allowedChatId,
          userId: 999999,
          data: firstAutoData,
          messageId: firstSent.messageId,
          cbId: "cb-unauth-user",
        }),
      );
      assert.equal(h.approvalModeStore.getMode("tg_user:2002"), "ask");
      assert.equal(h.approvalModeStore.getMode("tg_user:999999"), "ask");

      // Mở /approval mới -> làm cũ (stale) phiên trước đó
      await h.bot.handleUpdate(
        makeMessageUpdate({
          chatId: h.allowedChatId,
          userId: h.allowedUserId,
          text: "/approval",
          messageId: 2,
        }),
      );

      // Bấm nút từ phiên cũ -> phải bị từ chối
      await h.bot.handleUpdate(
        makeCallbackUpdate({
          chatId: h.allowedChatId,
          userId: h.allowedUserId,
          data: firstAutoData,
          messageId: firstSent.messageId,
          cbId: "cb-stale-session",
        }),
      );
      assert.equal(h.approvalModeStore.getMode("tg_user:2002"), "ask");
      assert.equal(h.callbackAnswers.at(-1).callbackQueryId, "cb-stale-session");
      assert.match(h.callbackAnswers.at(-1).text, /hết hạn|không còn hợp lệ/i);

      // Mở confirm token hợp lệ trên phiên mới, xác nhận 1 lần, rồi replay lại token đó
      const secondSent = h.sentMessages[1];
      const secondFullData = flattenButtons(secondSent.replyMarkup).find((b) =>
        b.callback_data.startsWith("apr:s:full:"),
      ).callback_data;
      await h.bot.handleUpdate(
        makeCallbackUpdate({
          chatId: h.allowedChatId,
          userId: h.allowedUserId,
          data: secondFullData,
          messageId: secondSent.messageId,
          cbId: "cb-full-2",
        }),
      );
      const confirmData = flattenButtons(h.editedMessages.at(-1).replyMarkup).find((b) =>
        b.callback_data.startsWith("apr:cf:"),
      ).callback_data;

      await h.bot.handleUpdate(
        makeCallbackUpdate({
          chatId: h.allowedChatId,
          userId: h.allowedUserId,
          data: confirmData,
          messageId: secondSent.messageId,
          cbId: "cb-confirm-once",
        }),
      );
      assert.equal(h.approvalModeStore.getMode("tg_user:2002"), "full");

      // Đổi về ask rồi replay lại confirmData cũ -> phải bị từ chối
      const secondAskData = flattenButtons(h.editedMessages.at(-1).replyMarkup).find((b) =>
        b.callback_data.startsWith("apr:s:ask:"),
      ).callback_data;
      await h.bot.handleUpdate(
        makeCallbackUpdate({
          chatId: h.allowedChatId,
          userId: h.allowedUserId,
          data: secondAskData,
          messageId: secondSent.messageId,
          cbId: "cb-reset-ask",
        }),
      );
      assert.equal(h.approvalModeStore.getMode("tg_user:2002"), "ask");

      await h.bot.handleUpdate(
        makeCallbackUpdate({
          chatId: h.allowedChatId,
          userId: h.allowedUserId,
          data: confirmData,
          messageId: secondSent.messageId,
          cbId: "cb-replay-confirm",
        }),
      );
      assert.equal(h.approvalModeStore.getMode("tg_user:2002"), "ask");
      assert.equal(h.callbackAnswers.at(-1).callbackQueryId, "cb-replay-confirm");
      assert.match(h.callbackAnswers.at(-1).text, /hết hạn|đã được sử dụng/i);
      void firstFullData;
    } finally {
      h.assistantDb.close();
    }
  });

  it("giữ nguyên callback duyệt lệnh pending (ap:) và các lệnh hiện có (/status)", async () => {
    const h = createHarness();
    try {
      await h.bot.handleUpdate(
        makeCallbackUpdate({
          chatId: h.allowedChatId,
          userId: h.allowedUserId,
          data: "ap:ok:tok-123",
          cbId: "cb-pending-ap",
        }),
      );
      assert.equal(h.presenterCallbacks.length, 1);
      assert.deepEqual(h.presenterCallbacks[0], {
        botToken: "12345:test-token",
        cbId: "cb-pending-ap",
        prefix: "ap",
        action: "ok",
        token: "tok-123",
      });

      await h.bot.handleUpdate(
        makeMessageUpdate({
          chatId: h.allowedChatId,
          userId: h.allowedUserId,
          text: "/status",
          messageId: 3,
        }),
      );
      assert.equal(h.sentMessages.length, 1);
      assert.match(h.sentMessages[0].textHtml, /Trạng thái Trợ lý/);
    } finally {
      h.assistantDb.close();
    }
  });
});
