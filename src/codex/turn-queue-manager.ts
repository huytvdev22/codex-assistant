import { inferProviderFromSlug, type CodexHomeSynchronizer } from "../config/codex-home-sync.js";
import type { AssistantPaths } from "../config/paths.js";
import type { SettingsStore } from "../config/settings-store.js";
import type { AuditStore } from "../db/audit-store.js";
import type { ThreadRecord, ThreadStore } from "../db/thread-store.js";
import type { MemoryLoader } from "../memory/memory-loader.js";
import type { PathPolicy } from "../security/path-policy.js";
import type {
  CodexAppServerClient,
  IncomingServerNotification,
  IncomingServerRequest,
} from "./codex-app-server-client.js";
import type { v2 } from "./protocol/index.js";

export interface TurnProgressEvent {
  type: "started" | "status" | "delta" | "completed" | "failed" | "interrupted";
  text?: string;
  statusLine?: string;
  isExecutingTool?: boolean;
  error?: string;
  turnId?: string;
  codexThreadId?: string;
}

export interface TurnExecutionResult {
  status: "completed" | "interrupted" | "failed";
  finalText: string;
  error?: string;
  codexThreadId: string;
  turnId: string;
  model: string;
}

export interface TurnSkillInput {
  name: string;
  path: string;
}

export interface EnqueueTurnInput {
  chatId: string;
  topicId: number | null;
  topicTitle?: string;
  promptText: string;
  localImages?: string[];
  skills?: TurnSkillInput[];
  onProgress?: (event: TurnProgressEvent) => void | Promise<void>;
}

interface ActiveTurnState {
  threadKey: string;
  codexThreadId: string;
  turnId: string;
  model: string;
  provider: string;
  textBuffer: string;
  statusLine: string;
  onProgress?: (event: TurnProgressEvent) => void | Promise<void>;
  resolve: (result: TurnExecutionResult) => void;
}

export const TIERED_APPROVAL_POLICY: v2.AskForApproval = {
  granular: {
    sandbox_approval: true,
    rules: true,
    skill_approval: true,
    request_permissions: true,
    mcp_elicitations: true,
  },
};

export function buildAssistantSandboxPolicy(workspaceDir: string): v2.SandboxPolicy {
  return {
    type: "workspaceWrite",
    writableRoots: [workspaceDir],
    networkAccess: false,
    excludeTmpdirEnvVar: false,
    excludeSlashTmp: false,
  };
}

export class TurnQueueManager {
  private readonly threadChains = new Map<string, Promise<void>>();
  private readonly providerChains = new Map<string, Promise<void>>();
  private readonly activeByCodexKey = new Map<string, ActiveTurnState>();
  private readonly activeByThreadKey = new Map<string, ActiveTurnState>();
  private readonly codexThreadToKey = new Map<string, string>();
  private serverRequestHandler:
    | ((req: IncomingServerRequest, thread: ThreadRecord | null) => void | Promise<void>)
    | null = null;

  constructor(
    private readonly client: CodexAppServerClient,
    private readonly paths: AssistantPaths,
    private readonly settingsStore: SettingsStore,
    private readonly homeSync: CodexHomeSynchronizer,
    private readonly threadStore: ThreadStore,
    private readonly memoryLoader: MemoryLoader,
    private readonly pathPolicy: PathPolicy,
    private readonly auditStore: AuditStore,
  ) {
    this.client.on("notification", (notif: IncomingServerNotification) => {
      this.handleCodexNotification(notif);
    });
    this.client.on("serverRequest", (req: IncomingServerRequest) => {
      this.handleCodexServerRequest(req);
    });
    this.client.on("exit", () => {
      this.codexThreadToKey.clear();
      for (const active of Array.from(this.activeByThreadKey.values())) {
        this.finishActiveTurn(active, {
          status: "failed",
          finalText: active.textBuffer,
          error: "Tiến trình codex app-server đã dừng đột ngột.",
          codexThreadId: active.codexThreadId,
          turnId: active.turnId,
          model: active.model,
        });
      }
    });
  }

  setServerRequestHandler(
    handler: (req: IncomingServerRequest, thread: ThreadRecord | null) => void | Promise<void>,
  ): void {
    this.serverRequestHandler = handler;
  }

  getActiveTurnsSnapshot(): Array<{
    threadKey: string;
    codexThreadId: string;
    turnId: string;
    model: string;
    provider: string;
    statusLine: string;
  }> {
    return Array.from(this.activeByThreadKey.values()).map((t) => ({
      threadKey: t.threadKey,
      codexThreadId: t.codexThreadId,
      turnId: t.turnId,
      model: t.model,
      provider: t.provider,
      statusLine: t.statusLine,
    }));
  }

  hasActiveTurnForToken(threadToken: string): ThreadRecord | null {
    const thread = this.threadStore.getByToken(threadToken);
    if (!thread) return null;
    if (this.activeByThreadKey.has(thread.threadKey)) {
      return thread;
    }
    return null;
  }

  async interruptByThreadKey(threadKey: string): Promise<boolean> {
    const active = this.activeByThreadKey.get(threadKey);
    if (!active) return false;
    await this.client.interruptTurn(active.codexThreadId, active.turnId);
    return true;
  }

  async listWorkspaceSkills(forceReload = false): Promise<v2.SkillMetadata[]> {
    const res = await this.client.listSkills({
      cwds: [this.paths.workspaceDir],
      forceReload,
    });
    const dedup = new Map<string, v2.SkillMetadata>();
    for (const entry of res?.data ?? []) {
      for (const skill of entry.skills ?? []) {
        const key = `${skill.name}::${skill.path}`;
        if (!dedup.has(key)) {
          dedup.set(key, skill);
        }
      }
    }
    return Array.from(dedup.values());
  }

  async listMcpServerStatus(codexThreadId?: string | null): Promise<v2.McpServerStatus[]> {
    // Chỉ truyền threadId nếu phiên đó đã được nạp trong codex app-server hiện tại;
    // nếu không, app-server sẽ báo lỗi "thread not found".
    if (codexThreadId && this.codexThreadToKey.has(codexThreadId)) {
      try {
        return await this.fetchMcpServerStatusPages(codexThreadId);
      } catch {
        // Fallback về truy vấn global nếu thread không còn trong bộ nhớ của app-server.
      }
    }
    return this.fetchMcpServerStatusPages();
  }

  private async fetchMcpServerStatusPages(threadId?: string): Promise<v2.McpServerStatus[]> {
    const items: v2.McpServerStatus[] = [];
    let cursor: string | null | undefined = undefined;
    for (let page = 0; page < 10; page++) {
      const res = await this.client.listMcpServerStatus({
        detail: "toolsAndAuthOnly",
        ...(threadId ? { threadId } : {}),
        ...(cursor ? { cursor } : {}),
      });
      items.push(...(res?.data ?? []));
      if (!res?.nextCursor) break;
      cursor = res.nextCursor;
    }
    return items;
  }

  async enqueueTurn(input: EnqueueTurnInput): Promise<TurnExecutionResult> {
    const thread = this.threadStore.getOrCreate(
      input.chatId,
      input.topicId,
      input.topicTitle ?? "",
    );

    const prevThreadChain = this.threadChains.get(thread.threadKey) ?? Promise.resolve();
    let releaseThread!: () => void;
    const threadGate = new Promise<void>((r) => {
      releaseThread = r;
    });
    this.threadChains.set(thread.threadKey, threadGate);

    await prevThreadChain;

    try {
      const settings = this.settingsStore.getInternal();
      const targetModel =
        thread.modelOverride || this.homeSync.resolveEffectiveModel(settings);
      const provider = inferProviderFromSlug(targetModel);

      if (provider === "m365-copilot" && !settings.gateway.allowM365Copilot) {
        return {
          status: "failed",
          finalText: "",
          error:
            "Model M365 Copilot đang bị khóa trên Telegram theo cài đặt bảo mật. Hãy chọn model khác (/model) hoặc bật cho phép trên Web UI.",
          codexThreadId: thread.codexThreadId ?? "",
          turnId: "",
          model: targetModel,
        };
      }

      // Khóa tuần tự tối đa 1 lượt/provider tại một thời điểm để tránh ProviderBusyError.
      const prevProviderChain = this.providerChains.get(provider) ?? Promise.resolve();
      let releaseProvider!: () => void;
      const providerGate = new Promise<void>((r) => {
        releaseProvider = r;
      });
      this.providerChains.set(provider, providerGate);

      await prevProviderChain;
      try {
        return await this.runSingleTurn(thread, targetModel, provider, input);
      } finally {
        if (this.providerChains.get(provider) === providerGate) {
          this.providerChains.delete(provider);
        }
        releaseProvider();
      }
    } finally {
      if (this.threadChains.get(thread.threadKey) === threadGate) {
        this.threadChains.delete(thread.threadKey);
      }
      releaseThread();
    }
  }

  private async runSingleTurn(
    thread: ThreadRecord,
    model: string,
    provider: string,
    input: EnqueueTurnInput,
  ): Promise<TurnExecutionResult> {
    const settings = this.settingsStore.getInternal();
    this.homeSync.sync(settings);

    const developerInstructions = this.memoryLoader.buildDeveloperInstructions({
      threadToken: thread.threadToken,
      allowedRoots: settings.security.allowedRoots,
      hardDenylistSummary: this.pathPolicy.getHardDenylistSummary(),
    });

    const effectiveEffort = thread.reasoningEffort ?? settings.gateway.reasoningEffort;

    let codexThreadId = thread.codexThreadId;
    if (codexThreadId) {
      try {
        let resumed = await this.client.resumeThread({
          threadId: codexThreadId,
          model,
          reasoningEffort: effectiveEffort,
          cwd: this.paths.workspaceDir,
          approvalPolicy: TIERED_APPROVAL_POLICY,
          sandbox: "workspace-write",
          developerInstructions,
        });
        // codex app-server giữ nguyên config cũ nếu thread đã nạp trong bộ nhớ;
        // cần unsubscribe để ép nạp lại model_reasoning_effort / model mới.
        const effortMismatch =
          resumed.reasoningEffort !== undefined && resumed.reasoningEffort !== effectiveEffort;
        const modelMismatch = Boolean(resumed.model) && resumed.model !== model;
        if (effortMismatch || modelMismatch) {
          await this.client.unsubscribeThread(codexThreadId);
          resumed = await this.client.resumeThread({
            threadId: codexThreadId,
            model,
            reasoningEffort: effectiveEffort,
            cwd: this.paths.workspaceDir,
            approvalPolicy: TIERED_APPROVAL_POLICY,
            sandbox: "workspace-write",
            developerInstructions,
          });
        }
        codexThreadId = resumed.threadId;
      } catch {
        codexThreadId = null;
      }
    }

    if (!codexThreadId) {
      const started = await this.client.startThread({
        model,
        reasoningEffort: effectiveEffort,
        cwd: this.paths.workspaceDir,
        approvalPolicy: TIERED_APPROVAL_POLICY,
        sandbox: "workspace-write",
        developerInstructions,
      });
      codexThreadId = started.threadId;
      this.threadStore.setCodexThreadId(thread.threadKey, codexThreadId);
    }

    this.codexThreadToKey.set(codexThreadId, thread.threadKey);

    const userInputs: v2.UserInput[] = [];
    if (input.promptText.trim()) {
      userInputs.push({
        type: "text",
        text: input.promptText.trim(),
        text_elements: [],
      });
    }
    for (const imgPath of input.localImages ?? []) {
      userInputs.push({
        type: "localImage",
        path: imgPath,
      });
    }
    for (const skill of input.skills ?? []) {
      userInputs.push({
        type: "skill",
        name: skill.name,
        path: skill.path,
      });
    }

    this.auditStore.log({
      kind: "turn.started",
      threadKey: thread.threadKey,
      actor: "telegram-user",
      summary: input.promptText.slice(0, 160),
      detail: {
        model,
        effort: effectiveEffort,
        provider,
        images: input.localImages ?? [],
        skills: (input.skills ?? []).map((s) => s.name),
      },
    });

    const { turnId } = await this.client.startTurn({
      threadId: codexThreadId,
      input: userInputs,
      cwd: this.paths.workspaceDir,
      model,
      effort: effectiveEffort,
      approvalPolicy: TIERED_APPROVAL_POLICY,
      sandboxPolicy: buildAssistantSandboxPolicy(this.paths.workspaceDir),
    });

    return await new Promise<TurnExecutionResult>((resolve) => {
      const state: ActiveTurnState = {
        threadKey: thread.threadKey,
        codexThreadId: codexThreadId!,
        turnId,
        model,
        provider,
        textBuffer: "",
        statusLine: "Đang suy nghĩ...",
        onProgress: input.onProgress,
        resolve,
      };
      this.activeByCodexKey.set(`${codexThreadId}:${turnId}`, state);
      this.activeByThreadKey.set(thread.threadKey, state);

      Promise.resolve(
        state.onProgress?.({
          type: "started",
          turnId,
          codexThreadId: codexThreadId!,
          statusLine: state.statusLine,
        }),
      ).catch(() => {});
    });
  }

  private handleCodexNotification(notif: IncomingServerNotification): void {
    const params = notif.params;
    const threadId = typeof params.threadId === "string" ? params.threadId : "";
    const turnId =
      typeof params.turnId === "string"
        ? params.turnId
        : typeof (params.turn as { id?: unknown } | undefined)?.id === "string"
          ? String((params.turn as { id: string }).id)
          : "";

    if (!threadId || !turnId) return;
    const active = this.activeByCodexKey.get(`${threadId}:${turnId}`);
    if (!active) return;

    if (notif.method === "item/agentMessage/delta") {
      const delta = typeof params.delta === "string" ? params.delta : "";
      if (delta) {
        active.textBuffer += delta;
        active.statusLine = "Đang trả lời...";
        Promise.resolve(
          active.onProgress?.({
            type: "delta",
            text: active.textBuffer,
            statusLine: active.statusLine,
            isExecutingTool: false,
            turnId,
            codexThreadId: threadId,
          }),
        ).catch(() => {});
      }
      return;
    }

    if (notif.method === "item/started") {
      const item = params.item as { type?: string; command?: string; tool?: string; server?: string } | undefined;
      let isExecutingTool = false;
      if (item?.type === "agentMessage") {
        // Bắt đầu agentMessage mới (ví dụ sau bước gọi tool): xóa buffer cũ tránh ghép dính commentary + final answer.
        active.textBuffer = "";
        active.statusLine = "Đang trả lời...";
      } else if (item?.type === "commandExecution") {
        isExecutingTool = true;
        active.statusLine = `Chạy lệnh: ${String(item.command || "").slice(0, 60)}`;
      } else if (item?.type === "fileChange") {
        isExecutingTool = true;
        active.statusLine = "Đang chỉnh sửa tệp...";
      } else if (item?.type === "mcpToolCall") {
        isExecutingTool = true;
        active.statusLine = `Gọi MCP: ${item.server || ""}/${item.tool || ""}`;
      }
      Promise.resolve(
        active.onProgress?.({
          type: "status",
          statusLine: active.statusLine,
          isExecutingTool,
          text: active.textBuffer,
          turnId,
          codexThreadId: threadId,
        }),
      ).catch(() => {});
      return;
    }

    if (notif.method === "item/completed") {
      const item = params.item as { type?: string; text?: string } | undefined;
      if (item?.type === "agentMessage" && typeof item.text === "string" && item.text.trim()) {
        active.textBuffer = item.text;
      }
      return;
    }

    if (notif.method === "turn/completed") {
      const turn = params.turn as {
        status?: string;
        error?: { message?: string } | null;
      };
      const turnStatus = String(turn?.status || "completed");
      if (turnStatus === "interrupted") {
        this.finishActiveTurn(active, {
          status: "interrupted",
          finalText: active.textBuffer,
          codexThreadId: threadId,
          turnId,
          model: active.model,
        });
      } else if (turnStatus === "failed") {
        this.finishActiveTurn(active, {
          status: "failed",
          finalText: active.textBuffer,
          error: turn?.error?.message || "Lượt chạy Codex gặp lỗi.",
          codexThreadId: threadId,
          turnId,
          model: active.model,
        });
      } else {
        this.finishActiveTurn(active, {
          status: "completed",
          finalText: active.textBuffer,
          codexThreadId: threadId,
          turnId,
          model: active.model,
        });
      }
    }
  }

  private handleCodexServerRequest(req: IncomingServerRequest): void {
    const threadId = typeof req.params.threadId === "string" ? req.params.threadId : "";
    const threadKey = threadId ? this.codexThreadToKey.get(threadId) : undefined;
    const thread = threadKey ? this.threadStore.getByKey(threadKey) : null;

    if (!this.serverRequestHandler) {
      this.client.respondErrorToServerRequest(req.id, "Chưa gắn bộ xử lý duyệt yêu cầu.");
      return;
    }

    Promise.resolve(this.serverRequestHandler(req, thread)).catch((err) => {
      this.client.respondErrorToServerRequest(
        req.id,
        err instanceof Error ? err.message : String(err),
      );
    });
  }

  private finishActiveTurn(active: ActiveTurnState, result: TurnExecutionResult): void {
    this.activeByCodexKey.delete(`${active.codexThreadId}:${active.turnId}`);
    if (this.activeByThreadKey.get(active.threadKey) === active) {
      this.activeByThreadKey.delete(active.threadKey);
    }

    this.auditStore.log({
      kind: `turn.${result.status}`,
      threadKey: active.threadKey,
      actor: "assistant",
      summary:
        result.status === "completed"
          ? result.finalText.slice(0, 160)
          : result.error || result.status,
      detail: { model: result.model, turnId: result.turnId },
    });

    active.resolve(result);
  }
}
