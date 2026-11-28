# Chế độ duyệt (`ApprovalMode`) — Hành vi thực tế hiện tại

Tài liệu này mô tả hành vi thực tế hiện tại của hệ thống chế độ duyệt (`ask`, `auto`, `full`) trong `1.codex-assistant`, dựa trên `ApprovalModeStore` ([src/db/approval-mode-store.ts](../src/db/approval-mode-store.ts)), `evaluateApprovalPolicy` ([src/security/approval-policy.ts](../src/security/approval-policy.ts)) và `PathPolicy` ([src/security/path-policy.ts](../src/security/path-policy.ts)).

## 1. Tổng quan các chế độ và lưu trữ

- Hệ thống định nghĩa 3 chế độ duyệt (`ApprovalMode`): `ask`, `auto`, `full`.
- Mặc định an toàn (`DEFAULT_APPROVAL_MODE`) luôn là `ask`.
- `ApprovalModeStore` lưu trạng thái vào bảng `telegram_state` trong SQLite theo cấu hình chung (`approval_mode:default`) hoặc theo phạm vi người dùng Telegram (`approval_mode:scope:tg_user:<userId>`).
- Khi đọc chế độ theo scope người dùng, nếu scope chưa được cấu hình thì hệ thống luôn trả về `ask` (không kế thừa từ global default). Giá trị không hợp lệ đều rơi về `ask`.

## 2. Nguyên tắc vận hành thực tế hiện tại

1. **Ánh xạ chính sách gửi xuống `codex app-server` (`TurnQueueManager`)**
   - Trong `ask` (mặc định hoặc chưa xác thực scope): gửi `TIERED_APPROVAL_POLICY` (`sandbox_approval: true`, `rules: true`, `skill_approval: true`, `request_permissions: true`, `mcp_elicitations: true`).
   - Trong `auto` và `full`: gửi `AUTO_SANDBOX_APPROVAL_POLICY` (`sandbox_approval: true`, `rules: false`, `skill_approval: false`, `request_permissions: true`, `mcp_elicitations: true`), vẫn giữ nguyên `sandbox: "workspace-write"` và `networkAccess: false`. Không bao giờ dùng `"never"` hay `"dangerFullAccess"`.
   - Khi người dùng đổi chế độ duyệt giữa các lượt trên cùng thread, `TurnQueueManager` sẽ `unsubscribeThread` và `resumeThread` lại để áp dụng `AskForApproval` mới.

2. **Xử lý `ServerRequest` tại runtime (`runtime-approval-handler`)**
   - **Mọi yêu cầu duyệt mờ (`item/commandExecution/requestApproval`, `execCommandApproval`, `item/fileChange/requestApproval`, `applyPatchApproval`, `item/tool/call`, `item/tool/requestUserInput`, `mcpServer/elicitation/request`) luôn phải duyệt thủ công ở tất cả chế độ (`ask`, `auto`, `full`)**, trừ khi chạm `Hard Denylist` thì tự động `deny`.
   - **Cấp quyền hệ thống tệp (`item/permissions/requestApproval`)**:
     - Nếu `cwd` hoặc bất kỳ đường dẫn nào bị `PathPolicy` từ chối / thuộc `Hard Denylist` -> luôn tự động `deny`.
     - Nếu yêu cầu cấp quyền `network`, chứa khóa lạ ngoài `network`/`fileSystem`, rỗng, đường dẫn tương đối hoặc symlink alias không khớp 1-1 -> luôn giữ duyệt thủ công (`require_approval`).
     - Nếu chỉ xin quyền `fileSystem` hợp lệ (khớp 1-1 `PathPolicy`, `scope: "turn"`):
       - Chỉ đọc (`read_only`) hoặc ghi trong `workspace` (`workspace_write`): `ask` hỏi thủ công, `auto` và `full` tự động `allow` cho đúng lượt đó.
       - Có quyền ghi trong `Allowed Roots` (`allowed_root_write`): `ask` và `auto` hỏi thủ công, chỉ `full` tự động `allow` cho đúng lượt đó.

3. **Không cấp thêm đặc quyền sandbox mới (no new sandbox privileges)**
   - Mọi yêu cầu có `sandboxEscalation: true` (`sandbox_violation`), `networkAccess: true` (`network_escalation`), hoặc `destructiveHint: true` (`destructive`) luôn trả về `require_approval` ở cả 3 chế độ.
   - `PathPolicy` và Hard Denylist luôn được kiểm tra và giữ nguyên hiệu lực: bất kỳ bằng chứng đường dẫn nào có `tier === "denied"` hoặc `allowed === false`, hoặc lệnh khớp `HARD_DENY_COMMAND_PATTERNS`, đều trả về `deny` (`hard_deny_path`) ở mọi chế độ, kể cả khi các bằng chứng khác bị thiếu hoặc sai định dạng.

4. **Yêu cầu bằng chứng đường dẫn nghiêm ngặt trong `evaluateApprovalPolicy`**
   - Hàm `evaluateApprovalPolicy` là một pure policy evaluator hoạt động theo nguyên tắc fail-closed: chỉ trả về `allow` trong `auto` hoặc `full` khi được cung cấp `trustedAction` hợp lệ (`trusted: true`, `source` không rỗng, `category` thuộc tập được tin cậy) và/hoặc bằng chứng `PathPolicy` đầy đủ.
   - Đối với mọi hành động phụ thuộc đường dẫn (`read_file`, `list_dir`, `search_files`, `file_change`, `write_file`, `edit_file`, `apply_patch`, `item/fileChange/requestApproval`, hoặc `trustedAction` thuộc nhóm `workspace_write` / `allowed_root_write`), chính sách bắt buộc phải có:
     - `pathChecks` hợp lệ (không rỗng, không trùng lặp, `allowed: true`, `tier` là `workspace` hoặc `allowed_root`, `resolvedPath` là đường dẫn tuyệt đối).
     - `targetPaths` tường minh (không rỗng, không trùng lặp, tất cả là đường dẫn tuyệt đối).
     - Số lượng `pathChecks` bằng chính xác số lượng `targetPaths` và các `resolvedPath` đã chuẩn hóa khớp 1-1 tuyệt đối với các `targetPaths` đã chuẩn hóa.
     - Đường dẫn tương đối hoặc symlink alias không khớp bảo thủ với `resolvedPath` đều phải duyệt thủ công (`require_approval`).

5. **Chế độ `full` KHÔNG phải là thực thi không giới hạn (unrestricted execution)**
   - Chế độ `full` **không** bỏ qua sandbox, **không** bỏ qua `PathPolicy` / Hard Denylist, và **không** tự động chạy lệnh shell, patch thiếu ngữ cảnh hay công cụ MCP tùy ý.
   - Điểm khác biệt của `full` so với `auto` là mở rộng tự cấp quyền `item/permissions/requestApproval` cho nhóm `allowed_root_write` (chỉ trong phạm vi `scope: "turn"`, đã xác thực 1-1 qua `PathPolicy`), và trong `evaluateApprovalPolicy` cho phép thêm `allowed_root_write` / `local_mutate` khi có chứng cứ đầy đủ.

## 3. Tóm tắt quyết định theo nhóm rủi ro trong `evaluateApprovalPolicy`

| Nhóm rủi ro (`ActionRiskCategory`) | `ask` | `auto` | `full` |
| --- | --- | --- | --- |
| `hard_deny_path` | `deny` | `deny` | `deny` |
| `read_only` (có đủ bằng chứng hợp lệ) | `require_approval` | `allow` | `allow` |
| `local_verify` (có `trustedAction` hợp lệ) | `require_approval` | `allow` | `allow` |
| `workspace_write` (có `pathChecks` khớp 1-1 `targetPaths`) | `require_approval` | `allow` | `allow` |
| `allowed_root_write` (có `pathChecks` khớp 1-1 `targetPaths`) | `require_approval` | `require_approval` | `allow` |
| `local_mutate` (có `trustedAction` hợp lệ) | `require_approval` | `require_approval` | `allow` |
| `sandbox_violation`, `network_escalation`, `destructive`, `system_level`, `ambiguous`, `unknown` | `require_approval` | `require_approval` | `require_approval` |
