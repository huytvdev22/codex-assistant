import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CodexAppServerClient } from "./codex/codex-app-server-client.js";
import { TurnQueueManager } from "./codex/turn-queue-manager.js";
import { CodexHomeSynchronizer } from "./config/codex-home-sync.js";
import { resolveAssistantPaths, type AssistantPaths } from "./config/paths.js";
import { SettingsStore } from "./config/settings-store.js";
import { ApprovalModeStore } from "./db/approval-mode-store.js";
import { ApprovalStore } from "./db/approval-store.js";
import { AuditStore } from "./db/audit-store.js";
import { AssistantDatabase } from "./db/database.js";
import { TelegramStateStore } from "./db/telegram-state-store.js";
import { ThreadStore } from "./db/thread-store.js";
import { TurnLogStore } from "./db/turn-log-store.js";
import { GatewayHealthWatcher } from "./gateway/gateway-health-watcher.js";
import { MemoryLoader } from "./memory/memory-loader.js";
import { PathPolicy } from "./security/path-policy.js";
import { handleRuntimeServerRequest } from "./security/runtime-approval-handler.js";
import { ApprovalPresenter } from "./telegram/approval-presenter.js";
import { InboxDownloader } from "./telegram/inbox-downloader.js";
import { sanitizeToken, TelegramApiClient } from "./telegram/telegram-api-client.js";
import { TelegramBotService } from "./telegram/telegram-bot-service.js";
import { AdminServer } from "./web/admin-server.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function formatStartupTime(now = new Date()): string {
  return new Intl.DateTimeFormat("vi-VN", {
    timeZone: "Asia/Ho_Chi_Minh",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).format(now);
}

export class AssistantDaemon {
  public readonly paths: AssistantPaths;
  public readonly database: AssistantDatabase;
  public readonly settingsStore: SettingsStore;
  public readonly threadStore: ThreadStore;
  public readonly approvalStore: ApprovalStore;
  public readonly approvalModeStore: ApprovalModeStore;
  public readonly telegramStateStore: TelegramStateStore;
  public readonly auditStore: AuditStore;
  public readonly turnLogStore: TurnLogStore;
  public readonly memoryLoader: MemoryLoader;
  public readonly pathPolicy: PathPolicy;
  public readonly adminServer: AdminServer;
  public readonly homeSync: CodexHomeSynchronizer;
  public readonly codexClient: CodexAppServerClient;
  public readonly turnQueue: TurnQueueManager;
  public readonly telegramApi: TelegramApiClient;
  public readonly approvalPresenter: ApprovalPresenter;
  public readonly inboxDownloader: InboxDownloader;
  public readonly telegramBot: TelegramBotService;
  public readonly gatewayWatcher: GatewayHealthWatcher;

  constructor(paths: AssistantPaths = resolveAssistantPaths()) {
    this.paths = paths;
    this.database = new AssistantDatabase(paths.databasePath);
    this.settingsStore = new SettingsStore(paths);
    this.threadStore = new ThreadStore(this.database.db);
    this.approvalStore = new ApprovalStore(this.database.db);
    this.approvalModeStore = new ApprovalModeStore(this.database.db);
    this.telegramStateStore = new TelegramStateStore(this.database.db);
    this.auditStore = new AuditStore(this.database.db);
    this.turnLogStore = new TurnLogStore(this.database.db);
    this.memoryLoader = new MemoryLoader(paths);
    this.memoryLoader.ensureWorkspaceScaffold();

    this.pathPolicy = new PathPolicy(
      paths,
      () => this.settingsStore.getInternal().security.allowedRoots,
    );

    const mcpScriptPath = path.join(__dirname, "mcp", "assistant-telegram-mcp.js");
    const uiDistDir = path.resolve(__dirname, "ui");

    this.adminServer = new AdminServer({
      paths,
      uiDistDir,
      settingsStore: this.settingsStore,
      threadStore: this.threadStore,
      approvalStore: this.approvalStore,
      auditStore: this.auditStore,
      memoryLoader: this.memoryLoader,
      pathPolicy: this.pathPolicy,
      getHomeSync: () => this.homeSync,
      getCodexClient: () => this.codexClient,
      getTurnQueue: () => this.turnQueue,
      getTelegramApi: () => this.telegramApi,
      getTelegramBot: () => this.telegramBot,
      getGatewayWatcher: () => this.gatewayWatcher,
    });

    this.homeSync = new CodexHomeSynchronizer(
      paths,
      mcpScriptPath,
      () => this.adminServer.getInternalMcpUrl(),
      () => this.adminServer.getInternalSecret(),
    );

    this.codexClient = new CodexAppServerClient({
      codexHomeDir: paths.codexHomeDir,
    });

    this.turnQueue = new TurnQueueManager(
      this.codexClient,
      paths,
      this.settingsStore,
      this.homeSync,
      this.threadStore,
      this.memoryLoader,
      this.pathPolicy,
      this.auditStore,
      this.approvalModeStore,
    );

    this.telegramApi = new TelegramApiClient();
    this.approvalPresenter = new ApprovalPresenter(
      this.telegramApi,
      this.approvalStore,
      this.codexClient,
      this.auditStore,
    );
    this.inboxDownloader = new InboxDownloader(paths, this.telegramApi);
    this.telegramBot = new TelegramBotService(
      this.telegramApi,
      this.settingsStore,
      this.telegramStateStore,
      this.threadStore,
      this.turnQueue,
      this.approvalPresenter,
      this.inboxDownloader,
      this.homeSync,
      this.auditStore,
    );

    this.turnQueue.setServerRequestHandler(async (req, thread, context) => {
      await handleRuntimeServerRequest(
        {
          settingsStore: this.settingsStore,
          approvalModeStore: this.approvalModeStore,
          pathPolicy: this.pathPolicy,
          codexClient: this.codexClient,
          approvalPresenter: this.approvalPresenter,
          auditStore: this.auditStore,
        },
        req,
        thread,
        context,
      );
    });

    this.gatewayWatcher = new GatewayHealthWatcher(
      this.settingsStore,
      this.auditStore,
      async (title, body) => {
        await this.telegramBot.sendSystemAlert(title, body);
      },
    );

    this.telegramBot.setMemoryLoader(this.memoryLoader);
    this.telegramBot.setGatewayWatcher(this.gatewayWatcher);
    this.telegramBot.setTurnLogStore(this.turnLogStore);
    this.telegramBot.setApprovalModeStore(this.approvalModeStore);
  }

  async start(): Promise<void> {
    this.approvalStore.expireAllPending("Daemon khởi động lại");
    await this.adminServer.start();
    this.homeSync.sync(this.settingsStore.getInternal());
    const telegramStarted = this.telegramBot.start();
    this.gatewayWatcher.start();

    fs.mkdirSync(this.paths.dataDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.paths.pidFilePath, `${process.pid}\n`, { mode: 0o600 });

    this.auditStore.log({
      kind: "daemon.started",
      actor: "system",
      summary: `Daemon khởi chạy tại ${this.adminServer.getPublicUrl()}`,
    });
    console.log(`[codex-assistant] Đang chạy! Web UI: ${this.adminServer.getPublicUrl()}`);

    if (telegramStarted) {
      await this.sendStartupNotification();
    }
  }

  private async sendStartupNotification(): Promise<void> {
    const status = this.telegramBot.getStatus();
    const telegramStatusLabel =
      status.state === "listening" ? "Đang lắng nghe" : status.state;
    const body = [
      `Thời gian: ${formatStartupTime()} (Asia/Ho_Chi_Minh)`,
      `PID: ${process.pid}`,
      `Telegram: ${telegramStatusLabel}`,
    ].join("\n");

    try {
      const sent = await this.telegramBot.sendSystemAlert("CodexAssistant đã khởi động", body);
      if (!sent) {
        console.warn("[codex-assistant] Không thể gửi thông báo khởi động qua Telegram.");
      }
    } catch (error) {
      const botToken = this.settingsStore.getInternal().telegram.botToken;
      const msg = error instanceof Error ? error.message : String(error);
      console.warn(
        `[codex-assistant] Lỗi gửi thông báo khởi động Telegram: ${sanitizeToken(msg, botToken)}`,
      );
    }
  }

  async stop(): Promise<void> {
    this.gatewayWatcher.stop();
    this.telegramBot.stop();
    await this.codexClient.stop();
    await this.adminServer.stop();
    try {
      if (fs.existsSync(this.paths.pidFilePath)) {
        fs.unlinkSync(this.paths.pidFilePath);
      }
    } catch {
      // Bỏ qua.
    }
    this.database.close();
  }
}
