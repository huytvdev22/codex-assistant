import type {
  CodexAppServerClient,
  IncomingServerRequest,
} from "../codex/codex-app-server-client.js";
import type { ServerRequestContext } from "../codex/turn-queue-manager.js";
import type { AssistantSettings, SettingsStore } from "../config/settings-store.js";
import {
  buildApprovalUserScopeKey,
  DEFAULT_APPROVAL_MODE,
  type ApprovalMode,
  type ApprovalModeStore,
} from "../db/approval-mode-store.js";
import type { AuditStore } from "../db/audit-store.js";
import type { ThreadRecord } from "../db/thread-store.js";
import type { ApprovalPresenter } from "../telegram/approval-presenter.js";
import {
  evaluateApprovalPolicy,
  type ApprovalPolicyInput,
  type ApprovalPolicyResult,
} from "./approval-policy.js";
import type { PathCheckResult, PathPolicy } from "./path-policy.js";

export interface RuntimeApprovalScopeResolution {
  mode: ApprovalMode;
  userId: string | null;
  authorizedScope: boolean;
  reason: string;
}

export interface RuntimeApprovalHandlerDeps {
  settingsStore: Pick<SettingsStore, "getInternal">;
  approvalModeStore: Pick<ApprovalModeStore, "getMode">;
  pathPolicy: Pick<PathPolicy, "checkPath">;
  codexClient: Pick<
    CodexAppServerClient,
    "respondToServerRequest" | "respondErrorToServerRequest"
  >;
  approvalPresenter: Pick<ApprovalPresenter, "handleServerRequest">;
  auditStore: Pick<AuditStore, "log">;
}

function extractNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function extractCommandString(value: unknown): string | undefined {
  if (typeof value === "string") {
    return extractNonEmptyString(value);
  }
  if (Array.isArray(value)) {
    const parts = value
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .map((item) => item.trim());
    return parts.length > 0 ? parts.join(" ") : undefined;
  }
  return undefined;
}

function collectPermissionPaths(params: Record<string, unknown>): string[] {
  const paths: string[] = [];
  const cwd = extractNonEmptyString(params.cwd);
  if (cwd) paths.push(cwd);

  const permissions = params.permissions;
  if (!permissions || typeof permissions !== "object" || Array.isArray(permissions)) {
    return paths;
  }
  const fsPerms = (permissions as Record<string, unknown>).fileSystem;
  if (!fsPerms || typeof fsPerms !== "object" || Array.isArray(fsPerms)) {
    return paths;
  }

  const fsRecord = fsPerms as Record<string, unknown>;
  for (const key of ["read", "write"] as const) {
    const list = fsRecord[key];
    if (Array.isArray(list)) {
      for (const item of list) {
        const s = extractNonEmptyString(item);
        if (s) paths.push(s);
      }
    }
  }

  if (Array.isArray(fsRecord.entries)) {
    for (const entry of fsRecord.entries) {
      if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        const p = extractNonEmptyString((entry as Record<string, unknown>).path);
        if (p) paths.push(p);
      }
    }
  }

  return paths;
}

function collectApplyPatchTargets(params: Record<string, unknown>): {
  targetPaths: string[];
  hasDelete: boolean;
} {
  const targetPaths: string[] = [];
  let hasDelete = false;
  const fileChanges = params.fileChanges;

  if (fileChanges && typeof fileChanges === "object" && !Array.isArray(fileChanges)) {
    for (const [filePath, change] of Object.entries(fileChanges as Record<string, unknown>)) {
      const normalizedPath = extractNonEmptyString(filePath);
      if (normalizedPath) {
        targetPaths.push(normalizedPath);
      }
      if (change && typeof change === "object" && !Array.isArray(change)) {
        const changeObj = change as Record<string, unknown>;
        if (changeObj.type === "delete") {
          hasDelete = true;
        }
        if (changeObj.type === "update") {
          const movePath = extractNonEmptyString(changeObj.move_path);
          if (movePath) {
            targetPaths.push(movePath);
          }
        }
      }
    }
  }

  return { targetPaths, hasDelete };
}

/**
 * Xác định chế độ duyệt hiệu lực tại thời điểm nhận serverRequest.
 * Chỉ dùng scope người dùng Telegram khi có tương quan chính xác threadId + turnId
 * và userId/chatId vẫn khớp cấu hình ủy quyền hiện tại; luôn fallback về "ask" nếu thiếu.
 */
export function resolveRuntimeApprovalScope(params: {
  settings: AssistantSettings;
  approvalModeStore: Pick<ApprovalModeStore, "getMode">;
  thread: ThreadRecord | null;
  context?: ServerRequestContext;
}): RuntimeApprovalScopeResolution {
  const { settings, approvalModeStore, thread, context } = params;

  if (!context?.exactTurnMatched || !context.userId) {
    return {
      mode: DEFAULT_APPROVAL_MODE,
      userId: null,
      authorizedScope: false,
      reason: "Thiếu tương quan chính xác threadId + turnId hoặc danh tính người dùng Telegram.",
    };
  }

  const normalizedUserId = context.userId.trim();
  const expectedUserId = String(settings.telegram.allowedUserId || "").trim();
  const expectedChats = String(settings.telegram.allowedChatId || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const threadChatId = thread?.chatId?.trim() || "";

  if (
    !normalizedUserId ||
    !expectedUserId ||
    normalizedUserId !== expectedUserId ||
    !threadChatId ||
    !expectedChats.includes(threadChatId)
  ) {
    return {
      mode: DEFAULT_APPROVAL_MODE,
      userId: normalizedUserId || null,
      authorizedScope: false,
      reason: "Danh tính Telegram hoặc chat không khớp cấu hình ủy quyền hiện tại.",
    };
  }

  const mode = approvalModeStore.getMode(buildApprovalUserScopeKey(normalizedUserId));
  return {
    mode,
    userId: normalizedUserId,
    authorizedScope: true,
    reason: "Đã xác thực phạm vi người dùng Telegram theo lượt chạy chính xác.",
  };
}

/**
 * Ánh xạ RPC ServerRequest sang đầu vào chính sách duyệt (fail-closed).
 * Không bao giờ tổng hợp trustedAction từ commandActions, chuỗi lệnh, grantRoot hay parsedCmd.
 */
export function buildServerRequestPolicyInput(
  req: IncomingServerRequest,
  mode: ApprovalMode,
  pathPolicy: Pick<PathPolicy, "checkPath">,
): ApprovalPolicyInput {
  const params = req.params ?? {};

  if (req.method === "item/commandExecution/requestApproval") {
    const command = extractNonEmptyString(params.command);
    const cwd = extractNonEmptyString(params.cwd);
    const pathChecks: PathCheckResult[] | undefined = cwd ? [pathPolicy.checkPath(cwd)] : undefined;
    const hasNetworkContext =
      Boolean(params.networkApprovalContext) ||
      (Array.isArray(params.proposedNetworkPolicyAmendments) &&
        params.proposedNetworkPolicyAmendments.length > 0);

    return {
      mode,
      actionType: req.method,
      ...(command ? { command } : {}),
      ...(pathChecks ? { pathChecks } : {}),
      networkAccess: hasNetworkContext,
      sandboxEscalation: true,
    };
  }

  if (req.method === "execCommandApproval") {
    const command = extractCommandString(params.command);
    const cwd = extractNonEmptyString(params.cwd);
    const pathChecks: PathCheckResult[] | undefined = cwd ? [pathPolicy.checkPath(cwd)] : undefined;

    return {
      mode,
      actionType: "command_execution",
      ...(command ? { command } : {}),
      ...(pathChecks ? { pathChecks } : {}),
      sandboxEscalation: true,
    };
  }

  if (req.method === "item/fileChange/requestApproval") {
    // FileChangeRequestApprovalParams chỉ có grantRoot, không có danh sách tệp đích đầy đủ.
    // Chỉ dùng grantRoot để chặn sớm đường dẫn thuộc Hard Denylist; không bao giờ coi grantRoot là chứng cứ đủ để tự động duyệt.
    const grantRoot = extractNonEmptyString(params.grantRoot);
    if (grantRoot) {
      const grantCheck = pathPolicy.checkPath(grantRoot);
      if (grantCheck.tier === "denied" || !grantCheck.allowed) {
        return {
          mode,
          actionType: req.method,
          pathChecks: [grantCheck],
        };
      }
    }

    return {
      mode,
      actionType: req.method,
    };
  }

  if (req.method === "applyPatchApproval") {
    const { targetPaths, hasDelete } = collectApplyPatchTargets(params);
    const pathChecks = targetPaths.map((p) => pathPolicy.checkPath(p));
    // Chỉ dùng grantRoot để chặn sớm Hard Denylist; không bao giờ coi grantRoot là chứng cứ ủy quyền.
    const grantRoot = extractNonEmptyString(params.grantRoot);
    if (grantRoot) {
      const grantCheck = pathPolicy.checkPath(grantRoot);
      if (grantCheck.tier === "denied" || !grantCheck.allowed) {
        pathChecks.push(grantCheck);
      }
    }

    return {
      mode,
      actionType: "apply_patch",
      ...(targetPaths.length > 0 ? { targetPaths } : {}),
      ...(pathChecks.length > 0 ? { pathChecks } : {}),
      ...(hasDelete ? { destructiveHint: true } : {}),
      sandboxEscalation: true,
    };
  }

  if (req.method === "item/permissions/requestApproval") {
    const permPaths = collectPermissionPaths(params);
    const pathChecks = permPaths.map((p) => pathPolicy.checkPath(p));
    const permissions =
      params.permissions && typeof params.permissions === "object" && !Array.isArray(params.permissions)
        ? (params.permissions as Record<string, unknown>)
        : null;

    return {
      mode,
      actionType: req.method,
      ...(pathChecks.length > 0 ? { pathChecks } : {}),
      networkAccess: Boolean(permissions?.network),
      sandboxEscalation: true,
    };
  }

  if (req.method === "item/tool/call") {
    const toolName = extractNonEmptyString(params.tool);
    return {
      mode,
      actionType: req.method,
      ...(toolName ? { toolName } : {}),
    };
  }

  return {
    mode,
    actionType: req.method,
  };
}

export function respondAutoDecisionToServerRequest(
  codexClient: Pick<
    CodexAppServerClient,
    "respondToServerRequest" | "respondErrorToServerRequest"
  >,
  req: IncomingServerRequest,
  decision: "allow" | "deny",
  reason: string,
): void {
  const isApprove = decision === "allow";

  if (
    req.method === "item/commandExecution/requestApproval" ||
    req.method === "item/fileChange/requestApproval"
  ) {
    codexClient.respondToServerRequest(req.id, {
      decision: isApprove ? "accept" : "decline",
    });
    return;
  }

  if (req.method === "execCommandApproval" || req.method === "applyPatchApproval") {
    codexClient.respondToServerRequest(req.id, {
      decision: isApprove ? "approved" : "denied",
    });
    return;
  }

  if (req.method === "item/permissions/requestApproval") {
    const requestedPerms = req.params?.permissions ?? {};
    codexClient.respondToServerRequest(req.id, {
      permissions: isApprove ? requestedPerms : {},
      scope: "turn",
    });
    return;
  }

  if (req.method === "mcpServer/elicitation/request") {
    codexClient.respondToServerRequest(req.id, {
      action: isApprove ? "accept" : "decline",
      content: null,
    });
    return;
  }

  codexClient.respondErrorToServerRequest(req.id, reason);
}

/**
 * Bộ xử lý trung tâm cho mọi ServerRequest từ codex app-server.
 */
export async function handleRuntimeServerRequest(
  deps: RuntimeApprovalHandlerDeps,
  req: IncomingServerRequest,
  thread: ThreadRecord | null,
  context?: ServerRequestContext,
): Promise<ApprovalPolicyResult> {
  const settings = deps.settingsStore.getInternal();
  const scope = resolveRuntimeApprovalScope({
    settings,
    approvalModeStore: deps.approvalModeStore,
    thread,
    context,
  });

  const policyInput = buildServerRequestPolicyInput(req, scope.mode, deps.pathPolicy);
  const policyResult = evaluateApprovalPolicy(policyInput);

  if (policyResult.decision === "deny") {
    respondAutoDecisionToServerRequest(deps.codexClient, req, "deny", policyResult.reason);
    deps.auditStore.log({
      kind: "approval.auto_denied",
      threadKey: thread?.threadKey,
      actor: "approval-policy",
      summary: `${req.method} -> từ chối tự động (${policyResult.category})`,
      detail: {
        method: req.method,
        category: policyResult.category,
        mode: policyResult.mode,
        reason: policyResult.reason,
        authorizedScope: scope.authorizedScope,
        userId: scope.userId,
      },
    });
    return policyResult;
  }

  if (policyResult.decision === "allow") {
    respondAutoDecisionToServerRequest(deps.codexClient, req, "allow", policyResult.reason);
    deps.auditStore.log({
      kind: "approval.auto_allowed",
      threadKey: thread?.threadKey,
      actor: "approval-policy",
      summary: `${req.method} -> tự động cho phép (${policyResult.category})`,
      detail: {
        method: req.method,
        category: policyResult.category,
        mode: policyResult.mode,
        reason: policyResult.reason,
        authorizedScope: scope.authorizedScope,
        userId: scope.userId,
      },
    });
    return policyResult;
  }

  if (!settings.telegram.botToken || !settings.telegram.allowedChatId) {
    deps.codexClient.respondErrorToServerRequest(req.id, "Telegram chưa được ghép nối.");
    return policyResult;
  }

  await deps.approvalPresenter.handleServerRequest(
    settings.telegram.botToken,
    settings.telegram.allowedChatId,
    req,
    thread,
  );
  return policyResult;
}
