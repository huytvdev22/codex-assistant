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
import { ApprovalStore } from "../../dist/db/approval-store.js";
import { AuditStore } from "../../dist/db/audit-store.js";
import { AssistantDatabase } from "../../dist/db/database.js";
import { TelegramStateStore } from "../../dist/db/telegram-state-store.js";
import { ThreadStore } from "../../dist/db/thread-store.js";
import { GatewayHealthWatcher } from "../../dist/gateway/gateway-health-watcher.js";
import { MemoryLoader } from "../../dist/memory/memory-loader.js";
import { PathPolicy } from "../../dist/security/path-policy.js";
import { ApprovalPresenter } from "../../dist/telegram/approval-presenter.js";
import { InboxDownloader } from "../../dist/telegram/inbox-downloader.js";
import { TelegramApiClient } from "../../dist/telegram/telegram-api-client.js";
import { TelegramBotService } from "../../dist/telegram/telegram-bot-service.js";

const MOCK_SKILLS_APP_SERVER_JS = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let turnCounter = 0;
const loadedThreads = new Set();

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
  if (msg.method === "skills/list") {
    send({
      id: msg.id,
      result: {
        data: [
          {
            cwd: (msg.params && msg.params.cwds && msg.params.cwds[0]) || "/tmp",
            errors: [],
            skills: [
              {
                name: "openai-docs",
                description: "System docs",
                shortDescription: "Tra cứu tài liệu OpenAI",
                path: "/tmp/skills/.system/openai-docs/SKILL.md",
                scope: "system",
                enabled: true,
                pluginId: null,
              },
              {
                name: "disabled-skill",
                description: "Disabled",
                path: "/tmp/skills/disabled/SKILL.md",
                scope: "user",
                enabled: false,
                pluginId: null,
              },
              {
                name: "gemini-image",
                description: "Tạo ảnh bằng Gemini",
                shortDescription: "Tạo và sửa ảnh Gemini",
                path: "/tmp/skills/gemini-image/SKILL.md",
                scope: "user",
                enabled: true,
                pluginId: null,
              },
            ],
          },
        ],
      },
    });
    return;
  }
  if (msg.method === "mcpServerStatus/list") {
    const reqThreadId = msg.params && msg.params.threadId;
    if (reqThreadId && !loadedThreads.has(reqThreadId)) {
      send({
        id: msg.id,
        error: { code: -32600, message: "thread not found: " + reqThreadId },
      });
      return;
    }
    send({
      id: msg.id,
      result: {
        data: [
          {
            name: "assistant_telegram",
            runtimeStatus: reqThreadId ? "connected" : null,
            pluginId: null,
            httpOrigin: null,
            serverInfo: { name: "assistant-telegram-mcp", version: "0.1.0" },
            serverCapabilities: { tools: {} },
            toolListMeta: null,
            tools: { telegram_send_file: {}, telegram_send_photo: {} },
            toolsError: null,
            resources: [],
            resourceTemplates: [],
            authStatus: "unsupported",
          },
        ],
        nextCursor: null,
      },
    });
    return;
  }
  if (msg.method === "thread/start") {
    loadedThreads.add("thr_m6_1");
    send({
      id: msg.id,
      result: { thread: { id: "thr_m6_1" }, model: msg.params.model || "gemini/gemini-2.5-flash" },
    });
    return;
  }
  if (msg.method === "thread/resume") {
    loadedThreads.add(msg.params.threadId);
    send({
      id: msg.id,
      result: { thread: { id: msg.params.threadId }, model: msg.params.model || "gemini/gemini-2.5-flash" },
    });
    return;
  }
  if (msg.method === "turn/start") {
    turnCounter += 1;
    const turnId = "turn_" + turnCounter;
    const threadId = msg.params.threadId;
    const inputs = msg.params.input || [];
    const text = inputs.find((i) => i.type === "text")?.text || "";
    const skillNames = inputs.filter((i) => i.type === "skill").map((i) => i.name);
    const imagePaths = inputs.filter((i) => i.type === "localImage").map((i) => i.path);
    const effort = msg.params.effort || null;
    send({ id: msg.id, result: { turn: { id: turnId } } });
    if (text.includes("NEED_APPROVAL")) {
      send({
        id: 900 + turnCounter,
        method: "item/commandExecution/requestApproval",
        params: {
          threadId,
          turnId,
          itemId: "item_cmd_" + turnCounter,
          command: "agent-desktop screenshot",
          cwd: "/tmp",
        },
      });
      return;
    }
    setTimeout(() => {
      const payload = JSON.stringify({ text, skillNames, imageCount: imagePaths.length, effort });
      const mid = Math.max(1, Math.floor(payload.length / 2));
      send({
        method: "item/agentMessage/delta",
        params: {
          threadId,
          turnId,
          itemId: "msg_" + turnCounter,
          delta: payload.slice(0, mid),
        },
      });
      send({
        method: "item/agentMessage/delta",
        params: {
          threadId,
          turnId,
          itemId: "msg_" + turnCounter,
          delta: payload.slice(mid),
        },
      });
      send({
        method: "turn/completed",
        params: { threadId, turn: { id: turnId, status: "completed", error: null } },
      });
    }, 10);
    return;
  }

  if (msg.id >= 900 && msg.result) {
    const turnId = "turn_" + (msg.id - 900);
    send({
      method: "item/agentMessage/delta",
      params: {
        threadId: "thr_m6_1",
        turnId,
        itemId: "msg_apr_" + turnId,
        delta: "Đã chụp màn hình xong!",
      },
    });
    send({
      method: "turn/completed",
      params: { threadId: "thr_m6_1", turn: { id: turnId, status: "completed", error: null } },
    });
  }
});
`;

async function waitFor(fn, timeoutMs = 4000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("Timeout waiting for condition");
}

test("M6: /skills, chọn skill 1 lần, $skill, reply context (quote + tệp + lọc forum topic), /mcp, /memory, /remember, /limits", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-assistant-m6-"));
  const mockScriptPath = path.join(root, "mock-app-server.cjs");
  fs.writeFileSync(mockScriptPath, MOCK_SKILLS_APP_SERVER_JS, "utf8");

  const homeDir = path.join(root, "home");
  fs.mkdirSync(path.join(homeDir, ".codex-m365-copilot"), { recursive: true });
  fs.writeFileSync(
    path.join(homeDir, ".codex-m365-copilot", "catalog.json"),
    JSON.stringify({ models: [{ slug: "gemini/gemini-2.5-flash", display_name: "Gemini" }] }),
    "utf8",
  );

  const sentTelegramCalls = [];
  const fakeFetch = async (url, init) => {
    const strUrl = String(url);
    if (strUrl.includes("/v1/limits")) {
      return new Response(
        JSON.stringify({
          object: "list",
          data: [
            {
              providerId: "ai-studio",
              profileId: "default",
              profileName: "Default",
              support: "unsupported",
              status: "unsupported",
              buckets: [],
            },
            {
              providerId: "gemini",
              profileId: "main",
              profileName: "Main",
              isActive: true,
              support: "supported",
              status: "ok",
              planName: "Gemini Pro",
              rawSummary: "Current usage: 90% used",
              buckets: [{ label: "Current usage", percentUsed: 90 }],
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (strUrl.includes("api.telegram.org/bot") && strUrl.endsWith("/getFile")) {
      return new Response(
        JSON.stringify({ ok: true, result: { file_path: "photos/reply.jpg", file_size: 4 } }),
        { status: 200 },
      );
    }
    if (strUrl.includes("api.telegram.org/file/bot")) {
      return new Response(Buffer.from([0xff, 0xd8, 0xff, 0xd9]), { status: 200 });
    }
    if (strUrl.includes("api.telegram.org") && strUrl.endsWith("/getUpdates")) {
      return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
    }
    if (strUrl.includes("api.telegram.org")) {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      sentTelegramCalls.push({ url: strUrl, body });
      return new Response(
        JSON.stringify({ ok: true, result: { message_id: sentTelegramCalls.length } }),
        { status: 200 },
      );
    }
    return new Response("Not Found", { status: 404 });
  };

  const paths = resolveAssistantPaths({
    homeDir,
    dataDir: path.join(homeDir, ".codex-assistant"),
    workspaceDir: path.join(homeDir, "CodexAssistant"),
  });
  const db = new AssistantDatabase(paths.databasePath);
  const settingsStore = new SettingsStore(paths);
  settingsStore.update({
    telegram: {
      botToken: "123456:TEST_TOKEN",
      allowedChatId: "777",
      allowedUserId: "888",
    },
  });

  const threadStore = new ThreadStore(db.db);
  const approvalStore = new ApprovalStore(db.db);
  const tgState = new TelegramStateStore(db.db);
  const auditStore = new AuditStore(db.db);
  const memoryLoader = new MemoryLoader(paths);
  const pathPolicy = new PathPolicy(paths, () => settingsStore.getInternal().security.allowedRoots);
  const homeSync = new CodexHomeSynchronizer(
    paths,
    "/tmp/mcp.js",
    () => "http://127.0.0.1:17920/internal/mcp",
    () => "sec",
  );
  const codexClient = new CodexAppServerClient({
    codexHomeDir: paths.codexHomeDir,
    command: process.execPath,
    args: [mockScriptPath],
  });
  const turnQueue = new TurnQueueManager(
    codexClient,
    paths,
    settingsStore,
    homeSync,
    threadStore,
    memoryLoader,
    pathPolicy,
    auditStore,
  );
  const apiClient = new TelegramApiClient({ fetchImpl: fakeFetch });
  const approvalPresenter = new ApprovalPresenter(apiClient, approvalStore, codexClient, auditStore);
  const inboxDownloader = new InboxDownloader(paths, apiClient);
  const watcher = new GatewayHealthWatcher(settingsStore, auditStore, async () => {}, fakeFetch);

  const botService = new TelegramBotService(
    apiClient,
    settingsStore,
    tgState,
    threadStore,
    turnQueue,
    approvalPresenter,
    inboxDownloader,
    homeSync,
    auditStore,
  );
  botService.setMemoryLoader(memoryLoader);
  botService.setGatewayWatcher(watcher);

  try {
    const now = Math.floor(Date.now() / 1000);
    const topicMsgBase = {
      date: now,
      chat: { id: 777, type: "supergroup", is_forum: true },
      from: { id: 888 },
      message_thread_id: 42,
      is_topic_message: true,
    };

    // 1. /skills: user skill lên đầu, ẩn disabled-skill, tạo nút bấm sk:...
    await botService.handleUpdate({
      update_id: 1,
      message: { ...topicMsgBase, message_id: 100, text: "/skills" },
    });
    const skillsMsg = sentTelegramCalls.at(-1).body;
    assert.ok(skillsMsg.text.includes("gemini-image"));
    assert.ok(skillsMsg.text.includes("openai-docs"));
    assert.equal(skillsMsg.text.includes("disabled-skill"), false);
    assert.ok(skillsMsg.text.indexOf("gemini-image") < skillsMsg.text.indexOf("openai-docs"));
    assert.equal(skillsMsg.reply_markup.inline_keyboard[0][0].callback_data, "sk:gemini-image");

    // 2. Bấm nút chọn gemini-image -> tin kế tiếp nhận skill, tin thứ 2 không còn nhận nữa.
    await botService.handleUpdate({
      update_id: 2,
      callback_query: {
        id: "cb_1",
        from: { id: 888 },
        data: "sk:gemini-image",
        message: { chat: { id: 777 }, message_thread_id: 42, is_topic_message: true, message_id: 100 },
      },
    });

    const beforeTurn1 = sentTelegramCalls.length;
    await botService.handleUpdate({
      update_id: 3,
      message: {
        ...topicMsgBase,
        message_id: 101,
        text: "vẽ con mèo",
        // Reply giả của Forum Topic (forum_topic_created) phải bị bỏ qua.
        reply_to_message: {
          message_id: 42,
          forum_topic_created: { name: "Chung" },
          text: "Topic created",
        },
      },
    });
    const turn1Rich = await waitFor(() =>
      sentTelegramCalls
        .slice(beforeTurn1)
        .find((c) => c.url.endsWith("/sendRichMessage") && c.body.rich_message?.markdown),
    );
    const turn1Payload = JSON.parse(turn1Rich.body.rich_message.markdown.split("\n\n---\n")[0]);
    assert.deepEqual(turn1Payload.skillNames, ["gemini-image"]);
    assert.equal(turn1Payload.text, "vẽ con mèo");

    // 3. Tin thứ 2 dùng $openai-docs + $khong-ton-tai, và reply thật có quote + ảnh đính kèm.
    const beforeTurn2 = sentTelegramCalls.length;
    await botService.handleUpdate({
      update_id: 4,
      message: {
        ...topicMsgBase,
        message_id: 102,
        text: "$openai-docs $khong-ton-tai giải thích phần này",
        quote: { text: "đoạn quote được bôi chọn" },
        reply_to_message: {
          message_id: 99,
          text: "Tin nhắn gốc rất dài đáng lẽ không được chọn hết",
          photo: [{ file_id: "file_reply_img", file_size: 4 }],
        },
      },
    });
    const turn2Rich = await waitFor(() =>
      sentTelegramCalls
        .slice(beforeTurn2)
        .find((c) => c.url.endsWith("/sendRichMessage") && c.body.rich_message?.markdown),
    );
    const turn2Payload = JSON.parse(turn2Rich.body.rich_message.markdown.split("\n\n---\n")[0]);
    assert.deepEqual(turn2Payload.skillNames, ["openai-docs"]);
    assert.equal(turn2Payload.imageCount, 1);
    assert.ok(turn2Payload.text.includes("đoạn quote được bôi chọn"));
    assert.equal(turn2Payload.text.includes("Tin nhắn gốc rất dài"), false);
    assert.ok(turn2Payload.text.includes("$khong-ton-tai"));

    // 4. /mcp: luồng đã có thread trong bộ nhớ -> connected; luồng chưa chạy / thread chưa nạp -> ready (không bị unknown)
    await botService.handleUpdate({
      update_id: 5,
      message: { ...topicMsgBase, message_id: 103, text: "/mcp" },
    });
    const mcpMsg = sentTelegramCalls.at(-1).body;
    assert.ok(mcpMsg.text.includes("assistant_telegram"));
    assert.ok(mcpMsg.text.includes("connected"));
    assert.ok(mcpMsg.text.includes("2 tool"));

    await botService.handleUpdate({
      update_id: 51,
      message: {
        message_id: 1031,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 777, type: "supergroup", is_forum: true },
        from: { id: 888 },
        message_thread_id: 99,
        is_topic_message: true,
        text: "/mcp",
      },
    });
    const mcpIdleMsg = sentTelegramCalls.at(-1).body;
    assert.ok(mcpIdleMsg.text.includes("assistant_telegram"));
    assert.ok(mcpIdleMsg.text.includes("ready"));
    assert.equal(mcpIdleMsg.text.includes("unknown"), false);
    assert.ok(mcpIdleMsg.text.includes("2 tool"));

    // 5. /remember -> ghi thẳng vào notes.md, /memory -> xem + chuyển tab profile.md
    await botService.handleUpdate({
      update_id: 6,
      message: { ...topicMsgBase, message_id: 104, text: "/remember Luôn trả lời ngắn gọn" },
    });
    assert.ok(memoryLoader.readMemories().notes.includes("Luôn trả lời ngắn gọn"));

    await botService.handleUpdate({
      update_id: 7,
      message: { ...topicMsgBase, message_id: 105, text: "/memory" },
    });
    const memMsg = sentTelegramCalls.at(-1);
    assert.ok(memMsg.body.text.includes("notes.md"));
    assert.ok(memMsg.body.text.includes("Luôn trả lời ngắn gọn"));

    await botService.handleUpdate({
      update_id: 8,
      callback_query: {
        id: "cb_mem",
        from: { id: 888 },
        data: "mem:profile",
        message: { chat: { id: 777 }, message_thread_id: 42, is_topic_message: true, message_id: 999 },
      },
    });
    assert.ok(sentTelegramCalls.at(-1).body.text.includes("profile.md"));

    // 6. /limits -> hiển thị Quota Dashboard kèm 90%, cảnh báo ⚠️ và inline keyboard
    await botService.handleUpdate({
      update_id: 9,
      message: { ...topicMsgBase, message_id: 106, text: "/limits" },
    });
    const limitsMsg = sentTelegramCalls.at(-1).body;
    assert.ok(limitsMsg.text.includes("AI QUOTA DASHBOARD"));
    assert.ok(limitsMsg.text.includes("Gemini"));
    assert.ok(limitsMsg.text.includes("90%"));
    assert.ok(limitsMsg.text.includes("⚠️"));
    assert.ok(limitsMsg.text.includes("GMT+7"));
    assert.ok(Array.isArray(limitsMsg.reply_markup?.inline_keyboard));
    assert.deepEqual(
      limitsMsg.reply_markup.inline_keyboard[0].map((b) => b.callback_data),
      ["lim:f:all:0", "lim:f:warnings:0"],
    );
    assert.deepEqual(
      limitsMsg.reply_markup.inline_keyboard.at(-1).map((b) => b.callback_data),
      ["lim:r:all:0", "cmd:menu"],
    );

    // 7. Inline Menu (/menu, /start, setChatMenuButton, setMyCommands, cmd:*)
    botService.start();
    await waitFor(() => sentTelegramCalls.some((c) => c.url.endsWith("/setChatMenuButton")));
    botService.stop();

    const setCmdCalls = sentTelegramCalls.filter((c) => c.url.endsWith("/setMyCommands"));
    const setMenuBtnCall = sentTelegramCalls.find((c) => c.url.endsWith("/setChatMenuButton"));
    assert.ok(setCmdCalls.length >= 2);
    assert.equal(setCmdCalls[0].body.commands[0].command, "menu");
    assert.ok(setCmdCalls.some((c) => c.body.scope?.type === "all_group_chats"));
    assert.ok(setMenuBtnCall);
    assert.deepEqual(setMenuBtnCall.body.menu_button, { type: "commands" });

    await botService.handleUpdate({
      update_id: 10,
      message: { ...topicMsgBase, message_id: 107, text: "/menu" },
    });
    const menuMsg = sentTelegramCalls.at(-1).body;
    assert.ok(menuMsg.text.includes("Menu lệnh nhanh"));
    const allMenuCallbacks = menuMsg.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
    for (const expected of [
      "cmd:status",
      "cmd:limits",
      "cmd:threads",
      "cmd:model",
      "cmd:thinking",
      "cmd:skills",
      "cmd:mcp",
      "cmd:memory",
      "cmd:remember",
      "cmd:new",
      "cmd:stop",
      "cmd:help",
      "cmd:pin",
    ]) {
      assert.ok(allMenuCallbacks.includes(expected), `Thiếu nút ${expected}`);
    }

    await botService.handleUpdate({
      update_id: 11,
      message: { ...topicMsgBase, message_id: 108, text: "/start" },
    });
    const startMsg = sentTelegramCalls.at(-1).body;
    assert.ok(startMsg.text.includes("/menu"));
    assert.equal(startMsg.reply_markup.inline_keyboard.length, 5);

    await botService.handleUpdate({
      update_id: 12,
      callback_query: {
        id: "cb_cmd_status",
        from: { id: 888 },
        data: "cmd:status",
        message: { chat: { id: 777 }, message_thread_id: 42, is_topic_message: true, message_id: 107 },
      },
    });
    const statusEdit = sentTelegramCalls.at(-1);
    assert.ok(statusEdit.url.endsWith("/editMessageText"));
    assert.equal(statusEdit.body.message_id, 107);
    assert.ok(statusEdit.body.text.includes("Trạng thái Trợ lý"));
    assert.deepEqual(
      statusEdit.body.reply_markup.inline_keyboard[0].map((b) => b.callback_data),
      ["cmd:status", "cmd:menu"],
    );

    await botService.handleUpdate({
      update_id: 13,
      callback_query: {
        id: "cb_cmd_remember",
        from: { id: 888 },
        data: "cmd:remember",
        message: { chat: { id: 777 }, message_thread_id: 42, is_topic_message: true, message_id: 107 },
      },
    });
    const rememberEdit = sentTelegramCalls.at(-1);
    assert.ok(rememberEdit.url.endsWith("/editMessageText"));
    assert.ok(rememberEdit.body.text.includes("/remember"));
    assert.equal(rememberEdit.body.reply_markup.inline_keyboard[0][0].callback_data, "cmd:menu");

    await botService.handleUpdate({
      update_id: 14,
      callback_query: {
        id: "cb_cmd_limits",
        from: { id: 888 },
        data: "cmd:limits",
        message: { chat: { id: 777 }, message_thread_id: 42, is_topic_message: true, message_id: 107 },
      },
    });
    const limitsEdit = sentTelegramCalls.at(-1);
    assert.ok(limitsEdit.url.endsWith("/editMessageText"));
    assert.ok(limitsEdit.body.text.includes("AI QUOTA DASHBOARD"));
    assert.ok(limitsEdit.body.text.includes("Gemini"));
    assert.deepEqual(
      limitsEdit.body.reply_markup.inline_keyboard[0].map((b) => b.callback_data),
      ["lim:f:all:0", "lim:f:warnings:0"],
    );
    assert.deepEqual(
      limitsEdit.body.reply_markup.inline_keyboard.at(-1).map((b) => b.callback_data),
      ["lim:r:all:0", "cmd:menu"],
    );

    await botService.handleUpdate({
      update_id: 15,
      callback_query: {
        id: "cb_cmd_back",
        from: { id: 888 },
        data: "cmd:menu",
        message: { chat: { id: 777 }, message_thread_id: 42, is_topic_message: true, message_id: 107 },
      },
    });
    const backEdit = sentTelegramCalls.at(-1);
    assert.ok(backEdit.url.endsWith("/editMessageText"));
    assert.ok(backEdit.body.text.includes("Menu lệnh nhanh"));
    assert.equal(backEdit.body.reply_markup.inline_keyboard.length, 5);
    assert.ok(
      backEdit.body.reply_markup.inline_keyboard
        .flat()
        .some((b) => b.callback_data === "cmd:pin"),
    );

    await botService.handleUpdate({
      update_id: 151,
      callback_query: {
        id: "cb_cmd_pin",
        from: { id: 888 },
        data: "cmd:pin",
        message: { chat: { id: 777 }, message_thread_id: 42, is_topic_message: true, message_id: 107 },
      },
    });
    const pinCall = sentTelegramCalls.find((c) => c.url.endsWith("/pinChatMessage"));
    assert.ok(pinCall);
    assert.equal(pinCall.body.message_id, 107);
    assert.equal(pinCall.body.disable_notification, true);

    threadStore.setCodexThreadId("777:topic:42", "thr_reset_me");
    await botService.handleUpdate({
      update_id: 16,
      callback_query: {
        id: "cb_cmd_new",
        from: { id: 888 },
        data: "cmd:new",
        message: { chat: { id: 777 }, message_thread_id: 42, is_topic_message: true, message_id: 107 },
      },
    });
    assert.equal(threadStore.getByKey("777:topic:42")?.codexThreadId, null);
    assert.ok(sentTelegramCalls.at(-1).body.text.includes("phiên hội thoại mới"));

    await botService.handleUpdate({
      update_id: 17,
      callback_query: {
        id: "cb_cmd_stop",
        from: { id: 888 },
        data: "cmd:stop",
        message: { chat: { id: 777 }, message_thread_id: 42, is_topic_message: true, message_id: 107 },
      },
    });
    const stopAnswer = sentTelegramCalls.at(-1);
    assert.ok(stopAnswer.url.endsWith("/answerCallbackQuery"));
    assert.ok(stopAnswer.body.text.includes("Không có lượt nào"));
  } finally {
    await codexClient.stop();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("M6: Xóa thẻ duyệt sau khi phê duyệt (fallback 1 dòng) và gửi tin nhắn cuối xuống đáy khi có chen ngang", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-assistant-m6-apr-"));
  const mockScriptPath = path.join(root, "mock-app-server.cjs");
  fs.writeFileSync(mockScriptPath, MOCK_SKILLS_APP_SERVER_JS, "utf8");

  const homeDir = path.join(root, "home");
  fs.mkdirSync(path.join(homeDir, ".codex-m365-copilot"), { recursive: true });
  fs.writeFileSync(
    path.join(homeDir, ".codex-m365-copilot", "catalog.json"),
    JSON.stringify({ models: [{ slug: "gemini/gemini-2.5-flash", display_name: "Gemini" }] }),
    "utf8",
  );

  const calls = [];
  let failDeleteForId = null;
  const fakeFetch = async (url, init) => {
    const strUrl = String(url);
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    calls.push({ url: strUrl, body });
    if (strUrl.endsWith("/deleteMessage") && body.message_id === failDeleteForId) {
      return new Response(
        JSON.stringify({ ok: false, error_code: 400, description: "message can't be deleted" }),
        { status: 400 },
      );
    }
    return new Response(
      JSON.stringify({ ok: true, result: { message_id: calls.length } }),
      { status: 200 },
    );
  };

  const paths = resolveAssistantPaths({
    homeDir,
    dataDir: path.join(homeDir, ".codex-assistant"),
    workspaceDir: path.join(homeDir, "CodexAssistant"),
  });
  const db = new AssistantDatabase(paths.databasePath);
  const settingsStore = new SettingsStore(paths);
  settingsStore.update({
    telegram: {
      botToken: "123456:TEST_TOKEN",
      allowedChatId: "777",
      allowedUserId: "888",
    },
  });

  const threadStore = new ThreadStore(db.db);
  const approvalStore = new ApprovalStore(db.db);
  const tgState = new TelegramStateStore(db.db);
  const auditStore = new AuditStore(db.db);
  const memoryLoader = new MemoryLoader(paths);
  const pathPolicy = new PathPolicy(paths, () => settingsStore.getInternal().security.allowedRoots);
  const homeSync = new CodexHomeSynchronizer(
    paths,
    "/tmp/mcp.js",
    () => "http://127.0.0.1:17920/internal/mcp",
    () => "sec",
  );
  const codexClient = new CodexAppServerClient({
    codexHomeDir: paths.codexHomeDir,
    command: process.execPath,
    args: [mockScriptPath],
  });
  const turnQueue = new TurnQueueManager(
    codexClient,
    paths,
    settingsStore,
    homeSync,
    threadStore,
    memoryLoader,
    pathPolicy,
    auditStore,
  );
  const apiClient = new TelegramApiClient({ fetchImpl: fakeFetch });
  const approvalPresenter = new ApprovalPresenter(apiClient, approvalStore, codexClient, auditStore);
  const inboxDownloader = new InboxDownloader(paths, apiClient);
  const botService = new TelegramBotService(
    apiClient,
    settingsStore,
    tgState,
    threadStore,
    turnQueue,
    approvalPresenter,
    inboxDownloader,
    homeSync,
    auditStore,
  );

  try {
    await codexClient.ensureStarted();
    // A. Kiểm tra ApprovalPresenter xóa thẻ duyệt sau khi bấm nút.
    const thread = threadStore.getOrCreate("777", 42, "Chung");
    await approvalPresenter.handleServerRequest(
      "123456:TEST_TOKEN",
      "777",
      {
        id: 1,
        method: "item/commandExecution/requestApproval",
        params: { command: "ls -la", cwd: "/tmp" },
      },
      thread,
    );
    const aprRecord1 = approvalStore.listPending()[0];
    await approvalPresenter.handleCallback("123456:TEST_TOKEN", "cb_a1", "ap", "ok", aprRecord1.approvalToken);
    assert.ok(
      calls.some((c) => c.url.endsWith("/deleteMessage") && c.body.message_id === aprRecord1.messageId),
    );

    // B. Nếu deleteMessage thất bại -> thu gọn thành 1 dòng ngắn gọn (không giữ <pre>command</pre>).
    await approvalPresenter.handleServerRequest(
      "123456:TEST_TOKEN",
      "777",
      {
        id: 2,
        method: "item/commandExecution/requestApproval",
        params: { command: "echo sensitive_long_command", cwd: "/tmp" },
      },
      thread,
    );
    const aprRecord2 = approvalStore.listPending()[0];
    failDeleteForId = aprRecord2.messageId;
    await approvalPresenter.handleCallback("123456:TEST_TOKEN", "cb_a2", "ap", "ses", aprRecord2.approvalToken);
    const compactedEdit = calls.find(
      (c) => c.url.endsWith("/editMessageText") && c.body.message_id === aprRecord2.messageId,
    );
    assert.ok(compactedEdit);
    assert.equal(compactedEdit.body.text, "<b>✅ Đã cho phép cả phiên</b>");

    // C. End-to-end: turn gửi NEED_APPROVAL -> ApprovalPresenter gửi thẻ duyệt -> user bấm duyệt (xóa thẻ duyệt)
    //    -> turn xong xóa placeholder cũ và sendMessage kết quả cuối ở dưới cùng.
    turnQueue.setServerRequestHandler(async (req, reqThread) => {
      await approvalPresenter.handleServerRequest("123456:TEST_TOKEN", "777", req, reqThread);
    });
    const beforeTurn = calls.length;
    await botService.handleUpdate({
      update_id: 20,
      message: {
        message_id: 200,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 777, type: "supergroup", is_forum: true },
        from: { id: 888 },
        message_thread_id: 42,
        is_topic_message: true,
        text: "NEED_APPROVAL chụp màn hình giúp tôi",
      },
    });
    const placeholderCall = await waitFor(() =>
      calls.slice(beforeTurn).find((c) => c.url.endsWith("/sendMessage") && c.body.text.includes("Đang xếp hàng")),
    );
    const placeholderMsgId = calls.indexOf(placeholderCall) + 1;

    const pendingCard = await waitFor(() => approvalStore.listPending().find((a) => a.messageId));
    await botService.handleUpdate({
      update_id: 21,
      callback_query: {
        id: "cb_e2e_ok",
        from: { id: 888 },
        data: `ap:ok:${pendingCard.approvalToken}`,
        message: {
          chat: { id: 777 },
          message_thread_id: 42,
          is_topic_message: true,
          message_id: pendingCard.messageId,
        },
      },
    });

    const finalSend = await waitFor(() =>
      calls
        .slice(beforeTurn)
        .find(
          (c) =>
            (c.url.endsWith("/sendRichMessage") &&
              c.body.rich_message?.markdown?.includes("Đã chụp màn hình xong")) ||
            (c.url.endsWith("/sendMessage") && c.body.text?.includes("Đã chụp màn hình xong")),
        ),
    );
    assert.ok(finalSend);
    assert.ok(finalSend.url.endsWith("/sendRichMessage"));
    assert.ok(
      calls
        .slice(beforeTurn)
        .some((c) => c.url.endsWith("/deleteMessage") && c.body.message_id === pendingCard.messageId),
    );
    assert.ok(
      calls
        .slice(beforeTurn)
        .some((c) => c.url.endsWith("/deleteMessage") && c.body.message_id === placeholderMsgId),
    );

    // D. Lệnh /thinking: hiển thị nút theo catalog, chọn high -> /status & turn/start nhận high, chọn __default__ quay về medium.
    await botService.handleUpdate({
      update_id: 22,
      message: {
        message_id: 201,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 777, type: "supergroup", is_forum: true },
        from: { id: 888 },
        message_thread_id: 42,
        is_topic_message: true,
        text: "/thinking",
      },
    });
    const thkMsg = calls.at(-1).body;
    assert.ok(thkMsg.text.includes("Mức độ thinking") || thkMsg.text.includes("thinking"));
    assert.deepEqual(
      thkMsg.reply_markup.inline_keyboard[0].map((b) => b.callback_data),
      ["thk:low", "thk:medium", "thk:high"],
    );

    await botService.handleUpdate({
      update_id: 23,
      callback_query: {
        id: "cb_thk_high",
        from: { id: 888 },
        data: "thk:high",
        message: { chat: { id: 777 }, message_thread_id: 42, is_topic_message: true, message_id: 202 },
      },
    });

    await botService.handleUpdate({
      update_id: 24,
      message: {
        message_id: 203,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 777, type: "supergroup", is_forum: true },
        from: { id: 888 },
        message_thread_id: 42,
        is_topic_message: true,
        text: "/status",
      },
    });
    assert.ok(calls.at(-1).body.text.includes("high"));

    const beforeHighTurn = calls.length;
    await botService.handleUpdate({
      update_id: 25,
      message: {
        message_id: 204,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 777, type: "supergroup", is_forum: true },
        from: { id: 888 },
        message_thread_id: 42,
        is_topic_message: true,
        text: "kiểm tra effort high",
      },
    });
    const highTurnSend = await waitFor(() =>
      calls
        .slice(beforeHighTurn)
        .find(
          (c) =>
            (c.url.endsWith("/sendRichMessage") &&
              c.body.rich_message?.markdown?.includes('"effort"')) ||
            (c.url.endsWith("/editMessageText") && c.body.reply_markup?.inline_keyboard?.length === 0),
        ),
    );
    assert.ok(highTurnSend.url.endsWith("/sendRichMessage"));
    assert.equal(JSON.parse(highTurnSend.body.rich_message.markdown.split("\n\n---\n")[0]).effort, "high");
    assert.ok(highTurnSend.body.rich_message.markdown.includes("🧠 `high`"));
    assert.ok(highTurnSend.body.rich_message.markdown.includes("⏱ Worked "));

    await botService.handleUpdate({
      update_id: 26,
      callback_query: {
        id: "cb_thk_def",
        from: { id: 888 },
        data: "thk:__default__",
        message: { chat: { id: 777 }, message_thread_id: 42, is_topic_message: true, message_id: 205 },
      },
    });
    assert.equal(threadStore.getByKey("777:topic:42")?.reasoningEffort, null);

    // E. Đổi /model cùng provider giữ nguyên codexThreadId; đổi khác provider tự reset codexThreadId.
    threadStore.setCodexThreadId("777:topic:42", "thr_keep_1");
    threadStore.setModelOverride("777:topic:42", "gemini/4-hydrogen");
    await botService.handleUpdate({
      update_id: 27,
      callback_query: {
        id: "cb_mdl_same",
        from: { id: 888 },
        data: "mdl:gemini/4-neon",
        message: { chat: { id: 777 }, message_thread_id: 42, is_topic_message: true, message_id: 206 },
      },
    });
    assert.equal(threadStore.getByKey("777:topic:42")?.codexThreadId, "thr_keep_1");

    await botService.handleUpdate({
      update_id: 28,
      callback_query: {
        id: "cb_mdl_cross",
        from: { id: 888 },
        data: "mdl:chatgpt/gpt-6.2",
        message: { chat: { id: 777 }, message_thread_id: 42, is_topic_message: true, message_id: 207 },
      },
    });
    assert.equal(threadStore.getByKey("777:topic:42")?.codexThreadId, null);
    assert.ok(calls.at(-1).body.text.includes("provider khác"));

    // F. Private DM không stream draft mà dùng placeholder trạng thái + sendRichMessage cho tin nhắn cuối.
    const beforeDmTurn = calls.length;
    await botService.handleUpdate({
      update_id: 29,
      message: {
        message_id: 208,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 777, type: "private" },
        from: { id: 888 },
        text: "kiểm tra DM rich stream",
      },
    });
    const dmFinalRich = await waitFor(() =>
      calls
        .slice(beforeDmTurn)
        .find((c) => c.url.endsWith("/sendRichMessage") && c.body.rich_message?.markdown?.includes('"effort"')),
    );
    assert.ok(dmFinalRich);
    const dmCalls = calls.slice(beforeDmTurn);
    assert.equal(
      dmCalls.some((c) => c.url.endsWith("/sendRichMessageDraft")),
      false,
    );
    assert.ok(
      dmCalls.some((c) => c.url.endsWith("/sendMessage") && c.body.text?.includes("Đang xếp hàng")),
    );
    const dmEdits = dmCalls.filter((c) => c.url.endsWith("/editMessageText"));
    assert.equal(
      dmEdits.filter((c) => c.body.text?.includes("Đang trả lời...")).length,
      1,
    );
    assert.equal(
      dmEdits.some((c) => c.body.text?.includes("kiểm tra DM rich stream")),
      false,
    );

    // Kiểm tra sự kiện stopped_message_generation không làm crash và xử lý an toàn.
    await botService.handleUpdate({
      update_id: 30,
      stopped_message_generation: {
        chat: { id: 777 },
        from: { id: 888 },
        draft_id: 1,
      },
    });
  } finally {
    await codexClient.stop();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
