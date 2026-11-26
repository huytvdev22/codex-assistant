# 1.codex-assistant — AGENTS.md

## Quy ước làm việc
- Ngôn ngữ: Phản hồi, kế hoạch và Git commit bằng Tiếng Việt. Tên symbol/API/file giữ tiếng Anh theo codebase.
- Môi trường: Node.js >= 22 + npm + TypeScript (không dùng Python, không phụ thuộc API độc quyền của Bun).
- Kiến trúc bảo mật:
  - Không bao giờ bỏ qua `PathPolicy` (`realpath` + `Allowed Roots` + `Hard Denylist`) khi đọc/ghi/gửi file qua MCP hoặc Telegram.
  - Mọi cập nhật trạng thái duyệt trên Telegram phải đi qua claim nguyên tử trong SQLite (`ApprovalStore`).
  - Không tự động bật `m365-copilot` trừ khi người dùng bật tường minh trong cấu hình.
- Kiểm chứng: Chạy `npm run verify` sau khi sửa code.
