import telegramifyMarkdown from "telegramify-markdown";
import type { TurnQueueManager } from "../codex/turn-queue-manager.js";
import type { CodexHomeSynchronizer } from "../config/codex-home-sync.js";
import type { SettingsStore } from "../config/settings-store.js";
import type { AuditStore } from "../db/audit-store.js";
import type { TelegramStateStore } from "../db/telegram-state-store.js";
import { buildThreadKey, type ThreadStore } from "../db/thread-store.js";
import type { ApprovalPresenter } from "./approval-presenter.js";
import type { InboxDownloader } from "./inbox-downloader.js";
import { escapeTelegramHtml, type TelegramApiClient } from "./telegram-api-client.js";

const BACKOFF_MS = [2000, 5000, 15000, 30000];
const PROGRESS_EDIT_THROTTLE_MS = 1800;
const LONG_MESSAGE_THRESHOLD = 3500;

function convertMarkdownToTelegramV2(markdown: string): string | null {
  try {
    const converted = telegramifyMarkdown(markdown, "escape").trim();
    return converted || null;
  } catch {
    return null;
  }
}

export interface TelegramPollingStatus {
  state: "stopped" | "listening" | "error";
  lastPollAt: string | null;
  lastError: string | null;
}

export interface PairResult {
  botUsername: string;
  chatId: string;
  userId: string;
  displayName: string;
  isForumGroup: boolean;
}

export class TelegramBotService {
  private running = false;
  private loopToken = 0;
  private abortController: AbortController | null = null;
  private backoffTimer: NodeJS.Timeout | null = null;
  private consecutiveErrors = 0;
  private status: TelegramPollingStatus = {
    state: "stopped",
    lastPollAt: null,
    lastError: null,
  };

  constructor(
    private readonly apiClient: TelegramApiClient,
    private readonly settingsStore: SettingsStore,
    private readonly telegramStateStore: TelegramStateStore,
    private readonly threadStore: ThreadStore,
    private readonly turnQueue: TurnQueueManager,
    private readonly approvalPresenter: ApprovalPresenter,
    private readonly inboxDownloader: InboxDownloader,
    private readonly homeSync: CodexHomeSynchronizer,
    private readonly auditStore: AuditStore,
    private readonly logger: Pick<Console, "info" | "warn" | "error"> = console,
  ) {}

  getStatus(): TelegramPollingStatus {
    return { ...this.status };
  }

  start(): boolean {
    const settings = this.settingsStore.getInternal();
    if (
      !settings.telegram.botToken ||
      !settings.telegram.allowedChatId ||
      !settings.telegram.allowedUserId
    ) {
      this.stop();
      return false;
    }

    if (this.running) return true;
    this.running = true;
    this.consecutiveErrors = 0;
    const token = ++this.loopToken;
    this.status = { state: "listening", lastPollAt: null, lastError: null };

    void this.registerCommands(settings.telegram.botToken);
    void this.runPollLoop(token);
    return true;
  }

  stop(): void {
    this.running = false;
    this.loopToken += 1;
    if (this.backoffTimer) {
      clearTimeout(this.backoffTimer);
      this.backoffTimer = null;
    }
    if (this.abortController) {
      try {
        this.abortController.abort();
      } catch {
        // Bỏ qua.
      }
      this.abortController = null;
    }
    this.status = { ...this.status, state: "stopped" };
  }

  reconfigure(): void {
    this.stop();
    this.start();
  }

  private async registerCommands(botToken: string): Promise<void> {
    await this.apiClient.setMyCommands(botToken, [
      { command: "status", description: "Xem trạng thái trợ lý & lượt chạy" },
      { command: "model", description: "Đổi model AI cho luồng hiện tại" },
      { command: "new", description: "Bắt đầu cuộc hội thoại mới" },
      { command: "threads", description: "Danh sách các luồng/Topic" },
      { command: "stop", description: "Dừng lượt xử lý đang chạy" },
      { command: "help", description: "Hướng dẫn sử dụng" },
    ]);
  }

  /**
   * Chế độ ghép nối nhanh: đợi người dùng nhắn `/start` tới bot trong tối đa `timeoutSec` giây
   * để tự động lấy `allowedChatId`, `allowedUserId`, và `botUsername`.
   */
  async waitForPairing(botToken: string, timeoutSec = 60): Promise<PairResult> {
    const me = await this.apiClient.getMe(botToken);
    if (!me.ok || !me.result) {
      throw new Error(me.error || "Bot Token không hợp lệ.");
    }

    const wasRunning = this.running;
    if (wasRunning) {
      this.stop();
    }

    try {
      const botUsername = me.result.username || "";
      let offset = this.telegramStateStore.getLastUpdateOffset();
      const deadline = Date.now() + timeoutSec * 1000;

      while (Date.now() < deadline) {
        const remainingSec = Math.max(1, Math.min(10, Math.ceil((deadline - Date.now()) / 1000)));
        const res = await this.apiClient.getUpdates({
          botToken,
          offset,
          timeoutSec: remainingSec,
          allowedUpdates: ["message"],
        });

        if (!res.ok) {
          throw new Error(res.error || "Lỗi polling Telegram khi ghép nối.");
        }

        const updates = Array.isArray(res.result) ? res.result : [];
        for (const update of updates) {
          const updateId = Number(update.update_id);
          if (Number.isInteger(updateId) && updateId >= offset) {
            offset = updateId + 1;
            this.telegramStateStore.setLastUpdateOffset(offset);
          }

          const msg = update.message as Record<string, unknown> | undefined;
          const from = msg?.from as { id?: number; is_bot?: boolean; first_name?: string; username?: string } | undefined;
          const chat = msg?.chat as { id?: number; type?: string; is_forum?: boolean; title?: string } | undefined;
          if (!msg || !from?.id || from.is_bot || !chat?.id) continue;

          return {
            botUsername,
            chatId: String(chat.id),
            userId: String(from.id),
            displayName: from.username ? `@${from.username}` : from.first_name || String(from.id),
            isForumGroup: Boolean(chat.is_forum),
          };
        }
      }

      throw new Error("Hết thời gian chờ ghép nối (không nhận được tin nhắn nào).");
    } finally {
      if (wasRunning) {
        this.start();
      }
    }
  }

  async sendSystemAlert(title: string, bodyText: string): Promise<void> {
    const settings = this.settingsStore.getInternal();
    const { botToken, allowedChatId } = settings.telegram;
    const primaryChatId = allowedChatId
      .split(",")
      .map((s) => s.trim())
      .find(Boolean);
    if (!botToken || !primaryChatId) return;

    await this.apiClient.sendMessage({
      botToken,
      chatId: primaryChatId,
      textHtml: `🔔 <b>${escapeTelegramHtml(title)}</b>\n${escapeTelegramHtml(bodyText)}`,
    });
  }

  private async runPollLoop(myToken: number): Promise<void> {
    while (this.running && this.loopToken === myToken) {
      const settings = this.settingsStore.getInternal();
      const botToken = settings.telegram.botToken;
      if (!botToken) {
        this.stop();
        return;
      }

      const controller = new AbortController();
      this.abortController = controller;
      const offset = this.telegramStateStore.getLastUpdateOffset();

      const res = await this.apiClient.getUpdates({
        botToken,
        offset,
        timeoutSec: 25,
        signal: controller.signal,
      });

      this.abortController = null;
      if (!this.running || this.loopToken !== myToken) return;

      if (res.ok) {
        this.consecutiveErrors = 0;
        this.status = {
          state: "listening",
          lastPollAt: new Date().toISOString(),
          lastError: null,
        };

        const updates = Array.isArray(res.result) ? res.result : [];
        let nextOffset = offset;
        for (const update of updates) {
          const updateId = Number(update.update_id);
          if (Number.isInteger(updateId) && updateId >= nextOffset) {
            nextOffset = updateId + 1;
            this.telegramStateStore.setLastUpdateOffset(nextOffset);
          }
          try {
            await this.handleUpdate(update);
          } catch (error) {
            this.logger.error("[TelegramBotService] Lỗi xử lý update:", error);
          }
        }
        continue;
      }

      if (res.aborted) return;

      this.consecutiveErrors += 1;
      const isConflict = res.errorCode === 409 || res.statusCode === 409;
      this.status = {
        ...this.status,
        state: "error",
        lastError: isConflict
          ? "Xung đột kết nối (409): Bot đang chạy ở nơi khác."
          : res.error || "Mất kết nối Long Polling Telegram.",
      };

      const delay = BACKOFF_MS[Math.min(this.consecutiveErrors - 1, BACKOFF_MS.length - 1)];
      await new Promise<void>((resolve) => {
        if (!this.running || this.loopToken !== myToken) {
          resolve();
          return;
        }
        this.backoffTimer = setTimeout(() => {
          this.backoffTimer = null;
          resolve();
        }, delay);
      });
    }
  }

  private isAuthorized(chatId: unknown, userId: unknown): boolean {
    const settings = this.settingsStore.getInternal();
    const expectedChats = settings.telegram.allowedChatId
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const expectedUser = settings.telegram.allowedUserId;
    if (expectedChats.length === 0 || !expectedUser) return false;
    return (
      expectedChats.includes(String(chatId ?? "").trim()) &&
      String(userId ?? "").trim() === expectedUser
    );
  }

  async handleUpdate(update: Record<string, unknown>): Promise<void> {
    if (update.callback_query) {
      await this.handleCallbackQuery(update.callback_query as Record<string, unknown>);
      return;
    }
    if (update.message) {
      await this.handleMessage(update.message as Record<string, unknown>);
    }
  }

  private async handleCallbackQuery(cb: Record<string, unknown>): Promise<void> {
    const settings = this.settingsStore.getInternal();
    const botToken = settings.telegram.botToken;
    const msg = cb.message as { chat?: { id?: number }; message_thread_id?: number; is_topic_message?: boolean } | undefined;
    const from = cb.from as { id?: number } | undefined;
    if (!this.isAuthorized(msg?.chat?.id, from?.id)) {
      return;
    }

    const cbId = String(cb.id || "");
    const data = String(cb.data || "");
    const parts = data.split(":");
    if (parts.length < 2) return;

    const [prefix, action, ...rest] = parts;
    const token = rest.join(":");

    if (prefix === "ap" || prefix === "ui") {
      await this.approvalPresenter.handleCallback(botToken, cbId, prefix, action, token);
      return;
    }

    if (prefix === "stop") {
      const threadKey = data.slice("stop:".length);
      const stopped = await this.turnQueue.interruptByThreadKey(threadKey);
      await this.apiClient.answerCallbackQuery({
        botToken,
        callbackQueryId: cbId,
        text: stopped ? "Đã gửi lệnh dừng tới trợ lý." : "Lượt này đã kết thúc.",
      });
      return;
    }

    if (prefix === "mdl") {
      const targetModel = data.slice("mdl:".length);
      const chatId = String(msg?.chat?.id || "");
      const topicId =
        msg?.is_topic_message && Number.isInteger(msg.message_thread_id)
          ? Number(msg.message_thread_id)
          : null;
      const threadKey = buildThreadKey(chatId, topicId);
      this.threadStore.getOrCreate(chatId, topicId);
      this.threadStore.setModelOverride(threadKey, targetModel === "__default__" ? null : targetModel);
      const display = targetModel === "__default__" ? "Mặc định hệ thống" : targetModel;
      await this.apiClient.answerCallbackQuery({
        botToken,
        callbackQueryId: cbId,
        text: `Đã chọn model: ${display}`,
      });
      if ((cb.message as { message_id?: number } | undefined)?.message_id) {
        await this.apiClient.editMessageText({
          botToken,
          chatId,
          messageId: Number((cb.message as { message_id: number }).message_id),
          textHtml: `🧠 Đã đặt model cho luồng này: <b>${escapeTelegramHtml(display)}</b>`,
          replyMarkup: { inline_keyboard: [] },
        });
      }
    }
  }

  private async handleMessage(message: Record<string, unknown>): Promise<void> {
    const settings = this.settingsStore.getInternal();
    const botToken = settings.telegram.botToken;
    const chat = message.chat as { id?: number; title?: string } | undefined;
    const from = message.from as { id?: number } | undefined;

    if (!this.isAuthorized(chat?.id, from?.id)) {
      return;
    }

    const chatId = String(chat!.id);
    const topicId =
      message.is_topic_message && Number.isInteger(message.message_thread_id)
        ? Number(message.message_thread_id)
        : null;
    const topicTitle =
      ((message.reply_to_message as { forum_topic_created?: { name?: string } } | undefined)
        ?.forum_topic_created?.name) || "";

    // Chống replay tin nhắn tồn đọng quá ngưỡng TTL khi máy sleep / restart.
    const msgDateSec = Number(message.date || 0);
    const nowSec = Math.floor(Date.now() / 1000);
    if (msgDateSec > 0 && nowSec - msgDateSec > settings.telegram.maxReplayAgeSec) {
      this.auditStore.log({
        kind: "telegram.stale_skipped",
        threadKey: buildThreadKey(chatId, topicId),
        actor: "system",
        summary: `Bỏ qua tin nhắn cũ quá ${settings.telegram.maxReplayAgeSec}s sau restart/sleep.`,
      });
      return;
    }

    const rawText = String(message.text || message.caption || "").trim();
    const replyToId =
      (message.reply_to_message as { message_id?: number } | undefined)?.message_id ?? null;

    if (rawText && !rawText.startsWith("/")) {
      const handledInput = await this.approvalPresenter.tryHandleAwaitingTextInput(
        botToken,
        chatId,
        topicId,
        replyToId,
        rawText,
      );
      if (handledInput) return;
    }

    if (rawText.startsWith("/")) {
      const handledCmd = await this.handleSlashCommand(
        botToken,
        chatId,
        topicId,
        topicTitle,
        rawText,
      );
      if (handledCmd) return;
    }

    const attachments = await this.inboxDownloader.downloadMessageAttachments(botToken, message);
    if (!rawText && attachments.length === 0) {
      return;
    }

    const promptParts: string[] = [];
    if (rawText) {
      promptParts.push(rawText);
    } else {
      promptParts.push("Người dùng vừa gửi tệp đính kèm, hãy xem và hỏi hoặc xử lý phù hợp.");
    }

    const localImages: string[] = [];
    const docNotes: string[] = [];
    for (const att of attachments) {
      if (att.kind === "image") {
        localImages.push(att.filePath);
        docNotes.push(`Ảnh đính kèm đã lưu tại: ${att.filePath}`);
      } else {
        docNotes.push(`Tệp đính kèm (${att.originalName}, ${att.sizeBytes} bytes) đã lưu tại: ${att.filePath}`);
      }
    }
    if (docNotes.length > 0) {
      promptParts.push("", "[Tệp đính kèm từ Telegram Inbox]", ...docNotes);
    }

    void this.runAssistantTurn({
      botToken,
      chatId,
      topicId,
      topicTitle,
      promptText: promptParts.join("\n"),
      localImages,
      replyToMessageId: Number(message.message_id || 0) || null,
    });
  }

  private async handleSlashCommand(
    botToken: string,
    chatId: string,
    topicId: number | null,
    topicTitle: string,
    rawText: string,
  ): Promise<boolean> {
    const cmd = rawText.split(/\s+/)[0].split("@")[0].toLowerCase();
    const thread = this.threadStore.getOrCreate(chatId, topicId, topicTitle);
    const settings = this.settingsStore.getInternal();

    if (cmd === "/start" || cmd === "/help") {
      await this.apiClient.sendMessage({
        botToken,
        chatId,
        topicId,
        textHtml: [
          "🤖 <b>Codex Personal Assistant đã sẵn sàng</b>",
          "Bạn có thể nhắn yêu cầu bất kỳ, gửi ảnh hoặc tài liệu để xử lý trên máy Mac.",
          "",
          "<b>Lệnh nhanh:</b>",
          "• /status — Xem trạng thái & lượt đang chạy",
          "• /model — Chọn model AI cho luồng này",
          "• /new — Tạo phiên hội thoại mới",
          "• /threads — Xem danh sách luồng/Topic",
          "• /stop — Dừng lượt đang chạy",
        ].join("\n"),
      });
      return true;
    }

    if (cmd === "/new") {
      this.threadStore.resetSession(thread.threadKey);
      await this.apiClient.sendMessage({
        botToken,
        chatId,
        topicId,
        textHtml: "🆕 Đã tạo phiên hội thoại mới cho luồng này.",
      });
      return true;
    }

    if (cmd === "/stop") {
      const stopped = await this.turnQueue.interruptByThreadKey(thread.threadKey);
      await this.apiClient.sendMessage({
        botToken,
        chatId,
        topicId,
        textHtml: stopped
          ? "⏹ Đã gửi yêu cầu dừng lượt hiện tại."
          : "ℹ️ Không có lượt nào đang chạy trong luồng này.",
      });
      return true;
    }

    if (cmd === "/status") {
      const active = this.turnQueue.getActiveTurnsSnapshot();
      const currentModel = thread.modelOverride || this.homeSync.resolveEffectiveModel(settings);
      const lines = [
        "📊 <b>Trạng thái Trợ lý</b>",
        `• Luồng: <code>${escapeTelegramHtml(thread.threadKey)}</code>`,
        `• Model hiện tại: <code>${escapeTelegramHtml(currentModel)}</code>`,
        `• Số lượt đang chạy: <b>${active.length}</b>`,
      ];
      for (const item of active) {
        lines.push(`  ▸ <code>${escapeTelegramHtml(item.threadKey)}</code> (${escapeTelegramHtml(item.statusLine)})`);
      }
      await this.apiClient.sendMessage({
        botToken,
        chatId,
        topicId,
        textHtml: lines.join("\n"),
      });
      return true;
    }

    if (cmd === "/threads") {
      const list = this.threadStore.listAll().slice(0, 10);
      const lines = ["🧵 <b>Các luồng gần đây</b>"];
      for (const item of list) {
        lines.push(
          `• <b>${escapeTelegramHtml(item.title || item.threadKey)}</b> — <code>${escapeTelegramHtml(item.threadKey)}</code>`,
        );
      }
      await this.apiClient.sendMessage({
        botToken,
        chatId,
        topicId,
        textHtml: lines.join("\n"),
      });
      return true;
    }

    if (cmd === "/model") {
      const models = this.homeSync.readGatewayCatalog(settings.gateway.allowM365Copilot);
      const rows: Array<Array<{ text: string; callback_data: string }>> = [];
      for (const m of models.slice(0, 12)) {
        rows.push([
          {
            text: `${m.displayName} (${m.slug})`,
            callback_data: `mdl:${m.slug}`,
          },
        ]);
      }
      rows.push([{ text: "🔄 Dùng mặc định hệ thống", callback_data: "mdl:__default__" }]);
      await this.apiClient.sendMessage({
        botToken,
        chatId,
        topicId,
        textHtml: "🧠 <b>Chọn model cho luồng này:</b>",
        replyMarkup: { inline_keyboard: rows },
      });
      return true;
    }

    return false;
  }

  private async runAssistantTurn(params: {
    botToken: string;
    chatId: string;
    topicId: number | null;
    topicTitle: string;
    promptText: string;
    localImages: string[];
    replyToMessageId: number | null;
  }): Promise<void> {
    const thread = this.threadStore.getOrCreate(params.chatId, params.topicId, params.topicTitle);
    const placeholder = await this.apiClient.sendMessage({
      botToken: params.botToken,
      chatId: params.chatId,
      topicId: params.topicId,
      replyToMessageId: params.replyToMessageId,
      textHtml: "⏳ <b>Đang xếp hàng & khởi chạy trợ lý...</b>",
      replyMarkup: {
        inline_keyboard: [[{ text: "⏹ Dừng", callback_data: `stop:${thread.threadKey}` }]],
      },
    });

    const placeholderId = placeholder.ok ? (placeholder.result?.message_id ?? null) : null;
    let lastEditAt = 0;
    let lastRendered = "";
    let finished = false;
    let editChain = Promise.resolve();

    const typingTimer = setInterval(() => {
      void this.apiClient.sendChatAction({
        botToken: params.botToken,
        chatId: params.chatId,
        topicId: params.topicId,
        action: "typing",
      });
    }, 4500);

    try {
      const result = await this.turnQueue.enqueueTurn({
        chatId: params.chatId,
        topicId: params.topicId,
        topicTitle: params.topicTitle,
        promptText: params.promptText,
        localImages: params.localImages,
        onProgress: (evt) => {
          if (finished || !placeholderId) return;
          const now = Date.now();
          if (now - lastEditAt < PROGRESS_EDIT_THROTTLE_MS && evt.type === "delta") {
            return;
          }
          const status = evt.statusLine || "Đang xử lý...";
          const preview = evt.text
            ? `\n\n${escapeTelegramHtml(evt.text.slice(-1500))}`
            : "";
          const nextHtml = `🤖 <i>${escapeTelegramHtml(status)}</i>${preview}`.slice(0, 4000);
          if (nextHtml === lastRendered) return;
          lastEditAt = now;
          lastRendered = nextHtml;
          editChain = editChain
            .then(async () => {
              if (finished) return;
              await this.apiClient.editMessageText({
                botToken: params.botToken,
                chatId: params.chatId,
                messageId: placeholderId,
                textHtml: nextHtml,
                replyMarkup: {
                  inline_keyboard: [[{ text: "⏹ Dừng", callback_data: `stop:${thread.threadKey}` }]],
                },
              });
            })
            .catch(() => {});
        },
      });

      finished = true;
      await editChain;

      const finalBody =
        result.status === "completed"
          ? result.finalText.trim() || "✅ Đã hoàn tất."
          : result.status === "interrupted"
            ? `⏹ Đã dừng theo yêu cầu.${result.finalText ? `\n\n${result.finalText}` : ""}`
            : `❌ Lỗi: ${result.error || "Không xác định"}`;

      const convertedMdV2 =
        finalBody.length <= LONG_MESSAGE_THRESHOLD
          ? convertMarkdownToTelegramV2(finalBody)
          : null;

      if (finalBody.length <= LONG_MESSAGE_THRESHOLD && convertedMdV2 && convertedMdV2.length <= 4096) {
        if (placeholderId) {
          await this.apiClient.editMessageText({
            botToken: params.botToken,
            chatId: params.chatId,
            messageId: placeholderId,
            textHtml: convertedMdV2,
            parseMode: "MarkdownV2",
            fallbackPlainText: finalBody,
            replyMarkup: { inline_keyboard: [] },
          });
        } else {
          await this.apiClient.sendMessage({
            botToken: params.botToken,
            chatId: params.chatId,
            topicId: params.topicId,
            textHtml: convertedMdV2,
            parseMode: "MarkdownV2",
            fallbackPlainText: finalBody,
          });
        }
      } else if (finalBody.length <= LONG_MESSAGE_THRESHOLD) {
        const html = escapeTelegramHtml(finalBody);
        if (placeholderId) {
          await this.apiClient.editMessageText({
            botToken: params.botToken,
            chatId: params.chatId,
            messageId: placeholderId,
            textHtml: html,
            replyMarkup: { inline_keyboard: [] },
          });
        } else {
          await this.apiClient.sendMessage({
            botToken: params.botToken,
            chatId: params.chatId,
            topicId: params.topicId,
            textHtml: html,
          });
        }
      } else {
        const excerpt = `${escapeTelegramHtml(finalBody.slice(0, 1500))}...\n\n📄 <i>Nội dung đầy đủ được đính kèm bên dưới.</i>`;
        if (placeholderId) {
          await this.apiClient.editMessageText({
            botToken: params.botToken,
            chatId: params.chatId,
            messageId: placeholderId,
            textHtml: excerpt,
            replyMarkup: { inline_keyboard: [] },
          });
        }
        await this.apiClient.sendDocumentBuffer({
          botToken: params.botToken,
          chatId: params.chatId,
          topicId: params.topicId,
          fileName: `assistant-reply-${Date.now()}.md`,
          buffer: Buffer.from(finalBody, "utf8"),
          mimeType: "text/markdown; charset=utf-8",
        });
      }
    } catch (error) {
      finished = true;
      await editChain;
      const msg = error instanceof Error ? error.message : String(error);
      if (placeholderId) {
        await this.apiClient.editMessageText({
          botToken: params.botToken,
          chatId: params.chatId,
          messageId: placeholderId,
          textHtml: `❌ <b>Lỗi xử lý:</b> ${escapeTelegramHtml(msg)}`,
          replyMarkup: { inline_keyboard: [] },
        });
      }
    } finally {
      clearInterval(typingTimer);
    }
  }
}
