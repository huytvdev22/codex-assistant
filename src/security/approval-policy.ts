import path from "node:path";
import {
  DEFAULT_APPROVAL_MODE,
  isApprovalMode,
  type ApprovalMode,
} from "../db/approval-mode-store.js";
import type { PathCheckResult } from "./path-policy.js";

export type PolicyDecision = "allow" | "require_approval" | "deny";

export type ActionRiskCategory =
  | "read_only"
  | "local_verify"
  | "workspace_write"
  | "allowed_root_write"
  | "local_mutate"
  | "destructive"
  | "network_escalation"
  | "system_level"
  | "ambiguous"
  | "unknown"
  | "sandbox_violation"
  | "hard_deny_path";

export type TrustedActionCategory =
  | "read_only"
  | "local_verify"
  | "workspace_write"
  | "allowed_root_write"
  | "local_mutate";

export interface TrustedActionMetadata {
  trusted: boolean;
  category: TrustedActionCategory;
  source: string;
}

export interface ApprovalPolicyInput {
  mode: ApprovalMode;
  actionType: string;
  command?: string;
  pathChecks?: PathCheckResult[];
  targetPaths?: string[];
  sandboxEscalation?: boolean;
  networkAccess?: boolean;
  toolName?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  trustedAction?: TrustedActionMetadata;
}

export interface ApprovalPolicyResult {
  decision: PolicyDecision;
  category: ActionRiskCategory;
  reason: string;
  mode: ApprovalMode;
}

const TRUSTED_ACTION_CATEGORIES = new Set<TrustedActionCategory>([
  "read_only",
  "local_verify",
  "workspace_write",
  "allowed_root_write",
  "local_mutate",
]);

const HARD_DENY_COMMAND_PATTERNS: RegExp[] = [
  /(^|[\\/~\s"'])\.ssh([\\/]|$)/i,
  /(^|[\\/~\s"'])\.gnupg([\\/]|$)/i,
  /(^|[\\/~\s"'])\.aws([\\/]|$)/i,
  /(^|[\\/~\s"'])\.kube([\\/]|$)/i,
  /(^|[\\/~\s"'])\.codex([\\/]|$)/i,
  /(^|[\\/~\s"'])\.codex-assistant([\\/]|$)/i,
  /(^|[\\/~\s"'])\.codex-m365-copilot([\\/]|$)/i,
  /Library[\\/]Keychains/i,
  /(^|[\\/\s"'])\.env(\.[A-Za-z0-9_.-]+)?([\\/\s"']|$)/i,
  /\.pem([\\/\s"']|$)/i,
  /\.key([\\/\s"']|$)/i,
  /\.p12([\\/\s"']|$)/i,
  /\.pfx([\\/\s"']|$)/i,
  /(^|[\\/\s"'])id_(rsa|ed25519|ecdsa|dsa)(\.pub)?([\\/\s"']|$)/i,
  /(^|[\\/\s"'])\.(npmrc|netrc|pypirc)([\\/\s"']|$)/i,
];

type PathInspectionResult =
  | { status: "missing"; reason: string }
  | { status: "incomplete"; reason: string }
  | { status: "denied"; reason: string }
  | { status: "valid"; hasAllowedRoot: boolean };

function inspectPathChecks(
  pathChecks?: PathCheckResult[],
  targetPaths?: string[],
): PathInspectionResult {
  if (Array.isArray(pathChecks)) {
    for (const check of pathChecks) {
      if (
        check &&
        typeof check === "object" &&
        !Array.isArray(check) &&
        (check.tier === "denied" || check.allowed === false)
      ) {
        const reason =
          typeof check.reason === "string" && check.reason.trim().length > 0
            ? check.reason
            : "Đường dẫn bị từ chối bởi PathPolicy.";
        return {
          status: "denied",
          reason,
        };
      }
    }
  }

  if (pathChecks === undefined) {
    return {
      status: "missing",
      reason: "Thiếu kết quả kiểm tra PathPolicy.",
    };
  }

  if (!Array.isArray(pathChecks) || pathChecks.length === 0) {
    return {
      status: "incomplete",
      reason: "Kết quả kiểm tra PathPolicy không hợp lệ hoặc rỗng.",
    };
  }

  if (targetPaths === undefined) {
    return {
      status: "missing",
      reason: "Thiếu danh sách đường dẫn đích (targetPaths).",
    };
  }

  if (!Array.isArray(targetPaths) || targetPaths.length === 0) {
    return {
      status: "incomplete",
      reason: "Danh sách đường dẫn đích không hợp lệ hoặc rỗng.",
    };
  }

  const seenTargets = new Set<string>();
  for (const target of targetPaths) {
    if (typeof target !== "string" || target.trim().length === 0) {
      return {
        status: "incomplete",
        reason: "Danh sách đường dẫn đích chứa phần tử không hợp lệ.",
      };
    }
    const trimmedTarget = target.trim();
    if (!path.isAbsolute(trimmedTarget)) {
      return {
        status: "incomplete",
        reason: "Danh sách đường dẫn đích phải chứa đường dẫn tuyệt đối.",
      };
    }
    const normalizedTarget = path.normalize(trimmedTarget);
    if (seenTargets.has(normalizedTarget)) {
      return {
        status: "incomplete",
        reason: "Danh sách đường dẫn đích chứa đường dẫn trùng lặp.",
      };
    }
    seenTargets.add(normalizedTarget);
  }

  if (pathChecks.length !== targetPaths.length) {
    return {
      status: "incomplete",
      reason: "Số lượng kiểm tra PathPolicy không khớp với danh sách đường dẫn đích.",
    };
  }

  let hasAllowedRoot = false;
  const seenResolvedPaths = new Set<string>();
  for (const check of pathChecks) {
    if (
      !check ||
      typeof check !== "object" ||
      Array.isArray(check) ||
      check.allowed !== true ||
      (check.tier !== "workspace" && check.tier !== "allowed_root") ||
      typeof check.resolvedPath !== "string" ||
      check.resolvedPath.trim().length === 0
    ) {
      return {
        status: "incomplete",
        reason: "Kết quả kiểm tra PathPolicy không đầy đủ thông tin xác thực.",
      };
    }
    const trimmedResolvedPath = check.resolvedPath.trim();
    if (!path.isAbsolute(trimmedResolvedPath)) {
      return {
        status: "incomplete",
        reason: "Đường dẫn đã giải quyết trong PathPolicy phải là đường dẫn tuyệt đối.",
      };
    }
    const normalizedPath = path.normalize(trimmedResolvedPath);
    if (seenResolvedPaths.has(normalizedPath)) {
      return {
        status: "incomplete",
        reason: "Kết quả kiểm tra PathPolicy chứa đường dẫn trùng lặp.",
      };
    }
    if (!seenTargets.has(normalizedPath)) {
      return {
        status: "incomplete",
        reason: "Kết quả kiểm tra PathPolicy không khớp chính xác 1-1 với đường dẫn đích.",
      };
    }
    seenResolvedPaths.add(normalizedPath);
    if (check.tier === "allowed_root") {
      hasAllowedRoot = true;
    }
  }

  return { status: "valid", hasAllowedRoot };
}

function matchesHardDenyCommand(command?: string): boolean {
  if (typeof command !== "string" || command.trim().length === 0) {
    return false;
  }
  return HARD_DENY_COMMAND_PATTERNS.some((pattern) => pattern.test(command));
}

function isValidTrustedAction(meta?: TrustedActionMetadata): meta is TrustedActionMetadata {
  return Boolean(
    meta &&
      typeof meta === "object" &&
      meta.trusted === true &&
      typeof meta.source === "string" &&
      meta.source.trim().length > 0 &&
      TRUSTED_ACTION_CATEGORIES.has(meta.category),
  );
}

function decideForCategory(
  mode: ApprovalMode,
  category: ActionRiskCategory,
  reason: string,
): ApprovalPolicyResult {
  if (category === "hard_deny_path") {
    return { decision: "deny", category, reason, mode };
  }

  if (!isApprovalMode(mode)) {
    return {
      decision: "require_approval",
      category: "unknown",
      reason: `Chế độ duyệt không hợp lệ; áp dụng mặc định an toàn (${reason})`,
      mode: DEFAULT_APPROVAL_MODE,
    };
  }

  if (
    category === "sandbox_violation" ||
    category === "unknown" ||
    category === "ambiguous" ||
    category === "destructive" ||
    category === "network_escalation" ||
    category === "system_level"
  ) {
    return { decision: "require_approval", category, reason, mode };
  }

  if (mode === "ask") {
    return {
      decision: "require_approval",
      category,
      reason: `Chế độ "ask" luôn yêu cầu duyệt thủ công (${reason})`,
      mode,
    };
  }

  if (mode === "auto") {
    if (category === "read_only" || category === "local_verify" || category === "workspace_write") {
      return { decision: "allow", category, reason, mode };
    }
    return {
      decision: "require_approval",
      category,
      reason: `Chế độ "auto" yêu cầu duyệt thủ công cho nhóm "${category}" (${reason})`,
      mode,
    };
  }

  if (mode === "full") {
    if (
      category === "read_only" ||
      category === "local_verify" ||
      category === "workspace_write" ||
      category === "allowed_root_write" ||
      category === "local_mutate"
    ) {
      return { decision: "allow", category, reason, mode };
    }
  }

  return { decision: "require_approval", category, reason, mode };
}

function isCommandAction(actionType: string): boolean {
  return (
    actionType === "command" ||
    actionType === "command_execution" ||
    actionType === "item/commandExecution/requestApproval"
  );
}

function isFileChangeAction(actionType: string): boolean {
  return (
    actionType === "file_change" ||
    actionType === "write_file" ||
    actionType === "edit_file" ||
    actionType === "apply_patch" ||
    actionType === "item/fileChange/requestApproval"
  );
}

function isReadFileAction(actionType: string): boolean {
  return actionType === "read_file" || actionType === "list_dir" || actionType === "search_files";
}

function isUserInputAction(actionType: string): boolean {
  return (
    actionType === "user_input" ||
    actionType === "elicitation" ||
    actionType === "item/tool/requestUserInput" ||
    actionType === "mcpServer/elicitation/request"
  );
}

function isMcpToolAction(actionType: string): boolean {
  return actionType === "mcp_tool" || actionType === "item/tool/call";
}

function resolveTrustedCategory(
  trustedAction: TrustedActionMetadata,
  pathInspection: PathInspectionResult,
  hasPathInputs: boolean,
): SegmentResolution {
  const requiresPathChecks =
    trustedAction.category === "workspace_write" ||
    trustedAction.category === "allowed_root_write";

  if ((requiresPathChecks || hasPathInputs) && pathInspection.status !== "valid") {
    return { category: "ambiguous", reason: pathInspection.reason };
  }

  if (
    trustedAction.category === "workspace_write" &&
    pathInspection.status === "valid" &&
    pathInspection.hasAllowedRoot
  ) {
    return {
      category: "allowed_root_write",
      reason: `Hành động ghi Allowed Roots đã xác thực từ "${trustedAction.source}".`,
    };
  }

  return {
    category: trustedAction.category,
    reason: `Hành động đã xác thực từ "${trustedAction.source}".`,
  };
}

interface SegmentResolution {
  category: ActionRiskCategory;
  reason: string;
}

/**
 * Bộ đánh giá chính sách duyệt thuần túy (pure function, fail-closed).
 * Luôn từ chối Hard Denylist ở mọi chế độ; không bao giờ tự động duyệt lệnh shell tùy ý,
 * script npm, tên tệp suy đoán theo basename, hint MCP chưa xác thực hoặc vượt rào sandbox.
 */
export function evaluateApprovalPolicy(input: ApprovalPolicyInput): ApprovalPolicyResult {
  const effectiveMode: ApprovalMode = isApprovalMode(input.mode) ? input.mode : DEFAULT_APPROVAL_MODE;
  const pathInspection = inspectPathChecks(input.pathChecks, input.targetPaths);
  const hasPathInputs = input.pathChecks !== undefined || input.targetPaths !== undefined;

  if (pathInspection.status === "denied") {
    return decideForCategory(effectiveMode, "hard_deny_path", pathInspection.reason);
  }

  if (matchesHardDenyCommand(input.command)) {
    return decideForCategory(
      effectiveMode,
      "hard_deny_path",
      "Lệnh tham chiếu tới đường dẫn hoặc tệp nhạy cảm thuộc Hard Denylist.",
    );
  }

  if (!isApprovalMode(input.mode)) {
    return {
      decision: "require_approval",
      category: "unknown",
      reason: `Chế độ duyệt "${String(input.mode)}" không hợp lệ; giữ duyệt thủ công.`,
      mode: DEFAULT_APPROVAL_MODE,
    };
  }

  if (input.sandboxEscalation) {
    return decideForCategory(
      effectiveMode,
      "sandbox_violation",
      "Hành động yêu cầu vượt rào sandbox hoặc nâng quyền thực thi.",
    );
  }

  if (input.networkAccess) {
    return decideForCategory(
      effectiveMode,
      "network_escalation",
      "Hành động yêu cầu mở rộng truy cập mạng.",
    );
  }

  if (input.destructiveHint) {
    return decideForCategory(
      effectiveMode,
      "destructive",
      "Hành động được đánh dấu có tính chất phá hủy.",
    );
  }

  const actionType = typeof input.actionType === "string" ? input.actionType.trim() : "";

  if (isUserInputAction(actionType)) {
    return decideForCategory(
      effectiveMode,
      "ambiguous",
      "Yêu cầu nhập liệu hoặc xác nhận trực tiếp từ người dùng.",
    );
  }

  if (isFileChangeAction(actionType)) {
    if (pathInspection.status !== "valid") {
      return decideForCategory(effectiveMode, "ambiguous", pathInspection.reason);
    }
    if (pathInspection.hasAllowedRoot) {
      return decideForCategory(
        effectiveMode,
        "allowed_root_write",
        "Ghi tệp trong thư mục Allowed Roots đã được PathPolicy cho phép.",
      );
    }
    return decideForCategory(
      effectiveMode,
      "workspace_write",
      "Ghi tệp trong thư mục workspace đã được PathPolicy cho phép.",
    );
  }

  if (isReadFileAction(actionType)) {
    if (pathInspection.status !== "valid") {
      return decideForCategory(effectiveMode, "ambiguous", pathInspection.reason);
    }
    return decideForCategory(
      effectiveMode,
      "read_only",
      "Đọc tệp trong phạm vi đã được PathPolicy cho phép.",
    );
  }

  if (isCommandAction(actionType)) {
    if (!isValidTrustedAction(input.trustedAction)) {
      return decideForCategory(
        effectiveMode,
        "unknown",
        "Lệnh shell tùy ý thiếu metadata hành động đáng tin cậy và bằng chứng ủy quyền đầy đủ.",
      );
    }
    const resolved = resolveTrustedCategory(input.trustedAction, pathInspection, hasPathInputs);
    return decideForCategory(effectiveMode, resolved.category, resolved.reason);
  }

  if (isMcpToolAction(actionType)) {
    if (!isValidTrustedAction(input.trustedAction)) {
      return decideForCategory(
        effectiveMode,
        "unknown",
        `Công cụ MCP "${input.toolName || "unknown"}" thiếu xác thực đáng tin cậy (không tin cậy readOnlyHint chưa kiểm chứng).`,
      );
    }
    const resolved = resolveTrustedCategory(input.trustedAction, pathInspection, hasPathInputs);
    return decideForCategory(
      effectiveMode,
      resolved.category,
      `${resolved.reason} (MCP: ${input.toolName || "unknown"})`,
    );
  }

  return decideForCategory(
    effectiveMode,
    "unknown",
    `Loại hành động "${actionType || "empty"}" chưa được nhận diện.`,
  );
}
