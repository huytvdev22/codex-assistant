# 1.codex-assistant — AGENTS.md

## Quy ước làm việc
- Ngôn ngữ: Phản hồi, kế hoạch và Git commit bằng Tiếng Việt. Tên symbol/API/file giữ tiếng Anh theo codebase.
- Môi trường: Node.js >= 22 + npm + TypeScript (không dùng Python, không phụ thuộc API độc quyền của Bun).
- Kiến trúc bảo mật:
  - Không bao giờ bỏ qua `PathPolicy` (`realpath` + `Allowed Roots` + `Hard Denylist`) khi đọc/ghi/gửi file qua MCP hoặc Telegram.
  - Mọi cập nhật trạng thái duyệt trên Telegram phải đi qua claim nguyên tử trong SQLite (`ApprovalStore`).
  - Không tự động bật `m365-copilot` trừ khi người dùng bật tường minh trong cấu hình.
- Kiểm chứng: Chạy `npm run verify` sau khi sửa code.
- Chiến lược Prompt khi chạy qua Web Gateway (`MemoryLoader.buildDeveloperInstructions()`):
  - `1.codex-assistant` điều khiển các Web Chatbot (ChatGPT Web, Gemini Web...) qua `codex-chatgpt-web`, nơi model luôn có system prompt gốc của nền tảng bọc ngoài.
  - Không viết lời dẫn trong `developerInstructions` theo giọng system prompt API gán danh tính đối đầu (*"Bạn là app chạy trên máy..."*); luôn mô tả theo ngữ cảnh của người dùng (*"máy tính của mình... app cục bộ trên máy mình sẽ chạy hộ khi bạn gọi tool"*), giúp chatbot hợp tác tự nhiên và tránh tự dừng giữa chuỗi tool.
