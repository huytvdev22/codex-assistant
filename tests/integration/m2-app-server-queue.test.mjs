import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CodexAppServerClient } from "../../dist/codex/codex-app-server-client.js";
import { TurnQueueManager } from "../../dist/codex/turn-queue-manager.js";
import { CodexHomeSynchronizer } from "../../dist/config/codex-home-sync.js";
import { resolveAssistantPaths } from "../../dist/config/paths.js";
import { SettingsStore } from "../../dist/config/settings-store.js";
import { AuditStore } from "../../dist/db/audit-store.js";
import { AssistantDatabase } from "../../dist/db/database.js";
import { ThreadStore } from "../../dist/db/thread-store.js";
import { MemoryLoader } from "../../dist/memory/memory-loader.js";
import { PathPolicy } from "../../dist/security/path-policy.js";

const MOCK_APP_SERVER_JS = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let turnCounter = 0;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { userAgent: "mock/0.171.0", codexHome: process.env.CODEX_HOME } });
    return;
  }
  if (msg.method === "thread/start") {
    send({
      id: msg.id,
      result: {
        thread: { id: "thr_mock_1" },
        model: msg.params.model || "gemini/gemini-2.5-flash",
      },
    });
    return;
  }
  if (msg.method === "thread/resume") {
    send({
      id: msg.id,
      result: {
        thread: { id: msg.params.threadId },
        model: msg.params.model || "gemini/gemini-2.5-flash",
      },
    });
    return;
  }
  if (msg.method === "turn/start") {
    turnCounter += 1;
    const turnId = "turn_" + turnCounter;
    const threadId = msg.params.threadId;
    const text = (msg.params.input || []).find((i) => i.type === "text")?.text || "";
    send({ id: msg.id, result: { turn: { id: turnId } } });

    if (text.includes("NEED_APPROVAL")) {
      send({
        id: 900 + turnCounter,
        method: "item/commandExecution/requestApproval",
        params: {
          kind: "command",
          threadId,
          turnId,
          itemId: "item_cmd_1",
          startedAtMs: Date.now(),
          environmentId: null,
          command: "mv ~/Downloads/a.pdf ~/Documents/",
          cwd: "/Users/test",
        },
      });
      return;
    }

    if (text.includes("TWO_STAGE_TOOL")) {
      setTimeout(() => {
        send({
          method: "item/started",
          params: { threadId, turnId, item: { id: "msg_pre", type: "agentMessage" } },
        });
        send({
          method: "item/agentMessage/delta",
          params: { threadId, turnId, itemId: "msg_pre", delta: "Để mình kiểm tra nhé." },
        });
        send({
          method: "item/started",
          params: { threadId, turnId, item: { id: "cmd_1", type: "commandExecution", command: "ls -la" } },
        });
        send({
          method: "item/started",
          params: { threadId, turnId, item: { id: "msg_final", type: "agentMessage" } },
        });
        send({
          method: "item/agentMessage/delta",
          params: { threadId, turnId, itemId: "msg_final", delta: "Kết quả cuối cùng." },
        });
        send({
          method: "turn/completed",
          params: { threadId, turn: { id: turnId, status: "completed", error: null } },
        });
      }, 15);
      return;
    }

    setTimeout(() => {
      send({
        method: "item/agentMessage/delta",
        params: { threadId, turnId, itemId: "msg_1", delta: "Xin chào: " },
      });
      send({
        method: "item/agentMessage/delta",
        params: { threadId, turnId, itemId: "msg_1", delta: text },
      });
      send({
        method: "turn/completed",
        params: { threadId, turn: { id: turnId, status: "completed", error: null } },
      });
    }, 15);
    return;
  }

  if (msg.id >= 900 && msg.result) {
    const decision = msg.result.decision;
    const turnId = "turn_" + (msg.id - 900);
    send({
      method: "item/agentMessage/delta",
      params: { threadId: "thr_mock_1", turnId, itemId: "msg_apr", delta: "Decision=" + decision },
    });
    send({
      method: "turn/completed",
      params: { threadId: "thr_mock_1", turn: { id: turnId, status: "completed", error: null } },
    });
  }
});
`;

test("M2: CodexAppServerClient + TurnQueueManager xử lý turn, resume, approval và chặn m365-copilot", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-assistant-m2-"));
  const mockScriptPath = path.join(root, "mock-app-server.cjs");
  fs.writeFileSync(mockScriptPath, MOCK_APP_SERVER_JS, "utf8");

  const homeDir = path.join(root, "home");
  fs.mkdirSync(path.join(homeDir, ".codex-m365-copilot"), { recursive: true });
  fs.writeFileSync(
    path.join(homeDir, ".codex-m365-copilot", "catalog.json"),
    JSON.stringify({
      models: [
        { slug: "m365-copilot", display_name: "M365" },
        { slug: "gemini/gemini-2.5-flash", display_name: "Gemini Flash" },
      ],
    }),
    "utf8",
  );

  const paths = resolveAssistantPaths({
    homeDir,
    dataDir: path.join(homeDir, ".codex-assistant"),
    workspaceDir: path.join(homeDir, "CodexAssistant"),
  });

  const db = new AssistantDatabase(paths.databasePath);
  const settingsStore = new SettingsStore(paths);
  const threadStore = new ThreadStore(db.db);
  const auditStore = new AuditStore(db.db);
  const memoryLoader = new MemoryLoader(paths);
  const pathPolicy = new PathPolicy(paths, () => settingsStore.getInternal().security.allowedRoots);
  const homeSync = new CodexHomeSynchronizer(
    paths,
    "/tmp/mcp.js",
    () => "http://127.0.0.1:17920/internal/mcp",
    () => "sec",
  );

  const client = new CodexAppServerClient({
    codexHomeDir: paths.codexHomeDir,
    command: process.execPath,
    args: [mockScriptPath],
  });

  const queue = new TurnQueueManager(
    client,
    paths,
    settingsStore,
    homeSync,
    threadStore,
    memoryLoader,
    pathPolicy,
    auditStore,
  );

  queue.setServerRequestHandler(async (req, thread) => {
    assert.equal(req.method, "item/commandExecution/requestApproval");
    assert.equal(thread?.chatId, "100");
    client.respondToServerRequest(req.id, { decision: "accept" });
  });

  try {
    const res1 = await queue.enqueueTurn({
      chatId: "100",
      topicId: null,
      promptText: "Chào trợ lý",
    });
    assert.equal(res1.status, "completed");
    assert.equal(res1.finalText, "Xin chào: Chào trợ lý");
    assert.equal(res1.codexThreadId, "thr_mock_1");

    const res2 = await queue.enqueueTurn({
      chatId: "100",
      topicId: null,
      promptText: "NEED_APPROVAL",
    });
    assert.equal(res2.status, "completed");
    assert.equal(res2.finalText, "Decision=accept");

    const progressEvents = [];
    const res3 = await queue.enqueueTurn({
      chatId: "100",
      topicId: null,
      promptText: "TWO_STAGE_TOOL",
      onProgress: (evt) => progressEvents.push(evt),
    });
    assert.equal(res3.status, "completed");
    assert.equal(res3.finalText, "Kết quả cuối cùng.");
    assert.equal(
      progressEvents.some((e) => e.type === "status" && e.isExecutingTool === true),
      true,
    );

    threadStore.setModelOverride("100:dm", "m365-copilot");
    const blocked = await queue.enqueueTurn({
      chatId: "100",
      topicId: null,
      promptText: "Test M365",
    });
    assert.equal(blocked.status, "failed");
    assert.match(blocked.error || "", /M365 Copilot đang bị khóa/);
  } finally {
    await client.stop();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
