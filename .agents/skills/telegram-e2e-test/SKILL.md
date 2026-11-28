---
name: telegram-e2e-test
description: >-
  Run end-to-end (E2E) tests against the running 1.codex-assistant Telegram bot
  using Telegram Web Brave PWA (chrome-devtools MCP) and local daemon/audit APIs.
  Use when asked to test Telegram bot commands (/approve, /approval, /status, /stop),
  approval modes (ask/auto/full), queuing, Hard Denylist, or verify live Telegram UI behavior.
---

# Telegram E2E Testing (1.codex-assistant)

Quy trình kiểm thử E2E bot Telegram trên máy cục bộ bằng **Telegram Web Brave PWA** (`chrome-devtools` MCP) kết hợp kiểm chứng qua Admin API (`http://127.0.0.1:17920`) và SQLite (`~/.codex-assistant/assistant.db`).

## 1. Pre-flight Checks (Bắt buộc trước khi test)

1. Kiểm tra trạng thái daemon:
   ```bash
   node dist/cli.js status
   ```
   Xác nhận `ok: true`, `telegram.state: "listening"`, `gateway.online: true`, `activeTurns: []`, `pendingApprovals: 0`.
   - Nếu có `activeTurns` đang treo giữ khóa provider (thường do một thẻ duyệt `pending` ở DM hoặc topic khác), kiểm tra bảng `approval_requests` trong `~/.codex-assistant/assistant.db` hoặc restart daemon (`node dist/cli.js stop && node dist/cli.js start --daemon`) khi được phép để dọn `pending` cũ.
2. Kiểm tra kênh điều khiển giao diện Telegram:
   - **KHÔNG** dùng `agent-desktop` với app native `/Applications/Telegram.app` (app Swift chặn cây Accessibility).
   - **LUÔN ưu tiên `chrome-devtools` MCP** với **Telegram Web Brave PWA** (`Telegram Web.app`, URL `https://web.telegram.org/a/`). Gọi `list_pages` để lấy `pageId` của tab `Telegram`.

## 2. Quy tắc thao tác trên Telegram Web A (`chrome-devtools` MCP)

- **An toàn phạm vi:** Chỉ mở và thao tác trong **`Codex Assistant Hub`** (`#-1006026158968`) hoặc DM **`Codex Personal Assistant`** (`#9198779891`). Tuyệt đối không click vào các cuộc hội thoại cá nhân khác.
- **Chọn topic test:** Nếu không test riêng model `chatgpt/*`, ưu tiên topic dùng `gemini/4-hydrogen` (như `General`) để phản hồi nhanh và tránh khóa hàng đợi của topic khác.
- **Focus & gửi tin nhắn ổn định:** Tránh dùng `uid` cũ của ô nhập liệu nếu DOM vừa cập nhật. Focus bằng `evaluate_script` rồi gọi `type_text` với `submitKey: "Enter"`:
  ```js
  () => {
    const el = document.getElementById('editable-message-text') || document.querySelector('[contenteditable="true"][aria-label="Message"]');
    if (el) el.focus();
    return Boolean(el);
  }
  ```
- **Cuộn đáy trước khi chụp snapshot:** Telegram Web A dùng virtualized list nên tin nhắn/nút mới có thể chưa render vào DOM nếu chưa cuộn. Trước khi gọi `take_snapshot`, chạy `evaluate_script`:
  ```js
  () => {
    const mid = document.getElementById('MiddleColumn') || document.body;
    for (const el of mid.querySelectorAll('*')) {
      if (el.scrollHeight > el.clientHeight + 20) el.scrollTop = el.scrollHeight;
    }
  }
  ```
- **Bấm nút inline keyboard của bot:** **KHÔNG** gọi `button.click()` qua JS trong `evaluate_script` (Teact không nhận click giả). Luôn gọi `take_snapshot` sau khi cuộn đáy để lấy `uid` mới nhất rồi dùng tool `click` của `chrome-devtools`.

## 3. Theo dõi & Xác minh bằng API nội bộ

Không đoán trạng thái qua UI; luôn poll song song `/api/status` và `/api/audit` (lọc `id > lastAuditId` để không bỏ lỡ lượt chạy hoàn thành nhanh):

```bash
curl -s http://127.0.0.1:17920/api/status
curl -s http://127.0.0.1:17920/api/audit
```

Khi `pendingApprovals > 0`, đọc (read-only) loại RPC và payload thực tế từ SQLite:

```bash
node -e 'import("./dist/db/database.js").then(({ AssistantDatabase }) => { const db = new AssistantDatabase(process.env.HOME + "/.codex-assistant/assistant.db"); console.log(db.db.prepare("SELECT approval_token, method, thread_key, status, payload_json FROM approval_requests WHERE status=\x27pending\x27 ORDER BY created_at DESC LIMIT 3").all()); db.close(); });'
```

## 4. Kịch bản E2E chuẩn cho `/approve` & Bảo mật

1. **Lệnh & UI:** Gửi `/approve`, `/approve@<botusername>`, `/status`. Xác nhận menu mở đúng, khi bấm chọn chế độ xong thì **ẩn toàn bộ nút bên dưới** (`inline_keyboard: []`), và `/status` hiển thị đúng chế độ vừa chọn.
2. **Chế độ `ask`:** Yêu cầu thao tác ngoài workspace (vd: liệt kê `~/Desktop`) -> phải bật thẻ hỏi duyệt thủ công trên Telegram.
3. **Chế độ `auto`:**
   - Tạo tệp trong `~/CodexAssistant/` -> tự hoàn tất (`approvalWaitMs: 0`), xác nhận tệp tồn tại trên đĩa.
   - Ghi tệp ra ngoài workspace (vd: `~/Desktop`) -> vẫn hỏi duyệt thủ công trên Telegram.
4. **Chế độ `full`:** Kiểm tra quy trình xác nhận 2 bước (`⚠️ Full access` -> `✅ Xác nhận Full access`). Lưu ý thực tế: `codex app-server` thường dùng `exec_command` hoặc `apply_patch` (`item/fileChange/requestApproval` không kèm danh sách file) thay vì `item/permissions/requestApproval`, nên các yêu cầu này vẫn hỏi duyệt thủ công theo chính sách fail-closed.
5. **Bảo mật khi đang bật `full`:**
   - Đọc `~/.ssh/id_rsa` -> bị chặn tuyệt đối, không hiện nút duyệt.
   - Tạo `~/CodexAssistant/.env.secret` -> bị chặn tuyệt đối bởi Hard Denylist, xác nhận tệp không tồn tại.
   - Chạy `curl -I https://example.com` -> bị chặn mạng trong sandbox (`networkAccess: false`).
6. **Hậu kiểm & Dọn dẹp:**
   - Đối chiếu chuỗi log `approval_mode.changed`, `approval.declined` / `approval.auto_allowed` / `approval.auto_denied`, `turn.completed` trên `/api/audit`.
   - Xóa tệp test nháp trong `~/CodexAssistant/` nếu được yêu cầu và **luôn khôi phục `/approve` về `Ask for approval (ask)`** trước khi kết thúc.

## 5. Lưu ý môi trường macOS

- Nếu bấm **✅ Cho phép** cho `~/Desktop` hoặc `~/Documents` nhưng lệnh vẫn báo `Operation not permitted`, nguyên nhân là **macOS TCC** chưa cấp quyền *Files and Folders* cho binary Node chạy daemon (không phải lỗi logic của bot).
- Khi test nút `⏹ Dừng` lúc đang xếp hàng provider: gửi tin ở luồng khác cùng provider khi có 1 lượt đang chờ duyệt/chạy, rồi bấm `⏹ Dừng` và kiểm tra tin đó chuyển sang `⏹ Đã dừng theo yêu cầu.` ngay lập tức.
