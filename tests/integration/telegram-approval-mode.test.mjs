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
  const enqueuedTurns = [];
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
    async enqueueTurn(input) {
      enqueuedTurns.push(input);
      return {
        status: "completed",
        finalText: "ok",
        codexThreadId: "t1",
        turnId: "turn1",
        model: "gpt-5.3-codex",
        reasoningEffort: "medium",
        workedMs: 1,
        approvalWaitMs: 0,
        activities: [],
      };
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
    enqueuedTurns,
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
  it("hiển thị chế độ mặc định 'ask', đủ 3 lựa chọn, giao diện mobile gọn gàng và nêu rõ giới hạn sandbox/hard-deny/RPC", async () => {
    const h = createHarness();
    try {
      await h.bot.handleUpdate(
        makeMessageUpdate({ chatId: h.allowedChatId, userId: h.allowedUserId, text: "/approval" }),
      );

      assert.equal(h.sentMessages.length, 1);
      const sent = h.sentMessages[0];
      assert.ok(sent.textHtml.length < 700, `Menu /approval phải gọn cho mobile (hiện tại ${sent.textHtml.length} ký tự)`);
      assert.match(sent.textHtml, /Ask for approval/);
      assert.match(sent.textHtml, /Approve for me/);
      assert.match(sent.textHtml, /Full access/);
      assert.match(sent.textHtml, /không phải toàn quyền/i);
      assert.match(sent.textHtml, /sandbox/i);
      assert.match(sent.textHtml, /hard-deny|PathPolicy/i);
      assert.match(sent.textHtml, /hỏi thủ công trên Telegram/i);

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
      assert.match(h.editedMessages[0].textHtml, /Đã đặt chế độ duyệt.*Approve for me.*auto/);
      assert.deepEqual(h.editedMessages[0].replyMarkup, { inline_keyboard: [] });

      // Token cũ sau khi đã chọn xong phải bị từ chối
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

      // Mở /approval mới để chuyển về ask -> sau khi chọn xong cũng ẩn bàn phím
      await h.bot.handleUpdate(
        makeMessageUpdate({
          chatId: h.allowedChatId,
          userId: h.allowedUserId,
          text: "/approval",
          messageId: 2,
        }),
      );
      const sent2 = h.sentMessages[1];
      const freshAskData = flattenButtons(sent2.replyMarkup).find((b) =>
        b.callback_data.startsWith("apr:s:ask:"),
      ).callback_data;

      await h.bot.handleUpdate(
        makeCallbackUpdate({
          chatId: h.allowedChatId,
          userId: h.allowedUserId,
          data: freshAskData,
          messageId: sent2.messageId,
          cbId: "cb-ask",
        }),
      );

      assert.equal(h.approvalModeStore.getMode("tg_user:2002"), "ask");
      assert.equal(h.editedMessages.length, 2);
      assert.match(h.editedMessages[1].textHtml, /Đã đặt chế độ duyệt.*Ask for approval.*ask/);
      assert.deepEqual(h.editedMessages[1].replyMarkup, { inline_keyboard: [] });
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
      assert.ok(confirmEdit.textHtml.length < 500, "Xác nhận Full access phải gọn cho mobile");
      assert.match(confirmEdit.textHtml, /Xác nhận bật chế độ Full access/);
      assert.match(confirmEdit.textHtml, /không phải toàn quyền/i);
      assert.match(confirmEdit.textHtml, /sandbox/i);
      assert.match(confirmEdit.textHtml, /hard-deny|PathPolicy/i);
      assert.match(confirmEdit.textHtml, /hỏi thủ công trên Telegram/i);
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
      assert.match(h.editedMessages.at(-1).textHtml, /Đã đặt chế độ duyệt.*Full access.*full/);
      assert.deepEqual(h.editedMessages.at(-1).replyMarkup, { inline_keyboard: [] });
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

      // Mở /approval mới để đổi về ask rồi replay lại confirmData cũ -> phải bị từ chối
      await h.bot.handleUpdate(
        makeMessageUpdate({
          chatId: h.allowedChatId,
          userId: h.allowedUserId,
          text: "/approval",
          messageId: 3,
        }),
      );
      const thirdSent = h.sentMessages[2];
      const thirdAskData = flattenButtons(thirdSent.replyMarkup).find((b) =>
        b.callback_data.startsWith("apr:s:ask:"),
      ).callback_data;
      await h.bot.handleUpdate(
        makeCallbackUpdate({
          chatId: h.allowedChatId,
          userId: h.allowedUserId,
          data: thirdAskData,
          messageId: thirdSent.messageId,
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
      assert.match(h.sentMessages[0].textHtml, /Chế độ duyệt:.*Ask for approval.*ask/);

      h.approvalModeStore.setMode("auto", "tg_user:2002");
      await h.bot.handleUpdate(
        makeMessageUpdate({
          chatId: h.allowedChatId,
          userId: h.allowedUserId,
          text: "/status",
          messageId: 4,
        }),
      );
      assert.equal(h.sentMessages.length, 2);
      assert.match(h.sentMessages[1].textHtml, /Chế độ duyệt:.*Approve for me.*auto/);
    } finally {
      h.assistantDb.close();
    }
  });

  it("hỗ trợ alias /approve và /approve@botusername tương đương /approval", async () => {
    const h = createHarness({ allowedChatId: "-100777", allowedUserId: "2002" });
    try {
      await h.bot.handleUpdate(
        makeMessageUpdate({
          chatId: -100777,
          userId: 2002,
          text: "/approve",
          messageId: 21,
        }),
      );
      assert.equal(h.sentMessages.length, 1);
      assert.match(h.sentMessages[0].textHtml, /Chế độ duyệt/);

      await h.bot.handleUpdate(
        makeMessageUpdate({
          chatId: -100777,
          userId: 2002,
          text: "/approve@TEST_BOT",
          messageId: 22,
        }),
      );
      assert.equal(h.sentMessages.length, 2);
      assert.match(h.sentMessages[1].textHtml, /Chế độ duyệt/);
      assert.equal(h.enqueuedTurns.length, 0);
    } finally {
      h.assistantDb.close();
    }
  });

  it("hỗ trợ /approval@botusername đúng ủy quyền và bỏ qua mention bot khác", async () => {
    const h = createHarness({ allowedChatId: "-100777", allowedUserId: "2002" });
    try {
      // Unauthorized user gửi /approval@test_bot -> bị chặn
      await h.bot.handleUpdate(
        makeMessageUpdate({
          chatId: -100777,
          userId: 9999,
          text: "/approval@test_bot",
          messageId: 11,
        }),
      );
      assert.equal(h.sentMessages.length, 0);

      // Authorized user gửi /approval@other_bot -> bỏ qua, không mở menu và không đẩy sang AI turn
      await h.bot.handleUpdate(
        makeMessageUpdate({
          chatId: -100777,
          userId: 2002,
          text: "/approval@other_bot",
          messageId: 12,
        }),
      );
      assert.equal(h.sentMessages.length, 0);
      assert.equal(h.enqueuedTurns.length, 0);

      // Authorized user gửi /approval@TEST_BOT -> mở menu bình thường
      await h.bot.handleUpdate(
        makeMessageUpdate({
          chatId: -100777,
          userId: 2002,
          text: "/approval@TEST_BOT",
          messageId: 13,
        }),
      );
      assert.equal(h.sentMessages.length, 1);
      assert.match(h.sentMessages[0].textHtml, /Chế độ duyệt/);
      assert.equal(h.enqueuedTurns.length, 0);
    } finally {
      h.assistantDb.close();
    }
  });
});
