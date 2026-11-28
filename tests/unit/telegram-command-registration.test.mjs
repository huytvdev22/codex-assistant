import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { AuditStore } from "../../dist/db/audit-store.js";
import { AssistantDatabase } from "../../dist/db/database.js";
import { TelegramStateStore } from "../../dist/db/telegram-state-store.js";
import { ThreadStore } from "../../dist/db/thread-store.js";
import { TelegramBotService } from "../../dist/telegram/telegram-bot-service.js";

const tempDirs = [];

function createServiceHarness(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-assistant-tg-cmdreg-"));
  tempDirs.push(dir);
  const assistantDb = new AssistantDatabase(path.join(dir, "assistant.db"));
  const telegramStateStore = new TelegramStateStore(assistantDb.db);
  const threadStore = new ThreadStore(assistantDb.db);
  const auditStore = new AuditStore(assistantDb.db);

  const botToken = options.botToken ?? "55555:secret-cmdreg-token";
  const allowedChatId = options.allowedChatId ?? "2002,-100777";
  const allowedUserId = options.allowedUserId ?? "2002";

  const setMyCommandsCalls = [];
  const setChatMenuButtonCalls = [];
  const otherApiCalls = [];
  let getUpdatesCalls = 0;
  const warnings = [];

  const apiClient = {
    async setMyCommands(token, commands, scope) {
      setMyCommandsCalls.push({ token, commands, scope });
      if (options.onSetMyCommands) {
        return options.onSetMyCommands({ token, commands, scope, callIndex: setMyCommandsCalls.length });
      }
      return { ok: true, result: true };
    },
    async setChatMenuButton(token, menuButton, chatId) {
      setChatMenuButtonCalls.push({ token, menuButton, chatId });
      if (options.onSetChatMenuButton) {
        return options.onSetChatMenuButton({ token, menuButton, chatId, callIndex: setChatMenuButtonCalls.length });
      }
      return { ok: true, result: true };
    },
    async deleteMyCommands() {
      otherApiCalls.push("deleteMyCommands");
      return { ok: true, result: true };
    },
    async getUpdates(params) {
      getUpdatesCalls += 1;
      return new Promise((resolve) => {
        if (params.signal?.aborted) {
          resolve({ ok: false, aborted: true });
          return;
        }
        params.signal?.addEventListener(
          "abort",
          () => resolve({ ok: false, aborted: true }),
          { once: true },
        );
      });
    },
  };

  const settingsStore = {
    getInternal() {
      return {
        telegram: {
          botToken,
          botUsername: "test_bot",
          allowedChatId,
          allowedUserId,
          maxReplayAgeSec: 300,
        },
      };
    },
  };

  const bot = new TelegramBotService(
    apiClient,
    settingsStore,
    telegramStateStore,
    threadStore,
    { getActiveTurnsSnapshot: () => [], interruptByThreadKey: async () => false },
    { setOnMessageSent() {}, handleCallback: async () => {}, tryHandleAwaitingTextInput: async () => false },
    { downloadMessageAttachments: async () => [] },
    { resolveEffectiveModel: () => "gpt-5.3-codex" },
    auditStore,
    {
      info() {},
      warn(...args) {
        warnings.push(args.map((a) => String(a)).join(" "));
      },
      error() {},
    },
    { commandRetryDelaysMs: options.commandRetryDelaysMs ?? [0, 0] },
  );

  return {
    assistantDb,
    bot,
    botToken,
    setMyCommandsCalls,
    setChatMenuButtonCalls,
    otherApiCalls,
    getUpdatesCalls: () => getUpdatesCalls,
    warnings,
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

describe("TelegramBotService registerCommands", () => {
  it("đăng ký đầy đủ lệnh cho default, all_group_chats, chat và chat_member (chỉ group), không block start() và không duplicate polling", async () => {
    const h = createServiceHarness({
      allowedChatId: "2002, -100777",
      allowedUserId: "2002",
    });

    try {
      const started1 = h.bot.start();
      const started2 = h.bot.start();
      assert.equal(started1, true);
      assert.equal(started2, true);

      // Chờ microtask / async setup hoàn tất
      await new Promise((r) => setTimeout(r, 20));

      assert.equal(h.getUpdatesCalls(), 1);
      assert.equal(h.otherApiCalls.length, 0);
      assert.equal(h.setChatMenuButtonCalls.length, 1);
      assert.deepEqual(h.setChatMenuButtonCalls[0].menuButton, { type: "commands" });

      const scopes = h.setMyCommandsCalls.map((c) => c.scope ?? null);
      assert.deepEqual(scopes, [
        null,
        { type: "all_group_chats" },
        { type: "chat", chat_id: "2002" },
        { type: "chat", chat_id: "-100777" },
        { type: "chat_member", chat_id: "-100777", user_id: 2002 },
      ]);

      for (const call of h.setMyCommandsCalls) {
        const names = call.commands.map((c) => c.command);
        assert.ok(names.includes("approval"), "Phải có lệnh approval");
        assert.ok(names.includes("menu"), "Phải giữ lệnh menu");
        assert.ok(names.includes("status"), "Phải giữ lệnh status");
        assert.ok(names.includes("help"), "Phải giữ lệnh help");
        assert.equal(names.length, 14);
      }
      assert.equal(h.warnings.length, 0);
    } finally {
      h.bot.stop();
      h.assistantDb.close();
    }
  });

  it("retry có giới hạn khi lỗi tạm thời hoặc promise reject, không retry lỗi 400 và không bao giờ lộ bot token", async () => {
    let defaultAttempts = 0;
    let groupAttempts = 0;
    let chatAttempts = 0;
    const secretToken = "88888:never-leak-this-token";

    const h = createServiceHarness({
      botToken: secretToken,
      allowedChatId: "2002",
      allowedUserId: "2002",
      commandRetryDelaysMs: [0, 0],
      onSetMyCommands: async ({ scope }) => {
        if (!scope) {
          defaultAttempts += 1;
          if (defaultAttempts < 3) {
            return {
              ok: false,
              statusCode: 502,
              errorCode: 502,
              error: `Telegram API lỗi: Bad Gateway /bot${secretToken}/setMyCommands`,
            };
          }
          return { ok: true, result: true };
        }
        if (scope.type === "all_group_chats") {
          groupAttempts += 1;
          throw new Error(`ECONNRESET https://api.telegram.org/bot${secretToken}/setMyCommands`);
        }
        if (scope.type === "chat") {
          chatAttempts += 1;
          return {
            ok: false,
            statusCode: 400,
            errorCode: 400,
            error: `Bad Request: chat not found (${secretToken})`,
          };
        }
        return { ok: true, result: true };
      },
      onSetChatMenuButton: async () => ({
        ok: false,
        statusCode: 429,
        errorCode: 429,
        error: "Too Many Requests",
      }),
    });

    try {
      const started = h.bot.start();
      assert.equal(started, true);

      await new Promise((r) => setTimeout(r, 30));

      assert.equal(defaultAttempts, 3, "Lỗi 502 phải retry tối đa 2 lần rồi thành công");
      assert.equal(groupAttempts, 3, "Promise reject phải retry tối đa 3 lần thử rồi dừng");
      assert.equal(chatAttempts, 1, "Lỗi 400 không được retry");
      assert.equal(h.setChatMenuButtonCalls.length, 3, "Lỗi 429 phải retry tối đa 3 lần thử");

      assert.ok(h.warnings.length > 0);
      for (const w of h.warnings) {
        assert.equal(w.includes(secretToken), false, "Log cảnh báo không được chứa botToken");
      }
      assert.equal(h.getUpdatesCalls(), 1, "Polling vẫn chạy bình thường dù registerCommands có lỗi");
    } finally {
      h.bot.stop();
      h.assistantDb.close();
    }
  });
});
