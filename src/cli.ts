#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import dns from "node:dns";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";

// Trên mạng IPv4-only có độ trễ >250ms tới Telegram, autoSelectFamily mặc định (250ms) gây ETIMEDOUT giả.
dns.setDefaultResultOrder("ipv4first");
net.setDefaultAutoSelectFamilyAttemptTimeout(5000);
import { CodexHomeSynchronizer } from "./config/codex-home-sync.js";
import { resolveAssistantPaths } from "./config/paths.js";
import { SettingsStore } from "./config/settings-store.js";
import { AssistantDaemon } from "./daemon.js";
import { AssistantDatabase } from "./db/database.js";
import { TelegramStateStore } from "./db/telegram-state-store.js";
import { TelegramApiClient } from "./telegram/telegram-api-client.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

async function runSetup(): Promise<void> {
  const paths = resolveAssistantPaths();
  const db = new AssistantDatabase(paths.databasePath);
  const settingsStore = new SettingsStore(paths);
  const tgState = new TelegramStateStore(db.db);
  const api = new TelegramApiClient();

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log("=== Thiết lập 1.codex-assistant ===");
    const current = settingsStore.getInternal();
    const tokenInput = (
      await rl.question(
        `Nhập Telegram Bot Token${current.telegram.botToken ? " (Enter để giữ token cũ)" : ""}: `,
      )
    ).trim();
    const botToken = tokenInput || current.telegram.botToken;
    if (!botToken) {
      throw new Error("Cần nhập Bot Token từ @BotFather để tiếp tục.");
    }

    const me = await api.getMe(botToken);
    if (!me.ok || !me.result) {
      throw new Error(me.error || "Không xác thực được Bot Token.");
    }

    console.log(
      `✅ Đã nhận diện Bot @${me.result.username}. Hãy mở Telegram và nhắn "/start" vào bot (hoặc vào Topic trong Private Group có bot) trong 60 giây...`,
    );

    let offset = tgState.getLastUpdateOffset();
    const deadline = Date.now() + 60000;
    let paired: { chatId: string; userId: string; label: string } | null = null;

    while (Date.now() < deadline && !paired) {
      const res = await api.getUpdates({
        botToken,
        offset,
        timeoutSec: 5,
        allowedUpdates: ["message"],
      });
      if (!res.ok) throw new Error(res.error || "Lỗi polling Telegram.");
      for (const update of res.result ?? []) {
        const updateId = Number(update.update_id);
        if (Number.isInteger(updateId) && updateId >= offset) {
          offset = updateId + 1;
          tgState.setLastUpdateOffset(offset);
        }
        const msg = update.message as Record<string, unknown> | undefined;
        const from = msg?.from as { id?: number; is_bot?: boolean; username?: string; first_name?: string } | undefined;
        const chat = msg?.chat as { id?: number } | undefined;
        if (from?.id && !from.is_bot && chat?.id) {
          paired = {
            chatId: String(chat.id),
            userId: String(from.id),
            label: from.username ? `@${from.username}` : from.first_name || String(from.id),
          };
          break;
        }
      }
    }

    if (!paired) {
      throw new Error("Hết 60 giây vẫn chưa nhận được tin nhắn ghép nối.");
    }

    settingsStore.update({
      telegram: {
        botToken,
        botUsername: me.result.username || "",
        allowedChatId: paired.chatId,
        allowedUserId: paired.userId,
      },
    });

    const syncer = new CodexHomeSynchronizer(
      paths,
      path.join(__dirname, "mcp", "assistant-telegram-mcp.js"),
      () => `http://127.0.0.1:${settingsStore.getInternal().webUi.port}/internal/mcp`,
      () => "setup-placeholder",
    );
    const { effectiveModel } = syncer.sync(settingsStore.getInternal());

    await api.sendMessage({
      botToken,
      chatId: paired.chatId,
      textHtml: `✅ Đã ghép nối thành công với <b>${paired.label}</b>! Chạy <code>npm start</code> trên máy tính để bắt đầu dùng trợ lý.`,
    });

    console.log(`✅ Đã lưu cấu hình cho ${paired.label} (chatId=${paired.chatId}, userId=${paired.userId}).`);
    console.log(`✅ Model mặc định: ${effectiveModel}`);
    console.log(`👉 Chạy "npm start" để khởi động Daemon và mở Web UI tại http://127.0.0.1:${settingsStore.getInternal().webUi.port}`);
  } finally {
    rl.close();
    db.close();
  }
}

async function runStart(background: boolean): Promise<void> {
  const paths = resolveAssistantPaths();
  if (background) {
    fs.mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 });
    const outFd = fs.openSync(paths.logFilePath, "a");
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "start"], {
      detached: true,
      stdio: ["ignore", outFd, outFd],
    });
    child.unref();
    console.log(`[codex-assistant] Đã khởi chạy nền (PID ${child.pid}). Log: ${paths.logFilePath}`);
    return;
  }

  const daemon = new AssistantDaemon(paths);
  const shutdown = async () => {
    await daemon.stop();
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
  await daemon.start();
}

function runStop(): void {
  const paths = resolveAssistantPaths();
  if (!fs.existsSync(paths.pidFilePath)) {
    console.log("Daemon hiện không chạy (không tìm thấy daemon.pid).");
    return;
  }
  const pid = Number(fs.readFileSync(paths.pidFilePath, "utf8").trim());
  if (!Number.isInteger(pid) || pid <= 0) {
    console.log("PID không hợp lệ.");
    return;
  }
  try {
    process.kill(pid, "SIGTERM");
    console.log(`Đã gửi tín hiệu dừng tới Daemon (PID ${pid}).`);
  } catch (err) {
    console.log(`Không dừng được PID ${pid}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function runStatus(): Promise<void> {
  const paths = resolveAssistantPaths();
  const settings = new SettingsStore(paths).getInternal();
  const url = `http://${settings.webUi.host}:${settings.webUi.port}/api/status`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
    const data = await res.json();
    console.log(JSON.stringify(data, null, 2));
  } catch (err) {
    console.error(`Daemon chưa phản hồi tại ${url}: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}

async function runDoctor(): Promise<void> {
  const paths = resolveAssistantPaths();
  const settings = new SettingsStore(paths).getInternal();
  console.log("=== Chẩn đoán hệ thống 1.codex-assistant ===");
  console.log(`• Node.js: ${process.version}`);
  try {
    const ver = execFileSync("codex", ["--version"], {
      encoding: "utf8",
      shell: process.platform === "win32",
    }).trim();
    console.log(`• Codex CLI: ${ver}`);
  } catch {
    console.error("❌ Không tìm thấy lệnh `codex` trong PATH.");
    process.exitCode = 1;
  }

  console.log(`• Workspace: ${paths.workspaceDir} (${fs.existsSync(paths.workspaceDir) ? "OK" : "chưa tạo"})`);
  for (const root of settings.security.allowedRoots) {
    try {
      fs.accessSync(root, fs.constants.R_OK);
      console.log(`• Allowed Root OK: ${root}`);
    } catch (err) {
      console.warn(`⚠️ Thiếu quyền truy cập TCC hoặc chưa tồn tại: ${root} (${err instanceof Error ? err.message : String(err)})`);
    }
  }

  console.log(`• Catalog Gateway: ${fs.existsSync(paths.gatewayCatalogPath) ? "OK" : "⚠️ Chưa có catalog.json"}`);
  try {
    const res = await fetch(`${settings.gateway.baseUrl}/healthz`, { signal: AbortSignal.timeout(3000) });
    console.log(`• codex-chatgpt-web (${settings.gateway.baseUrl}): ${res.ok ? "Online" : `HTTP ${res.status}`}`);
  } catch {
    console.warn(`⚠️ codex-chatgpt-web đang Offline tại ${settings.gateway.baseUrl}`);
  }

  const tgReady = Boolean(
    settings.telegram.botToken && settings.telegram.allowedChatId && settings.telegram.allowedUserId,
  );
  console.log(`• Telegram Bot: ${tgReady ? `Đã ghép nối (@${settings.telegram.botUsername || "bot"})` : "⚠️ Chưa ghép nối (chạy npm run setup)"}`);
}

async function main(): Promise<void> {
  const cmd = process.argv[2] || "status";
  const hasBgFlag = process.argv.includes("--daemon");

  if (cmd === "setup") {
    await runSetup();
    return;
  }
  if (cmd === "start") {
    await runStart(hasBgFlag);
    return;
  }
  if (cmd === "stop") {
    runStop();
    return;
  }
  if (cmd === "status") {
    await runStatus();
    return;
  }
  if (cmd === "doctor") {
    await runDoctor();
    return;
  }
  if (cmd === "install-launchd") {
    if (process.platform !== "darwin") {
      throw new Error("Lệnh install-launchd chỉ hỗ trợ macOS. Trên Windows/Linux, hãy chạy: node dist/cli.js start --daemon");
    }
    execFileSync(process.execPath, [path.join(repoRoot, "scripts", "install-launchd.mjs")], {
      stdio: "inherit",
    });
    return;
  }

  console.log("Cách dùng: codex-assistant <setup|start [--daemon]|stop|status|doctor|install-launchd>");
}

main().catch((err) => {
  console.error("[codex-assistant] Lỗi:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
