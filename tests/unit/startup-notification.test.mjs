import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { resolveAssistantPaths } from "../../dist/config/paths.js";
import { AssistantDaemon } from "../../dist/daemon.js";

function createTestDaemon(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const homeDir = path.join(root, "home");
  const paths = resolveAssistantPaths({
    homeDir,
    dataDir: path.join(homeDir, ".codex-assistant"),
    workspaceDir: path.join(homeDir, "CodexAssistant"),
  });
  const daemon = new AssistantDaemon(paths);
  daemon.settingsStore.update({
    webUi: { host: "127.0.0.1", port: 0 },
  });
  daemon.adminServer.start = async () => {};
  daemon.adminServer.stop = async () => {};
  daemon.gatewayWatcher.start = () => {};
  daemon.gatewayWatcher.stop = () => {};

  let stopped = false;
  const cleanup = async () => {
    try {
      if (!stopped) {
        stopped = true;
        await daemon.stop();
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  };

  return { root, daemon, cleanup };
}

function mockTelegramPolling(daemon, onSendMessage) {
  daemon.telegramApi.setMyCommands = async () => ({ ok: true, result: true });
  daemon.telegramApi.setChatMenuButton = async () => ({ ok: true, result: true });
  daemon.telegramApi.getUpdates = ({ signal }) =>
    new Promise((resolve) => {
      if (signal?.aborted) {
        resolve({ ok: false, aborted: true, error: "Aborted" });
        return;
      }
      signal?.addEventListener(
        "abort",
        () => resolve({ ok: false, aborted: true, error: "Aborted" }),
        { once: true },
      );
    });
  daemon.telegramApi.sendMessage = onSendMessage;
}

test("Startup notification: gửi thông báo tiếng Việt khi daemon khởi động thành công với cấu hình đã ghép nối", async () => {
  const { daemon, cleanup } = createTestDaemon("codex-assistant-startup-ok-");
  const botToken = "123456:TEST_SECRET_TOKEN_XYZ";
  daemon.settingsStore.update({
    telegram: {
      botToken,
      allowedChatId: "111222, 333444",
      allowedUserId: "999000",
    },
  });

  const sentMessages = [];
  mockTelegramPolling(daemon, async (params) => {
    sentMessages.push(params);
    return { ok: true, result: { message_id: 101 } };
  });

  try {
    await daemon.start();

    assert.equal(sentMessages.length, 1);
    const msg = sentMessages[0];
    assert.equal(msg.botToken, botToken);
    assert.equal(msg.chatId, "111222");
    assert.match(msg.textHtml, /CodexAssistant đã khởi động/);
    assert.match(msg.textHtml, /Asia\/Ho_Chi_Minh/);
    assert.match(msg.textHtml, new RegExp(`PID: ${process.pid}`));
    assert.match(msg.textHtml, /Telegram: Đang lắng nghe/);
    assert.doesNotMatch(msg.textHtml, /Codex sẵn sàng|Gateway.*sẵn sàng|Gateway.*online/i);
    assert.doesNotMatch(msg.textHtml, new RegExp(botToken));
    assert.doesNotMatch(msg.textHtml, new RegExp(daemon.adminServer.getInternalSecret()));
  } finally {
    await cleanup();
  }
});

test("Startup notification: bỏ qua khi Telegram chưa ghép nối (start trả về false)", async () => {
  const { daemon, cleanup } = createTestDaemon("codex-assistant-startup-unpaired-");
  const sentMessages = [];
  mockTelegramPolling(daemon, async (params) => {
    sentMessages.push(params);
    return { ok: true, result: { message_id: 102 } };
  });

  try {
    await daemon.start();
    assert.equal(sentMessages.length, 0);
  } finally {
    await cleanup();
  }
});

test("Startup notification: cô lập lỗi khi API trả về thất bại hoặc ném ngoại lệ, không làm hỏng daemon.start và không lộ token", async () => {
  const botToken = "654321:SENSITIVE_TOKEN_ABC";
  const warnLogs = [];
  const originalWarn = console.warn;
  console.warn = (...args) => {
    warnLogs.push(args.map((a) => String(a)).join(" "));
  };

  try {
    // Trường hợp 1: sendMessage trả về { ok: false }.
    const { daemon, cleanup } = createTestDaemon("codex-assistant-startup-fail-");
    try {
      daemon.settingsStore.update({
        telegram: {
          botToken,
          allowedChatId: "111222",
          allowedUserId: "999000",
        },
      });
      mockTelegramPolling(daemon, async () => ({
        ok: false,
        errorCode: 500,
        error: `Lỗi giả lập với token ${botToken}`,
      }));
      await daemon.start();
      assert.equal(daemon.telegramBot.getStatus().state, "listening");
    } finally {
      await cleanup();
    }

    // Trường hợp 2: sendMessage ném exception có chứa token.
    const { daemon: daemon2, cleanup: cleanup2 } = createTestDaemon("codex-assistant-startup-throw-");
    try {
      daemon2.settingsStore.update({
        telegram: {
          botToken,
          allowedChatId: "111222",
          allowedUserId: "999000",
        },
      });
      mockTelegramPolling(daemon2, async () => {
        throw new Error(`Network failure for ${botToken}`);
      });
      await daemon2.start();
      assert.equal(daemon2.telegramBot.getStatus().state, "listening");
    } finally {
      await cleanup2();
    }

    // Trường hợp 3: sendSystemAlert ném exception trực tiếp.
    const { daemon: daemon3, cleanup: cleanup3 } = createTestDaemon("codex-assistant-startup-alert-throw-");
    try {
      daemon3.settingsStore.update({
        telegram: {
          botToken,
          allowedChatId: "111222",
          allowedUserId: "999000",
        },
      });
      mockTelegramPolling(daemon3, async () => ({ ok: true, result: { message_id: 103 } }));
      daemon3.telegramBot.sendSystemAlert = async () => {
        throw new Error(`Unexpected alert error ${botToken}`);
      };
      await daemon3.start();
      assert.equal(daemon3.telegramBot.getStatus().state, "listening");
    } finally {
      await cleanup3();
    }

    const combinedLogs = warnLogs.join("\n");
    assert.ok(warnLogs.length > 0);
    assert.doesNotMatch(combinedLogs, new RegExp(botToken));
  } finally {
    console.warn = originalWarn;
  }
});

test("Startup notification: không gửi trùng khi TelegramBotService.reconfigure() hoặc stop/start polling", async () => {
  const { daemon, cleanup } = createTestDaemon("codex-assistant-startup-reconfig-");
  daemon.settingsStore.update({
    telegram: {
      botToken: "123456:TEST_RECONFIG_TOKEN",
      allowedChatId: "111222",
      allowedUserId: "999000",
    },
  });

  const sentMessages = [];
  mockTelegramPolling(daemon, async (params) => {
    sentMessages.push(params);
    return { ok: true, result: { message_id: 104 } };
  });

  try {
    await daemon.start();
    assert.equal(sentMessages.length, 1);

    daemon.telegramBot.reconfigure();
    daemon.telegramBot.stop();
    assert.equal(daemon.telegramBot.start(), true);

    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(sentMessages.length, 1);
  } finally {
    await cleanup();
  }
});
