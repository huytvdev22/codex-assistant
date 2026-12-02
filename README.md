# 1.codex-assistant

Trợ lý AI cá nhân cục bộ chạy trên macOS, điều khiển từ xa qua **Telegram Bot** (hỗ trợ cả Chat 1-1 lẫn Private Supergroup + Forum Topics), sử dụng lõi **`codex app-server`** với `CODEX_HOME` tách biệt hoàn toàn khỏi Codex lập trình và kết nối tới **`codex-chatgpt-web`** (`127.0.0.1:17841`) để dùng các tài khoản AI Web sẵn có.

---

## Kiến trúc tổng thể

```text
Telegram (Điện thoại / Desktop)
   │  Long Polling · Topics · Live Progress · Nút duyệt · Gửi/Nhận tệp
   ▼
1.codex-assistant Daemon (Node.js >= 22 + TypeScript + SQLite WAL)
   ├── TelegramBotService & ApprovalPresenter (chống replay & claim nguyên tử)
   ├── TurnQueueManager (tuần tự theo Thread, tối đa 1 lượt/provider)
   ├── Mini MCP assistant_telegram (telegram_send_file/photo + Hard Denylist)
   ├── GatewayHealthWatcher (theo dõi /healthz & /v1/limits của Gateway)
   └── Local Admin Web UI (http://127.0.0.1:17920)
   │
   ▼  JSON-RPC stdio (CODEX_HOME: ~/.codex-assistant/codex-home)
codex app-server
   │  HTTP POST /v1/responses + catalog.json
   ▼
codex-chatgpt-web (127.0.0.1:17841) → AI Studio / Gemini / ChatGPT / M365
```

---

## Tính năng chính

- **Tách biệt hoàn toàn với Codex lập trình:** Dùng `CODEX_HOME` riêng (`~/.codex-assistant/codex-home`) nên không trộn lịch sử `codex resume`, Skills hay MCP của công việc lập trình; tự đồng bộ `model_catalog_json`, `auth.json` và `execpolicy` (`rules/assistant.rules`).
- **Hỗ trợ Chat 1-1 & Forum Topics:** Mỗi Topic trong Private Supergroup ánh xạ thành một phiên Codex độc lập (`threadToken` riêng), không lẫn ngữ cảnh.
- **Tiered Approval qua Telegram:** Tự do đọc trong `Allowed Roots` và ghi nháp trong `~/CodexAssistant/`; tự động bật thẻ nút bấm **`✅ Cho phép` / `✅ Cả phiên` / `❌ Từ chối`** trên Telegram khi chạy lệnh shell, sửa tệp ngoài vùng, cấp quyền mở rộng, gọi MCP nhạy cảm hoặc cần hỏi thêm thông tin người dùng.
- **Trao đổi tệp 2 chiều an toàn:**
  - Gửi ảnh/tài liệu từ Telegram → tự tải vào `~/CodexAssistant/inbox/YYYY-MM-DD/`.
  - Trợ lý tìm tệp trên máy và gửi về đúng Topic qua Mini MCP `assistant_telegram` (`telegram_send_file`, `telegram_send_photo`).
  - Bảo vệ bằng `PathPolicy` (`fs.realpathSync` + `Allowed Roots` + Hard Denylist chặn cứng `~/.ssh`, `~/.aws`, `.env*`, `*.pem`, `*.key`, `*secret*`, `*credential*`, giới hạn `<= 49MB`).
- **Bộ nhớ dài hạn Markdown:** Lưu tại `~/CodexAssistant/memory/` (`profile.md`, `preferences.md`, `notes.md`).
- **Quản trị MCP, Skills & Chính sách Provider:** Mặc định ẩn `m365-copilot` trên Telegram (chỉ dùng khi bật tường minh trên Web UI); có preset bật nhanh `daily-podcast-studio`, `agent-desktop` và kế thừa `~/.codex/skills` (`gemini-image`).
- **Cảnh báo chủ động từ Gateway:** Tự báo qua Telegram khi `codex-chatgpt-web` offline, profile bị `signed_out` / `challenge` (Cloudflare), hoặc quota vượt ngưỡng cảnh báo.

---

## Yêu cầu hệ thống

- **macOS**, **Windows (WSL2)** hoặc **Windows Native** (môi trường có `codex` CLI hỗ trợ `codex app-server`)
- **Node.js `>= 22.0.0`** và `npm`
- **Codex CLI** (`codex-cli >= 0.171.0`) đã cài trong `PATH`
- **Gateway [`codex-chatgpt-web`](../1.m365-codex/codex-chatgpt-web)** đang chạy tại `http://127.0.0.1:17841`

---

## Cài đặt & Khởi chạy nhanh

### Cách 1: Tải bản Release dựng sẵn (`.zip`, khuyên dùng)

Các bản `.zip` trong mục **GitHub Releases** đã build sẵn `dist/` (server + Web UI) và kèm sẵn `node_modules/` đúng theo từng hệ điều hành (`darwin-arm64`, `win32-x64`, `linux-x64`) nên **không cần chạy `npm install` hay `npm run build`**.

1. Tải đúng gói `.zip` cho máy của bạn (macOS Apple Silicon, Windows 64-bit, hoặc Linux/WSL2) rồi giải nén.
2. Mở Terminal / PowerShell tại thư mục vừa giải nén và chạy:
   ```sh
   npm run setup
   npm run doctor
   npm start
   ```
   *(Hoặc chạy nền: `npm run start:daemon`, xem trạng thái: `npm run status`, dừng: `npm stop`. Trên macOS có thể chạy thêm `npm run install:launchd`.)*

### Cách 2: Cài đặt từ mã nguồn

1. **Cài dependencies và build:**
   ```sh
   npm install
   npm run sync:protocol
   npm run build
   ```

2. **Ghép nối Bot Telegram (tự động nhận diện Chat ID & User ID):**
   ```sh
   npm run setup
   ```
   Nhập Bot Token từ `@BotFather`, sau đó mở Telegram nhắn `/start` vào bot trong vòng 60 giây.

3. **Kiểm tra sức khỏe hệ thống (Node, Codex CLI, quyền TCC, Gateway):**
   ```sh
   npm run doctor
   ```

4. **Khởi chạy Daemon:**
   - Chạy trực tiếp trên Terminal:
     ```sh
     npm start
     ```
   - Hoặc chạy nền (background) và xem trạng thái:
     ```sh
     node dist/cli.js start --daemon
     npm run status
     ```
   - Dừng Daemon:
     ```sh
     npm stop
     ```

5. **Tự khởi động cùng macOS (`launchd`) & cách ly quyền TCC:**
   ```sh
   npm run install:launchd
   ```
   Lệnh này đóng gói wrapper `~/Applications/CodexAssistantDaemon.app` và nạp `~/Library/LaunchAgents/com.codex-assistant.daemon.plist`. Nếu dùng `Allowed Roots` như `~/Documents`, `~/Downloads`, `~/Desktop`, hãy cấp quyền **Files and Folders** cho `CodexAssistantDaemon.app` trong *System Settings → Privacy & Security*.

---

## Cài đặt trên Windows

### Option 1: Windows qua WSL2 (Khuyên dùng)

Chạy trong **Ubuntu/Linux trên WSL2** giúp môi trường tương thích tốt nhất với `codex` CLI và đường dẫn POSIX.

1. **Cài WSL2 & Ubuntu** (nếu chưa có) trên PowerShell (Admin):
   ```powershell
   wsl --install
   ```
2. **Mở terminal Ubuntu (WSL2)**, cài **Node.js >= 22** và **Codex CLI** (`codex-cli >= 0.171.0`) vào `PATH`.
3. **Clone/di chuyển vào thư mục dự án** (nên đặt trong filesystem của WSL như `~/projects/1.codex-assistant` để tránh chậm I/O) rồi chạy các bước cài đặt chuẩn:
   ```sh
   npm install
   npm run sync:protocol
   npm run build
   npm run setup
   npm run doctor
   ```
4. **Kết nối Gateway `codex-chatgpt-web`:**
   - Nếu Gateway chạy trong cùng WSL2: giữ nguyên `http://127.0.0.1:17841`.
   - Nếu Gateway chạy trên Windows host: đảm bảo `codex-chatgpt-web` lắng nghe hoặc được forward tới WSL2 (hoặc cấu hình URL Gateway tương ứng trong Admin Web UI).
5. **Khởi chạy Daemon trong WSL2:**
   ```sh
   node dist/cli.js start --daemon
   npm run status
   ```
   *(Lưu ý: Không dùng `npm run install:launchd` trên WSL2. Nếu muốn tự chạy khi mở máy, có thể tạo Task Scheduler trên Windows gọi `wsl -d Ubuntu -- bash -lc "cd ~/projects/1.codex-assistant && node dist/cli.js start --daemon"`.)*

### Option 2: Windows Native (PowerShell / CMD)

Chạy trực tiếp trên Windows không qua WSL2.

1. **Yêu cầu:**
   - Cài **Node.js >= 22.0.0** cho Windows.
   - Cài **Codex CLI** (`codex-cli >= 0.171.0`) bản Windows và đảm bảo lệnh `codex` chạy được trong PowerShell/CMD.
   - Chạy **Gateway `codex-chatgpt-web`** tại `http://127.0.0.1:17841`.
2. **Cài đặt và ghép nối Bot (PowerShell):**
   ```powershell
   npm install
   npm run sync:protocol
   npm run build
   npm run setup
   npm run doctor
   ```
3. **Khởi chạy Daemon:**
   - Chạy trực tiếp:
     ```powershell
     npm start
     ```
   - Hoặc chạy nền:
     ```powershell
     node dist/cli.js start --daemon
     npm run status
     ```
4. **Tự khởi động cùng Windows:**
   - Không dùng `npm run install:launchd` (chỉ dành cho macOS).
   - Mở **Task Scheduler** → *Create Basic Task* → Trigger: *When I log on* → Action: *Start a program* trỏ tới `node.exe` với arguments `dist\cli.js start --daemon` và *Start in* là thư mục dự án.
5. **Lưu ý khi dùng Windows Native:**
   - Thư mục dữ liệu mặc định nằm tại `%USERPROFILE%\.codex-assistant\` và workspace tại `%USERPROFILE%\CodexAssistant\`.
   - Khi cấu hình `Allowed Roots` trong Admin Web UI, dùng đường dẫn Windows (ví dụ `C:\Users\<TenBan>\Documents`).

---

## Giao diện quản trị & Lệnh Telegram

### Web UI cục bộ
Truy cập **`http://127.0.0.1:17920`** (chỉ bind loopback `127.0.0.1`) để:
- Theo dõi trạng thái Telegram Long Polling, `codex app-server`, sức khỏe & quota của `codex-chatgpt-web`.
- Cấu hình Bot Token, Chat ID / User ID, chọn model mặc định hoặc bật/tắt `m365-copilot`.
- Thêm/gỡ `Allowed Roots` và xem Hard Denylist.
- Bật/tắt MCP servers, Skills và chỉnh trực tiếp `profile.md`, `preferences.md`, `notes.md`.
- Tra cứu toàn bộ nhật ký kiểm toán (**Audit Log**).

### Lệnh trên Telegram
- `/status` — Xem trạng thái luồng, model đang dùng và các lượt đang chạy
- `/model` — Chọn model AI riêng cho cuộc trò chuyện/Topic hiện tại
- `/new` — Bắt đầu phiên Codex mới cho luồng hiện tại
- `/threads` — Xem danh sách các luồng/Topic gần đây
- `/stop` — Ngắt lượt xử lý đang chạy
- `/help` — Xem hướng dẫn lệnh nhanh

---

## Vị trí dữ liệu & Cấu trúc dự án

- **Workspace trợ lý:** `~/CodexAssistant/` (`inbox/`, `memory/`, `outputs/`, `.trash/`)
- **Cấu hình & SQLite (quyền `0600`):** `~/.codex-assistant/` (`config.json`, `assistant.db`, `daemon.pid`, `daemon.log`, `codex-home/`)
- Có thể ghi đè đường dẫn qua biến môi trường `CODEX_ASSISTANT_DATA_DIR` và `CODEX_ASSISTANT_WORKSPACE_DIR`.

```text
src/
├── cli.ts                  # Entrypoint CLI (setup, start, stop, status, doctor, install-launchd)
├── daemon.ts               # Lắp ráp và điều phối vòng đời toàn bộ Daemon
├── config/                 # paths, settings-store (0600), codex-home-sync
├── db/                     # SQLite WAL + thread/approval/telegram-state/audit stores
├── codex/                  # CodexAppServerClient (JSON-RPC stdio) + TurnQueueManager
├── telegram/               # TelegramApiClient, TelegramBotService, ApprovalPresenter, InboxDownloader
├── mcp/                    # assistant-telegram-mcp (stdio -> loopback IPC)
├── gateway/                # GatewayHealthWatcher (/healthz & /v1/limits)
├── memory/                 # MemoryLoader (profile.md, preferences.md, notes.md)
├── security/               # PathPolicy (realpath + Allowed Roots + Hard Denylist)
└── web/                    # AdminServer (node:http 127.0.0.1:17920) & React Web UI
```

---

## Kiểm thử & Phát triển

- Chạy toàn bộ kiểm tra (`tsc --noEmit` server & UI, unit + integration tests, Vite build):
  ```sh
  npm run verify
  ```
- Đồng bộ lại TypeScript bindings khi nâng cấp `codex` CLI:
  ```sh
  npm run sync:protocol
  ```
- Đóng gói file `.zip` release cho hệ điều hành hiện tại (xuất ra `release/`):
  ```sh
  npm run package:release
  ```
