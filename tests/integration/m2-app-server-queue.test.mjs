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

test("M2: TurnQueueManager truyền config.model_reasoning_effort và unsubscribe+resume khi đổi thinking/model trên thread đang nạp", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-assistant-m2-effort-"));
  const mockScriptPath = path.join(root, "mock-effort-app-server.cjs");
  fs.writeFileSync(
    mockScriptPath,
    `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let turnCounter = 0;
const persisted = new Map();
const loaded = new Map();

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
    const id = "thr_effort_1";
    const state = {
      model: msg.params.model || "chatgpt/gpt-6.2",
      reasoningEffort: msg.params?.config?.model_reasoning_effort || "medium",
    };
    persisted.set(id, state);
    loaded.set(id, { ...state });
    send({ id: msg.id, result: { thread: { id }, model: state.model, reasoningEffort: state.reasoningEffort } });
    return;
  }
  if (msg.method === "thread/unsubscribe") {
    const existed = loaded.delete(msg.params.threadId);
    send({ id: msg.id, result: { status: existed ? "unsubscribed" : "notSubscribed" } });
    return;
  }
  if (msg.method === "thread/resume") {
    const id = msg.params.threadId;
    if (!loaded.has(id)) {
      const prev = persisted.get(id) || {};
      const next = {
        model: msg.params.model || prev.model || "chatgpt/gpt-6.2",
        reasoningEffort: msg.params?.config?.model_reasoning_effort || prev.reasoningEffort || "medium",
      };
      persisted.set(id, next);
      loaded.set(id, { ...next });
    }
    const active = loaded.get(id);
    send({ id: msg.id, result: { thread: { id }, model: active.model, reasoningEffort: active.reasoningEffort } });
    return;
  }
  if (msg.method === "turn/start") {
    turnCounter += 1;
    const turnId = "turn_" + turnCounter;
    const threadId = msg.params.threadId;
    const active = loaded.get(threadId);
    send({ id: msg.id, result: { turn: { id: turnId } } });
    setTimeout(() => {
      send({
        method: "item/agentMessage/delta",
        params: {
          threadId,
          turnId,
          itemId: "msg_" + turnCounter,
          delta: JSON.stringify({
            loadedModel: active?.model,
            loadedEffort: active?.reasoningEffort,
            turnEffort: msg.params.effort || null,
          }),
        },
      });
      send({
        method: "turn/completed",
        params: { threadId, turn: { id: turnId, status: "completed", error: null } },
      });
    }, 10);
  }
});
`,
    "utf8",
  );

  const homeDir = path.join(root, "home");
  fs.mkdirSync(path.join(homeDir, ".codex-m365-copilot"), { recursive: true });
  fs.writeFileSync(
    path.join(homeDir, ".codex-m365-copilot", "catalog.json"),
    JSON.stringify({
      models: [
        { slug: "chatgpt/gpt-6.2", display_name: "GPT-6.2" },
        { slug: "chatgpt/gpt-5.6-sol", display_name: "GPT-5.6 Sol" },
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

  try {
    // Turn 1: mặc định medium.
    const r1 = await queue.enqueueTurn({ chatId: "200", topicId: 1, promptText: "turn 1" });
    assert.deepEqual(JSON.parse(r1.finalText), {
      loadedModel: "chatgpt/gpt-6.2",
      loadedEffort: "medium",
      turnEffort: "medium",
    });

    // Turn 2: đổi sang high trên cùng thread đang nạp -> phải unsubscribe + resume để nạp config mới.
    threadStore.setReasoningEffort("200:topic:1", "high");
    const r2 = await queue.enqueueTurn({ chatId: "200", topicId: 1, promptText: "turn 2" });
    assert.deepEqual(JSON.parse(r2.finalText), {
      loadedModel: "chatgpt/gpt-6.2",
      loadedEffort: "high",
      turnEffort: "high",
    });

    // Turn 3: đổi sang low và đổi model cùng provider -> phải unsubscribe + resume để nạp cả 2.
    threadStore.setReasoningEffort("200:topic:1", "low");
    threadStore.setModelOverride("200:topic:1", "chatgpt/gpt-5.6-sol");
    const r3 = await queue.enqueueTurn({ chatId: "200", topicId: 1, promptText: "turn 3" });
    assert.deepEqual(JSON.parse(r3.finalText), {
      loadedModel: "chatgpt/gpt-5.6-sol",
      loadedEffort: "low",
      turnEffort: "low",
    });
  } finally {
    await client.stop();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
