import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { CodexAppServerClient } from "../codex/codex-app-server-client.js";
import type { TurnQueueManager } from "../codex/turn-queue-manager.js";
import type { CodexHomeSynchronizer } from "../config/codex-home-sync.js";
import type { AssistantPaths } from "../config/paths.js";
import type { SettingsStore } from "../config/settings-store.js";
import type { ApprovalStore } from "../db/approval-store.js";
import type { AuditStore } from "../db/audit-store.js";
import type { ThreadStore } from "../db/thread-store.js";
import type { GatewayHealthWatcher } from "../gateway/gateway-health-watcher.js";
import type { MemoryLoader } from "../memory/memory-loader.js";
import type { PathPolicy } from "../security/path-policy.js";
import type { TelegramApiClient } from "../telegram/telegram-api-client.js";
import type { TelegramBotService } from "../telegram/telegram-bot-service.js";

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

export interface AdminServerDeps {
  paths: AssistantPaths;
  uiDistDir: string;
  settingsStore: SettingsStore;
  threadStore: ThreadStore;
  approvalStore: ApprovalStore;
  auditStore: AuditStore;
  memoryLoader: MemoryLoader;
  pathPolicy: PathPolicy;
  getHomeSync: () => CodexHomeSynchronizer;
  getCodexClient: () => CodexAppServerClient;
  getTurnQueue: () => TurnQueueManager;
  getTelegramApi: () => TelegramApiClient;
  getTelegramBot: () => TelegramBotService;
  getGatewayWatcher: () => GatewayHealthWatcher;
}

export class AdminServer {
  private server: http.Server | null = null;
  private boundPort = 0;
  private readonly internalSecret = crypto.randomBytes(24).toString("hex");

  constructor(private readonly deps: AdminServerDeps) {}

  getInternalSecret(): string {
    return this.internalSecret;
  }

  getInternalMcpUrl(): string {
    const port = this.boundPort || this.deps.settingsStore.getInternal().webUi.port;
    return `http://127.0.0.1:${port}/internal/mcp`;
  }

  getPublicUrl(): string {
    const cfg = this.deps.settingsStore.getInternal().webUi;
    return `http://${cfg.host}:${this.boundPort || cfg.port}`;
  }

  async start(): Promise<void> {
    if (this.server) return;
    const { host, port } = this.deps.settingsStore.getInternal().webUi;

    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(port, host, () => {
        const addr = this.server!.address();
        if (addr && typeof addr === "object") {
          this.boundPort = addr.port;
        }
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  private sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(payload));
  }

  private async readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const text = Buffer.concat(chunks).toString("utf8").trim();
    if (!text) return {};
    return JSON.parse(text) as Record<string, unknown>;
  }

  private isInternalAuthorized(req: http.IncomingMessage): boolean {
    const actual = Buffer.from(String(req.headers.authorization || ""));
    const expected = Buffer.from(`Bearer ${this.internalSecret}`);
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const method = (req.method || "GET").toUpperCase();

      if (method === "POST" && url.pathname === "/internal/mcp/send-attachment") {
        await this.handleInternalSendAttachment(req, res);
        return;
      }

      if (method === "POST" && url.pathname === "/internal/mcp/propose-server") {
        await this.handleInternalProposeMcpServer(req, res);
        return;
      }

      if (url.pathname.startsWith("/api/")) {
        await this.handleApi(method, url, req, res);
        return;
      }

      this.serveStaticUi(url.pathname, res);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (!res.headersSent) {
        this.sendJson(res, 500, { ok: false, error: msg });
      }
    }
  }

  private async handleInternalSendAttachment(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    if (!this.isInternalAuthorized(req)) {
      this.sendJson(res, 401, { ok: false, error: "Unauthorized internal MCP call." });
      return;
    }

    const body = await this.readJsonBody(req);
    const kind = body.kind === "photo" ? "photo" : "document";
    const threadToken = String(body.threadToken || "").trim();
    const rawPath = String(body.path || "").trim();
    const caption = String(body.caption || "").trim();

    if (!threadToken) {
      this.sendJson(res, 400, { ok: false, error: "Thiếu threadToken định tuyến Telegram." });
      return;
    }

    const thread = this.deps.getTurnQueue().hasActiveTurnForToken(threadToken);
    if (!thread) {
      this.sendJson(res, 403, {
        ok: false,
        error: "threadToken không hợp lệ hoặc luồng hiện không có lượt đang chạy.",
      });
      return;
    }

    const check = this.deps.pathPolicy.checkTelegramSend(rawPath);
    if (!check.allowed) {
      this.deps.auditStore.log({
        kind: "security.blocked_send",
        threadKey: thread.threadKey,
        actor: "mcp",
        summary: `Chặn gửi tệp: ${rawPath} (${check.reason})`,
        detail: { rawPath, resolvedPath: check.resolvedPath, reason: check.reason },
      });
      this.sendJson(res, 403, { ok: false, error: check.reason || "Tệp bị chặn bởi PathPolicy." });
      return;
    }

    const botToken = this.deps.settingsStore.getInternal().telegram.botToken;
    if (!botToken) {
      this.sendJson(res, 400, { ok: false, error: "Chưa cấu hình Bot Token Telegram." });
      return;
    }

    const buffer = fs.readFileSync(check.resolvedPath);
    const fileName = path.basename(check.resolvedPath);
    const api = this.deps.getTelegramApi();

    const tgRes =
      kind === "photo"
        ? await api.sendPhotoBuffer({
            botToken,
            chatId: thread.chatId,
            topicId: thread.topicId,
            fileName,
            buffer,
            caption,
          })
        : await api.sendDocumentBuffer({
            botToken,
            chatId: thread.chatId,
            topicId: thread.topicId,
            fileName,
            buffer,
            caption,
          });

    if (!tgRes.ok) {
      this.sendJson(res, 502, { ok: false, error: tgRes.error || "Telegram API gửi tệp thất bại." });
      return;
    }

    this.deps.getTelegramBot().markThreadActivity?.(thread.chatId, thread.topicId);

    this.deps.auditStore.log({
      kind: "telegram.file_sent",
      threadKey: thread.threadKey,
      actor: "mcp",
      summary: `Đã gửi ${kind} "${fileName}" lên Telegram`,
      detail: { resolvedPath: check.resolvedPath, tier: check.tier, bytes: buffer.length },
    });

    this.sendJson(res, 200, {
      ok: true,
      message: `Đã gửi "${fileName}" lên Telegram thành công.`,
    });
  }

  private async handleInternalProposeMcpServer(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    if (!this.isInternalAuthorized(req)) {
      this.sendJson(res, 401, { ok: false, error: "Unauthorized internal MCP call." });
      return;
    }

    const body = await this.readJsonBody(req);
    const threadToken = String(body.threadToken || "").trim();
    if (!threadToken) {
      this.sendJson(res, 400, { ok: false, error: "Thiếu threadToken định tuyến Telegram." });
      return;
    }

    const thread = this.deps.getTurnQueue().hasActiveTurnForToken(threadToken);
    if (!thread) {
      this.sendJson(res, 403, {
        ok: false,
        error: "threadToken không hợp lệ hoặc luồng hiện không có lượt đang chạy.",
      });
      return;
    }

    const id = String(body.id || "").trim();
    if (!/^[A-Za-z0-9_-]{2,48}$/.test(id) || id.toLowerCase() === "assistant_telegram") {
      this.sendJson(res, 400, {
        ok: false,
        error: "Mã MCP server không hợp lệ (chỉ dùng 2-48 ký tự [A-Za-z0-9_-] và khác assistant_telegram).",
      });
      return;
    }

    const name = String(body.name || "").trim().slice(0, 80);
    const command = String(body.command || "").trim();
    if (!name || !command || /[\r\n\0]/.test(command)) {
      this.sendJson(res, 400, {
        ok: false,
        error: "Tên hiển thị và command của MCP server phải hợp lệ.",
      });
      return;
    }

    if (body.args !== undefined && !Array.isArray(body.args)) {
      this.sendJson(res, 400, { ok: false, error: "args phải là mảng chuỗi." });
      return;
    }
    const rawArgs = Array.isArray(body.args) ? body.args : [];
    if (rawArgs.length > 20) {
      this.sendJson(res, 400, { ok: false, error: "Số lượng args vượt quá giới hạn 20." });
      return;
    }
    const args: string[] = [];
    for (const item of rawArgs) {
      const argStr = String(item ?? "");
      if (argStr.includes("\0")) {
        this.sendJson(res, 400, { ok: false, error: "args chứa ký tự không hợp lệ." });
        return;
      }
      args.push(argStr);
    }

    let env: Record<string, string> | undefined;
    if (body.env !== undefined) {
      if (!body.env || typeof body.env !== "object" || Array.isArray(body.env)) {
        this.sendJson(res, 400, { ok: false, error: "env phải là object key-value chuỗi." });
        return;
      }
      const entries = Object.entries(body.env as Record<string, unknown>);
      if (entries.length > 20) {
        this.sendJson(res, 400, { ok: false, error: "Số biến môi trường vượt quá giới hạn 20." });
        return;
      }
      env = {};
      for (const [k, v] of entries) {
        const cleanKey = k.trim();
        const valStr = String(v ?? "");
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(cleanKey) || valStr.includes("\0")) {
          this.sendJson(res, 400, {
            ok: false,
            error: `Biến môi trường "${cleanKey}" không hợp lệ.`,
          });
          return;
        }
        env[cleanKey] = valStr;
      }
    }

    const proposalRes = await this.deps.getTelegramBot().submitMcpServerProposal({
      chatId: thread.chatId,
      topicId: thread.topicId,
      threadKey: thread.threadKey,
      server: { id, name, command, args, ...(env ? { env } : {}) },
    });

    if (!proposalRes.ok) {
      this.sendJson(res, 400, { ok: false, error: proposalRes.error });
      return;
    }

    this.deps.auditStore.log({
      kind: "mcp.proposal_sent",
      threadKey: thread.threadKey,
      actor: "mcp",
      summary: `Gửi đề xuất thêm MCP "${id}" (${command}) lên Telegram`,
      detail: {
        id,
        name,
        command,
        args,
        envKeys: env ? Object.keys(env) : [],
      },
    });

    this.sendJson(res, 200, { ok: true, message: proposalRes.message });
  }

  private async handleApi(
    method: string,
    url: URL,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    if (method === "GET" && url.pathname === "/api/status") {
      const settings = this.deps.settingsStore.getInternal();
      const homeSync = this.deps.getHomeSync();
      const models = await homeSync.fetchGatewayModels(
        settings.gateway.baseUrl,
        settings.gateway.allowM365Copilot,
      );
      this.sendJson(res, 200, {
        ok: true,
        daemon: {
          pid: process.pid,
          uptimeSec: Math.round(process.uptime()),
          workspaceDir: this.deps.paths.workspaceDir,
          assistantSkillsDir: this.deps.paths.assistantSkillsDir,
          codexHomeDir: this.deps.paths.codexHomeDir,
          adminUrl: this.getPublicUrl(),
        },
        telegram: this.deps.getTelegramBot().getStatus(),
        codex: this.deps.getCodexClient().getStatus(),
        activeTurns: this.deps.getTurnQueue().getActiveTurnsSnapshot(),
        pendingApprovals: this.deps.approvalStore.listPending().length,
        gateway: this.deps.getGatewayWatcher().getSnapshot(),
        models,
        effectiveModel: homeSync.resolveEffectiveModel(settings),
        hardDenylist: this.deps.pathPolicy.getHardDenylistSummary(),
      });
      return;
    }

    if (method === "GET" && url.pathname === "/api/skills") {
      const settings = this.deps.settingsStore.getInternal();
      const homeSync = this.deps.getHomeSync();
      this.sendJson(res, 200, {
        ok: true,
        workspaceSkillsDir: this.deps.paths.assistantSkillsDir,
        hostCodexSkillsDir: this.deps.paths.hostCodexSkillsDir,
        skills: homeSync.listManagedSkills(settings),
        hostSkills: homeSync.listHostCodexSkills(),
      });
      return;
    }

    if (method === "GET" && url.pathname === "/api/settings") {
      this.sendJson(res, 200, { ok: true, settings: this.deps.settingsStore.getPublic() });
      return;
    }

    if (method === "PUT" && url.pathname === "/api/settings") {
      const patch = await this.readJsonBody(req);
      const updated = this.deps.settingsStore.update(patch as Parameters<SettingsStore["update"]>[0]);
      this.deps.getHomeSync().sync(updated);
      await this.deps.getCodexClient().reloadMcpServers().catch(() => {});
      this.deps.getTelegramBot().reconfigure();
      this.deps.auditStore.log({
        kind: "settings.updated",
        actor: "web-ui",
        summary: "Cập nhật cấu hình từ Web UI cục bộ",
      });
      this.sendJson(res, 200, { ok: true, settings: this.deps.settingsStore.getPublic() });
      return;
    }

    if (method === "POST" && url.pathname === "/api/telegram/pair") {
      const body = await this.readJsonBody(req);
      const token =
        String(body.botToken || "").trim() || this.deps.settingsStore.getInternal().telegram.botToken;
      if (!token) {
        this.sendJson(res, 400, { ok: false, error: "Vui lòng nhập Telegram Bot Token trước." });
        return;
      }
      const pair = await this.deps.getTelegramBot().waitForPairing(token, 60);
      this.deps.settingsStore.update({
        telegram: {
          botToken: token,
          botUsername: pair.botUsername,
          allowedChatId: pair.chatId,
          allowedUserId: pair.userId,
        },
      });
      this.deps.getTelegramBot().reconfigure();
      this.sendJson(res, 200, {
        ok: true,
        pair,
        settings: this.deps.settingsStore.getPublic(),
      });
      return;
    }

    if (method === "POST" && url.pathname === "/api/gateway/refresh") {
      const snapshot = await this.deps.getGatewayWatcher().pollOnce();
      this.sendJson(res, 200, { ok: true, gateway: snapshot });
      return;
    }

    if (method === "GET" && url.pathname === "/api/memory") {
      this.sendJson(res, 200, { ok: true, memory: this.deps.memoryLoader.readMemories() });
      return;
    }

    if (method === "PUT" && url.pathname.startsWith("/api/memory/")) {
      const target = url.pathname.slice("/api/memory/".length);
      if (target !== "profile" && target !== "preferences" && target !== "notes") {
        this.sendJson(res, 400, { ok: false, error: "Tên tệp bộ nhớ không hợp lệ." });
        return;
      }
      const body = await this.readJsonBody(req);
      this.deps.memoryLoader.writeMemoryFile(target, String(body.content || ""));
      this.deps.auditStore.log({
        kind: "memory.updated",
        actor: "web-ui",
        summary: `Cập nhật bộ nhớ ${target}.md`,
      });
      this.sendJson(res, 200, { ok: true, memory: this.deps.memoryLoader.readMemories() });
      return;
    }

    if (method === "GET" && url.pathname === "/api/threads") {
      this.sendJson(res, 200, { ok: true, threads: this.deps.threadStore.listAll() });
      return;
    }

    if (method === "GET" && url.pathname === "/api/audit") {
      const limit = Number(url.searchParams.get("limit") || 120);
      this.sendJson(res, 200, { ok: true, logs: this.deps.auditStore.listRecent(limit) });
      return;
    }

    this.sendJson(res, 404, { ok: false, error: "API endpoint không tồn tại." });
  }

  private serveStaticUi(pathname: string, res: http.ServerResponse): void {
    const cleanRel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const candidate = path.resolve(this.deps.uiDistDir, cleanRel);
    const rootResolved = path.resolve(this.deps.uiDistDir);

    const filePath =
      candidate.startsWith(rootResolved) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()
        ? candidate
        : path.join(rootResolved, "index.html");

    if (!fs.existsSync(filePath)) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        "<html><body style='font-family:sans-serif;padding:24px'><h2>Codex Personal Assistant</h2><p>Chưa build Web UI. Chạy <code>npm run build:ui</code>.</p></body></html>",
      );
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { "Content-Type": MIME_BY_EXT[ext] || "application/octet-stream" });
    fs.createReadStream(filePath).pipe(res);
  }
}
