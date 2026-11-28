import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  AUTO_SANDBOX_APPROVAL_POLICY,
  TIERED_APPROVAL_POLICY,
  TurnQueueManager,
} from "../../dist/codex/turn-queue-manager.js";
import { resolveAssistantPaths } from "../../dist/config/paths.js";
import { SettingsStore } from "../../dist/config/settings-store.js";
import { ApprovalModeStore, buildApprovalUserScopeKey } from "../../dist/db/approval-mode-store.js";
import { AuditStore } from "../../dist/db/audit-store.js";
import { AssistantDatabase } from "../../dist/db/database.js";
import { TelegramStateStore } from "../../dist/db/telegram-state-store.js";
import { ThreadStore } from "../../dist/db/thread-store.js";
import { PathPolicy } from "../../dist/security/path-policy.js";
import { handleRuntimeServerRequest } from "../../dist/security/runtime-approval-handler.js";
import { TelegramBotService } from "../../dist/telegram/telegram-bot-service.js";

const tempDirs = [];

function createIntegrationEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-assistant-phase2b-int-"));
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
      botToken: "bot-token-1",
      botUsername: "test_bot",
      allowedChatId: "1001",
      allowedUserId: "5001",
    },
  });

  const threadStore = new ThreadStore(assistantDb.db);
  const approvalModeStore = new ApprovalModeStore(assistantDb.db);
  const telegramStateStore = new TelegramStateStore(assistantDb.db);
  const auditStore = new AuditStore(assistantDb.db);
  const pathPolicy = new PathPolicy(
    paths,
    () => settingsStore.getInternal().security.allowedRoots,
  );

  return {
    paths,
    assistantDb,
    settingsStore,
    threadStore,
    approvalModeStore,
    telegramStateStore,
    auditStore,
    pathPolicy,
  };
}

class MockCodexClient extends EventEmitter {
  constructor() {
    super();
    this.responses = [];
    this.errors = [];
    this.turnSeq = 0;
    this.startThreadCalls = [];
    this.resumeThreadCalls = [];
    this.unsubscribeCalls = [];
    this.startTurnCalls = [];
    this.lastPolicy = undefined;
  }

  async startThread(params) {
    this.startThreadCalls.push(params);
    this.lastPolicy = params.approvalPolicy;
    return { threadId: "codex-thread-1", model: "gpt-5.4", reasoningEffort: "medium" };
  }

  async resumeThread(params) {
    this.resumeThreadCalls.push(params);
    const currentPolicy = this.lastPolicy ?? params.approvalPolicy;
    this.lastPolicy = params.approvalPolicy;
    return {
      threadId: params.threadId,
      model: "gpt-5.4",
      reasoningEffort: "medium",
      approvalPolicy: currentPolicy,
    };
  }

  async unsubscribeThread(threadId) {
    this.unsubscribeCalls.push(threadId);
    this.lastPolicy = undefined;
  }

  async startTurn(params) {
    this.startTurnCalls.push(params);
    this.turnSeq += 1;
    return { turnId: `turn-${this.turnSeq}` };
  }

  respondToServerRequest(id, result) {
    this.responses.push({ id, result });
    this.emit("serverRequestResolved", { id });
  }

  respondErrorToServerRequest(id, message) {
    this.errors.push({ id, message });
    this.emit("serverRequestResolved", { id });
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Phase 2B integration: TurnQueueManager + runtime approval + Telegram callback replay", () => {
  it("chỉ truyền userId khi khớp chính xác threadId + turnId và không fallback theo threadId đơn lẻ", async () => {
    const env = createIntegrationEnv();
    try {
      const codexClient = new MockCodexClient();
      const homeSync = {
        sync: () => {},
        resolveEffectiveModel: () => "gpt-5.4",
      };
      const memoryLoader = {
        buildDeveloperInstructions: () => "dev-instructions",
      };
      const turnQueue = new TurnQueueManager(
        codexClient,
        env.paths,
        env.settingsStore,
        homeSync,
        env.threadStore,
        memoryLoader,
        env.pathPolicy,
        env.auditStore,
      );

      const seenContexts = [];
      const manualRequests = [];
      const approvalPresenter = {
        async handleServerRequest(_botToken, _chatId, req) {
          manualRequests.push(req);
        },
      };

      turnQueue.setServerRequestHandler(async (req, thread, context) => {
        seenContexts.push({ id: req.id, context });
        await handleRuntimeServerRequest(
          {
            settingsStore: env.settingsStore,
            approvalModeStore: env.approvalModeStore,
            pathPolicy: env.pathPolicy,
            codexClient,
            approvalPresenter,
            auditStore: env.auditStore,
          },
          req,
          thread,
          context,
        );
      });

      const turnPromise = turnQueue.enqueueTurn({
        chatId: "1001",
        topicId: null,
        userId: "5001",
        promptText: "Kiểm tra",
      });

      // Chờ startTurn đăng ký activeByCodexKey
      await new Promise((r) => setTimeout(r, 20));

      // 1. Khớp chính xác threadId + turnId
      codexClient.emit("serverRequest", {
        id: "req-exact",
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: "codex-thread-1",
          turnId: "turn-1",
          command: "ls",
          cwd: env.paths.workspaceDir,
        },
      });

      // 2. Cùng threadId nhưng sai turnId -> không được kế thừa userId của turn-1
      codexClient.emit("serverRequest", {
        id: "req-wrong-turn",
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: "codex-thread-1",
          turnId: "turn-other",
          command: "ls",
          cwd: env.paths.workspaceDir,
        },
      });

      // 3. Thiếu turnId + đường dẫn Hard Denylist -> context.userId = null nhưng vẫn tự động deny
      codexClient.emit("serverRequest", {
        id: "req-no-turn-deny",
        method: "item/fileChange/requestApproval",
        params: {
          threadId: "codex-thread-1",
          grantRoot: path.join(env.paths.homeDir, ".ssh"),
        },
      });

      await new Promise((r) => setTimeout(r, 20));

      codexClient.emit("notification", {
        method: "turn/completed",
        params: {
          threadId: "codex-thread-1",
          turn: { id: "turn-1", status: "completed" },
        },
      });

      const result = await turnPromise;
      assert.equal(result.status, "completed");

      assert.deepEqual(seenContexts, [
        { id: "req-exact", context: { exactTurnMatched: true, userId: "5001" } },
        { id: "req-wrong-turn", context: { exactTurnMatched: false, userId: null } },
        { id: "req-no-turn-deny", context: { exactTurnMatched: false, userId: null } },
      ]);
      assert.deepEqual(
        manualRequests.map((r) => r.id),
        ["req-exact", "req-wrong-turn"],
      );
      assert.deepEqual(codexClient.responses, [
        { id: "req-no-turn-deny", result: { decision: "decline" } },
      ]);
    } finally {
      env.assistantDb.close();
    }
  });

  it("kiểm tra topicId và xoay vòng token menu /approval để chặn stale replay", async () => {
    const env = createIntegrationEnv();
    try {
      const sentMessages = [];
      const editedMessages = [];
      const callbackAnswers = [];
      const enqueuedInputs = [];

      const apiClient = {
        async sendMessage(params) {
          sentMessages.push(params);
          return { ok: true, result: { message_id: 100 + sentMessages.length } };
        },
        async editMessageText(params) {
          editedMessages.push(params);
          return { ok: true };
        },
        async answerCallbackQuery(params) {
          callbackAnswers.push(params);
          return { ok: true };
        },
        async deleteMessage() {
          return { ok: true };
        },
        async sendRichMessageDraft() {
          return { ok: false };
        },
        async sendRichMessage() {
          return { ok: true };
        },
        async sendChatAction() {
          return { ok: true };
        },
      };

      const turnQueue = {
        async enqueueTurn(input) {
          enqueuedInputs.push(input);
          return {
            status: "completed",
            finalText: "ok",
            codexThreadId: "ct-1",
            turnId: "turn-1",
            model: "gpt-5.4",
            reasoningEffort: "medium",
            workedMs: 10,
            approvalWaitMs: 0,
            activities: [],
          };
        },
      };

      const bot = new TelegramBotService(
        apiClient,
        env.settingsStore,
        env.telegramStateStore,
        env.threadStore,
        turnQueue,
        { setOnMessageSent: () => {}, tryHandleAwaitingTextInput: async () => false },
        { downloadMessageAttachments: async () => [] },
        { sync: () => {}, resolveEffectiveModel: () => "gpt-5.4" },
        env.auditStore,
      );
      bot.setApprovalModeStore(env.approvalModeStore);

      // 1. Truyền userId từ Telegram message -> runAssistantTurn -> enqueueTurn
      await bot.handleUpdate({
        update_id: 1,
        message: {
          message_id: 10,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 1001, type: "supergroup" },
          from: { id: 5001 },
          is_topic_message: true,
          message_thread_id: 77,
          text: "Xin chào",
        },
      });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(enqueuedInputs.length, 1);
      assert.equal(enqueuedInputs[0].userId, "5001");

      // 2. Mở /approval trong topic 77
      await bot.handleUpdate({
        update_id: 2,
        message: {
          message_id: 11,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 1001, type: "supergroup" },
          from: { id: 5001 },
          is_topic_message: true,
          message_thread_id: 77,
          text: "/approval",
        },
      });

      const menuMsg = sentMessages[sentMessages.length - 1];
      assert.ok(menuMsg.textHtml.includes("sandbox"));
      assert.ok(menuMsg.textHtml.includes("hard-deny"));
      assert.ok(menuMsg.textHtml.includes("hỏi thủ công trên Telegram"));
      const autoBtnCallback = menuMsg.replyMarkup.inline_keyboard[1][0].callback_data;
      assert.ok(autoBtnCallback.startsWith("apr:s:auto:"));

      // 3. Sai topicId (topic 88 thay vì 77) -> phải bị từ chối
      await bot.handleUpdate({
        update_id: 3,
        callback_query: {
          id: "cb-wrong-topic",
          from: { id: 5001 },
          data: autoBtnCallback,
          message: {
            message_id: 101,
            chat: { id: 1001 },
            is_topic_message: true,
            message_thread_id: 88,
          },
        },
      });
      assert.equal(
        env.approvalModeStore.getMode(buildApprovalUserScopeKey("5001")),
        "ask",
      );
      assert.equal(callbackAnswers[callbackAnswers.length - 1].showAlert, true);

      // 4. Đúng topic 77 -> chấp nhận chọn "auto" và xoay vòng token
      await bot.handleUpdate({
        update_id: 4,
        callback_query: {
          id: "cb-ok-auto",
          from: { id: 5001 },
          data: autoBtnCallback,
          message: {
            message_id: 101,
            chat: { id: 1001 },
            is_topic_message: true,
            message_thread_id: 77,
          },
        },
      });
      assert.equal(
        env.approvalModeStore.getMode(buildApprovalUserScopeKey("5001")),
        "auto",
      );

      // Replay lại token cũ -> bị từ chối
      const askReplayCallback = menuMsg.replyMarkup.inline_keyboard[0][0].callback_data;
      await bot.handleUpdate({
        update_id: 5,
        callback_query: {
          id: "cb-replay-1",
          from: { id: 5001 },
          data: askReplayCallback,
          message: {
            message_id: 101,
            chat: { id: 1001 },
            is_topic_message: true,
            message_thread_id: 77,
          },
        },
      });
      assert.equal(
        env.approvalModeStore.getMode(buildApprovalUserScopeKey("5001")),
        "auto",
      );
      assert.equal(callbackAnswers[callbackAnswers.length - 1].showAlert, true);

      // 5. Sau khi chọn xong "auto" -> ẩn bàn phím bên dưới; mở /approval mới để test Full access -> Hủy (bk) -> xoay vòng
      const savedView = editedMessages[editedMessages.length - 1];
      assert.deepEqual(savedView.replyMarkup, { inline_keyboard: [] });

      await bot.handleUpdate({
        update_id: 50,
        message: {
          message_id: 12,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 1001, type: "supergroup" },
          from: { id: 5001 },
          is_topic_message: true,
          message_thread_id: 77,
          text: "/approval",
        },
      });
      const menuMsg2 = sentMessages[sentMessages.length - 1];
      const fullBtnCallback = menuMsg2.replyMarkup.inline_keyboard[2][0].callback_data;
      await bot.handleUpdate({
        update_id: 6,
        callback_query: {
          id: "cb-select-full",
          from: { id: 5001 },
          data: fullBtnCallback,
          message: {
            message_id: 102,
            chat: { id: 1001 },
            is_topic_message: true,
            message_thread_id: 77,
          },
        },
      });

      const confirmView = editedMessages[editedMessages.length - 1];
      const confirmCallback = confirmView.replyMarkup.inline_keyboard[0][0].callback_data;
      const cancelCallback = confirmView.replyMarkup.inline_keyboard[0][1].callback_data;

      await bot.handleUpdate({
        update_id: 7,
        callback_query: {
          id: "cb-cancel-full",
          from: { id: 5001 },
          data: cancelCallback,
          message: {
            message_id: 102,
            chat: { id: 1001 },
            is_topic_message: true,
            message_thread_id: 77,
          },
        },
      });

      // Replay lại nút Hủy hoặc Xác nhận Full access cũ -> đều bị từ chối
      await bot.handleUpdate({
        update_id: 8,
        callback_query: {
          id: "cb-replay-confirm",
          from: { id: 5001 },
          data: confirmCallback,
          message: {
            message_id: 102,
            chat: { id: 1001 },
            is_topic_message: true,
            message_thread_id: 77,
          },
        },
      });
      assert.equal(
        env.approvalModeStore.getMode(buildApprovalUserScopeKey("5001")),
        "auto",
      );
      assert.equal(callbackAnswers[callbackAnswers.length - 1].showAlert, true);

      await bot.handleUpdate({
        update_id: 9,
        callback_query: {
          id: "cb-replay-cancel",
          from: { id: 5001 },
          data: cancelCallback,
          message: {
            message_id: 102,
            chat: { id: 1001 },
            is_topic_message: true,
            message_thread_id: 77,
          },
        },
      });
      assert.equal(callbackAnswers[callbackAnswers.length - 1].showAlert, true);
    } finally {
      env.assistantDb.close();
    }
  });

  it("TurnQueueManager ánh xạ AskForApproval theo mode và unsubscribe+resume khi đổi mode", async () => {
    const env = createIntegrationEnv();
    try {
      const codexClient = new MockCodexClient();
      const homeSync = {
        sync: () => {},
        resolveEffectiveModel: () => "gpt-5.4",
      };
      const memoryLoader = {
        buildDeveloperInstructions: () => "dev-instructions",
      };
      const turnQueue = new TurnQueueManager(
        codexClient,
        env.paths,
        env.settingsStore,
        homeSync,
        env.threadStore,
        memoryLoader,
        env.pathPolicy,
        env.auditStore,
        env.approvalModeStore,
      );

      // Turn 1: mặc định ask -> TIERED_APPROVAL_POLICY
      const turn1Promise = turnQueue.enqueueTurn({
        chatId: "1001",
        topicId: null,
        userId: "5001",
        promptText: "Lượt 1",
      });
      await new Promise((r) => setTimeout(r, 15));
      codexClient.emit("notification", {
        method: "turn/completed",
        params: { threadId: "codex-thread-1", turn: { id: "turn-1", status: "completed" } },
      });
      await turn1Promise;

      assert.deepEqual(codexClient.startThreadCalls[0].approvalPolicy, TIERED_APPROVAL_POLICY);
      assert.deepEqual(codexClient.startTurnCalls[0].approvalPolicy, TIERED_APPROVAL_POLICY);

      // Đổi user sang auto -> Turn 2 phải unsubscribeThread + resumeThread với AUTO_SANDBOX_APPROVAL_POLICY
      env.approvalModeStore.setMode("auto", buildApprovalUserScopeKey("5001"));
      const turn2Promise = turnQueue.enqueueTurn({
        chatId: "1001",
        topicId: null,
        userId: "5001",
        promptText: "Lượt 2",
      });
      await new Promise((r) => setTimeout(r, 15));
      codexClient.emit("notification", {
        method: "turn/completed",
        params: { threadId: "codex-thread-1", turn: { id: "turn-2", status: "completed" } },
      });
      await turn2Promise;

      assert.equal(codexClient.unsubscribeCalls.length, 1);
      assert.equal(codexClient.resumeThreadCalls.length, 2);
      assert.deepEqual(
        codexClient.resumeThreadCalls[1].approvalPolicy,
        AUTO_SANDBOX_APPROVAL_POLICY,
      );
      assert.deepEqual(codexClient.startTurnCalls[1].approvalPolicy, AUTO_SANDBOX_APPROVAL_POLICY);

      // User không hợp lệ -> luôn fallback về TIERED_APPROVAL_POLICY (ask)
      const turn3Promise = turnQueue.enqueueTurn({
        chatId: "1001",
        topicId: null,
        userId: "9999",
        promptText: "Lượt 3",
      });
      await new Promise((r) => setTimeout(r, 15));
      codexClient.emit("notification", {
        method: "turn/completed",
        params: { threadId: "codex-thread-1", turn: { id: "turn-3", status: "completed" } },
      });
      await turn3Promise;

      assert.deepEqual(codexClient.startTurnCalls[2].approvalPolicy, TIERED_APPROVAL_POLICY);
    } finally {
      env.assistantDb.close();
    }
  });

  it("hủy được ngay lượt đang xếp hàng chờ provider qua interruptByThreadKey mà không làm kẹt lượt khác", async () => {
    const env = createIntegrationEnv();
    try {
      const codexClient = new MockCodexClient();
      const homeSync = {
        sync: () => {},
        resolveEffectiveModel: () => "chatgpt/gpt-6.2",
      };
      const memoryLoader = {
        buildDeveloperInstructions: () => "dev-instructions",
      };
      const turnQueue = new TurnQueueManager(
        codexClient,
        env.paths,
        env.settingsStore,
        homeSync,
        env.threadStore,
        memoryLoader,
        env.pathPolicy,
        env.auditStore,
        env.approvalModeStore,
      );

      // Lượt 1 ở DM giữ khóa provider chatgpt
      const dmTurnPromise = turnQueue.enqueueTurn({
        chatId: "1001",
        topicId: null,
        userId: "5001",
        promptText: "Lượt DM đang chờ duyệt",
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(codexClient.startTurnCalls.length, 1);

      // Lượt 2 ở topic 77 xếp hàng chờ provider chatgpt
      const topicTurnPromise = turnQueue.enqueueTurn({
        chatId: "1001",
        topicId: 77,
        userId: "5001",
        promptText: "alo",
      });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(codexClient.startTurnCalls.length, 1);

      // Bấm Dừng trên topic 77 -> phải hủy được ngay lượt đang xếp hàng
      const stoppedQueued = await turnQueue.interruptByThreadKey("1001:topic:77");
      assert.equal(stoppedQueued, true);

      const topicRes = await topicTurnPromise;
      assert.equal(topicRes.status, "interrupted");
      assert.equal(codexClient.startTurnCalls.length, 1);

      // Hoàn tất lượt 1 ở DM -> lượt 3 ở topic 77 vẫn chạy bình thường
      codexClient.emit("notification", {
        method: "turn/completed",
        params: { threadId: "codex-thread-1", turn: { id: "turn-1", status: "completed" } },
      });
      const dmRes = await dmTurnPromise;
      assert.equal(dmRes.status, "completed");

      const nextTopicPromise = turnQueue.enqueueTurn({
        chatId: "1001",
        topicId: 77,
        userId: "5001",
        promptText: "Lượt mới sau khi hủy",
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(codexClient.startTurnCalls.length, 2);
      codexClient.emit("notification", {
        method: "turn/completed",
        params: { threadId: "codex-thread-1", turn: { id: "turn-2", status: "completed" } },
      });
      const nextTopicRes = await nextTopicPromise;
      assert.equal(nextTopicRes.status, "completed");
    } finally {
      env.assistantDb.close();
    }
  });
});
