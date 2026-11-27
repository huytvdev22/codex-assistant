import readline from "node:readline";

const IPC_URL = String(process.env.CODEX_ASSISTANT_IPC_URL || "").replace(/\/+$/, "");
const IPC_SECRET = String(process.env.CODEX_ASSISTANT_IPC_SECRET || "");

const TOOLS = [
  {
    name: "telegram_send_file",
    description:
      "Gửi một tệp tin cục bộ từ máy tính về đúng cuộc trò chuyện/Topic Telegram hiện tại. Chặn cứng tệp nhạy cảm và tệp > 49MB.",
    inputSchema: {
      type: "object",
      properties: {
        threadToken: {
          type: "string",
          description: "Mã threadToken được cung cấp trong developer instructions của phiên này.",
        },
        path: {
          type: "string",
          description: "Đường dẫn tuyệt đối tới tệp tin cần gửi.",
        },
        caption: {
          type: "string",
          description: "Chú thích ngắn kèm theo tệp (tùy chọn).",
        },
      },
      required: ["threadToken", "path"],
      additionalProperties: false,
    },
  },
  {
    name: "telegram_send_photo",
    description:
      "Gửi một ảnh cục bộ (PNG/JPG/WEBP) từ máy tính về đúng cuộc trò chuyện/Topic Telegram hiện tại.",
    inputSchema: {
      type: "object",
      properties: {
        threadToken: {
          type: "string",
          description: "Mã threadToken được cung cấp trong developer instructions của phiên này.",
        },
        path: {
          type: "string",
          description: "Đường dẫn tuyệt đối tới tệp ảnh cần gửi.",
        },
        caption: {
          type: "string",
          description: "Chú thích ngắn kèm theo ảnh (tùy chọn).",
        },
      },
      required: ["threadToken", "path"],
      additionalProperties: false,
    },
  },
];

function writeRpc(payload: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

async function callDaemonAttachment(
  kind: "document" | "photo",
  args: Record<string, unknown>,
): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }> {
  if (!IPC_URL || !IPC_SECRET) {
    return {
      isError: true,
      content: [{ type: "text", text: "Thiếu cấu hình CODEX_ASSISTANT_IPC_URL / SECRET." }],
    };
  }

  try {
    const res = await fetch(`${IPC_URL}/send-attachment`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${IPC_SECRET}`,
      },
      body: JSON.stringify({
        kind,
        threadToken: String(args.threadToken || "").trim(),
        path: String(args.path || "").trim(),
        caption: typeof args.caption === "string" ? args.caption : "",
      }),
      signal: AbortSignal.timeout(45000),
    });

    const data = (await res.json()) as { ok?: boolean; message?: string; error?: string };
    if (!res.ok || !data.ok) {
      return {
        isError: true,
        content: [{ type: "text", text: data.error || `Lỗi gửi tệp (HTTP ${res.status}).` }],
      };
    }

    return {
      content: [{ type: "text", text: data.message || "Đã gửi tệp lên Telegram thành công." }],
    };
  } catch (error) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `Không kết nối được tới Daemon: ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
    };
  }
}

async function handleFrame(frame: Record<string, unknown>): Promise<void> {
  const id = frame.id;
  const method = typeof frame.method === "string" ? frame.method : "";
  const params = (frame.params && typeof frame.params === "object"
    ? frame.params
    : {}) as Record<string, unknown>;

  if (id === undefined || id === null) {
    return;
  }

  if (method === "initialize") {
    writeRpc({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: String(params.protocolVersion || "2024-11-05"),
        capabilities: { tools: {} },
        serverInfo: { name: "assistant-telegram-mcp", version: "0.1.0" },
      },
    });
    return;
  }

  if (method === "ping") {
    writeRpc({ jsonrpc: "2.0", id, result: {} });
    return;
  }

  if (method === "tools/list") {
    writeRpc({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    return;
  }

  if (method === "tools/call") {
    const toolName = String(params.name || "");
    const args = (params.arguments && typeof params.arguments === "object"
      ? params.arguments
      : {}) as Record<string, unknown>;

    if (toolName === "telegram_send_file") {
      const result = await callDaemonAttachment("document", args);
      writeRpc({ jsonrpc: "2.0", id, result });
      return;
    }
    if (toolName === "telegram_send_photo") {
      const result = await callDaemonAttachment("photo", args);
      writeRpc({ jsonrpc: "2.0", id, result });
      return;
    }

    writeRpc({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Tool không tồn tại: ${toolName}` },
    });
    return;
  }

  writeRpc({
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method không hỗ trợ: ${method}` },
  });
}

function main(): void {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const frame = JSON.parse(trimmed) as Record<string, unknown>;
      void handleFrame(frame);
    } catch {
      // Bỏ qua dòng lỗi JSON.
    }
  });
}

main();
