import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildCommandActivityDescriptor,
  buildFileChangeActivityDescriptor,
  formatDurationShort,
  sanitizeActivityText,
} from "../../dist/codex/turn-activity.js";
import { AssistantDatabase } from "../../dist/db/database.js";
import { TurnLogStore } from "../../dist/db/turn-log-store.js";
import {
  buildTurnReplyMarkup,
  formatLiveProgressHtml,
  formatLiveProgressMarkdown,
  formatTurnFooterMarkdown,
  renderTurnErrorCardHtml,
  renderTurnLogCardHtml,
} from "../../dist/telegram/turn-activity-presenter.js";

test("turn-activity: dịch commandActions, rút gọn path và che secret", () => {
  const workspaceDir = "/tmp/my-workspace";

  const readMulti = buildCommandActivityDescriptor(
    {
      command: "cat /tmp/my-workspace/package.json /tmp/my-workspace/src/daemon.ts /tmp/my-workspace/README.md",
      commandActions: [
        { type: "read", command: "cat", name: "package.json", path: "/tmp/my-workspace/package.json" },
        { type: "read", command: "cat", name: "daemon.ts", path: "/tmp/my-workspace/src/daemon.ts" },
        { type: "read", command: "cat", name: "README.md", path: "/tmp/my-workspace/README.md" },
      ],
    },
    workspaceDir,
  );
  assert.equal(readMulti.kind, "read");
  assert.ok(readMulti.label.includes("📖 Đọc package.json, src/daemon.ts (+1)"));

  const searchDesc = buildCommandActivityDescriptor(
    {
      command: "grep -rn foo /tmp/my-workspace/src",
      commandActions: [
        { type: "search", command: "grep", query: "foo", path: "/tmp/my-workspace/src" },
      ],
    },
    workspaceDir,
  );
  assert.equal(searchDesc.kind, "search");
  assert.ok(searchDesc.label.includes('🔎 Tìm "foo" trong src'));

  const shellDesc = buildCommandActivityDescriptor(
    {
      command: "/bin/zsh -lc 'npm run verify'",
      commandActions: [{ type: "unknown", command: "npm run verify" }],
    },
    workspaceDir,
  );
  assert.equal(shellDesc.kind, "command");
  assert.equal(shellDesc.label, "⚡ npm run verify");

  const fileDesc = buildFileChangeActivityDescriptor(
    [
      { path: "/tmp/my-workspace/src/a.ts" },
      { path: "/tmp/my-workspace/src/b.ts" },
      { path: "/tmp/my-workspace/src/a.ts" },
    ],
    workspaceDir,
  );
  assert.equal(fileDesc.label, "✏️ Sửa src/a.ts, src/b.ts");

  const masked = sanitizeActivityText(
    "curl -H 'Authorization: Bearer secret_token_123456' https://api.telegram.org/bot12345678:ABCdefGHIjklMNOpqrsTUVwxyz012345/getMe",
    workspaceDir,
  );
  assert.equal(masked.includes("secret_token_123456"), false);
  assert.equal(masked.includes("ABCdefGHIjklMNOpqrsTUVwxyz012345"), false);
  assert.ok(masked.includes("Bearer ***"));
});

test("turn-activity-presenter: format footer, live checklist, expandable card và error card", () => {
  assert.equal(formatDurationShort(420), "0.4s");
  assert.equal(formatDurationShort(14250), "14.3s");
  assert.equal(formatDurationShort(84000), "1m 24s");

  const footer = formatTurnFooterMarkdown({
    model: "gpt-5.4",
    reasoningEffort: "high",
    workedMs: 14200,
    approvalWaitMs: 5000,
  });
  assert.ok(footer.includes("🤖 `gpt-5.4`"));
  assert.ok(footer.includes("🧠 `high`"));
  assert.ok(footer.includes("⏱ Worked 14.2s"));
  assert.ok(footer.includes("chờ duyệt 5.0s"));

  assert.equal(buildTurnReplyMarkup(1, []), undefined);

  const activities = [
    { id: "1", kind: "read", status: "completed", label: "📖 Đọc package.json", durationMs: 250 },
    {
      id: "2",
      kind: "command",
      status: "failed",
      label: "⚡ npm run verify",
      rawCommand: "npm run verify",
      exitCode: 1,
      durationMs: 4200,
      errorOutput: "Type error in src/foo.ts:10",
    },
  ];
  const markup = buildTurnReplyMarkup(7, activities);
  assert.equal(markup.inline_keyboard[0][0].text, "📋 Chi tiết 2 bước (⚠️ 1 lỗi)");
  assert.equal(markup.inline_keyboard[0][0].callback_data, "lg:show:7");
  assert.equal(markup.inline_keyboard[0][1].callback_data, "lg:err:7");

  const liveMd = formatLiveProgressMarkdown(
    {
      type: "status",
      model: "gpt-5.4",
      reasoningEffort: "high",
      startedAtMs: Date.now() - 3200,
      approvalWaitMs: 0,
      isExecutingTool: true,
      activities,
    },
    4000,
  );
  assert.ok(liveMd.includes("🧠 `gpt-5.4` · `high`"));
  assert.ok(liveMd.includes("✅ 📖 Đọc package.json"));
  assert.ok(liveMd.includes("❌ ⚡ npm run verify (exit 1 · 4.2s)"));

  const liveHtml = formatLiveProgressHtml(
    {
      type: "delta",
      model: "gpt-5.4",
      reasoningEffort: "medium",
      startedAtMs: Date.now() - 1200,
      statusLine: "Đang trả lời...",
      text: "Đang tổng hợp kết quả",
      isExecutingTool: false,
      activities,
    },
    3500,
  );
  assert.ok(liveHtml.includes("<code>gpt-5.4</code>"));
  assert.ok(liveHtml.includes("✍️ <i>Đang trả lời...</i>"));
  assert.equal(liveHtml.includes("Đang tổng hợp kết quả"), false);
  assert.equal(liveHtml.includes("▌"), false);

  const liveMdDelta = formatLiveProgressMarkdown(
    {
      type: "delta",
      model: "gpt-5.4",
      reasoningEffort: "medium",
      startedAtMs: Date.now() - 1200,
      statusLine: "Đang trả lời...",
      text: "Nội dung dang dở không được lộ",
      isExecutingTool: false,
      activities: [],
    },
    4000,
  );
  assert.ok(liveMdDelta.includes("✍️ *Đang trả lời...*"));
  assert.equal(liveMdDelta.includes("Nội dung dang dở"), false);
  assert.equal(liveMdDelta.includes("▌"), false);

  const record = {
    id: 7,
    turnId: "turn_abc",
    threadKey: "777:dm",
    model: "gpt-5.4",
    reasoningEffort: "high",
    status: "completed",
    workedMs: 14200,
    approvalWaitMs: 0,
    activities,
    createdAt: new Date().toISOString(),
  };

  const logCard = renderTurnLogCardHtml(record);
  assert.ok(logCard.textHtml.includes("<blockquote expandable>"));
  assert.ok(logCard.textHtml.includes("1. ✅ 📖 Đọc package.json"));
  assert.ok(logCard.textHtml.includes("2. ❌ ⚡ npm run verify (exit 1 · 4.2s)"));
  assert.equal(logCard.replyMarkup.inline_keyboard[0][0].callback_data, "lg:ecard:7");

  const errCard = renderTurnErrorCardHtml(record);
  assert.ok(errCard.textHtml.includes("<pre>Type error in src/foo.ts:10</pre>"));
  assert.equal(errCard.replyMarkup.inline_keyboard[0][0].callback_data, "lg:scard:7");
});

test("TurnLogStore: lưu, đọc và cập nhật nhật ký turn trong SQLite", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-turn-log-"));
  const db = new AssistantDatabase(path.join(root, "assistant.db"));
  try {
    const store = new TurnLogStore(db.db);
    const saved = store.save({
      turnId: "turn_1",
      threadKey: "123:dm",
      model: "gpt-5.4",
      reasoningEffort: "high",
      status: "completed",
      workedMs: 9100,
      approvalWaitMs: 0,
      activities: [{ id: "a1", kind: "read", status: "completed", label: "📖 Đọc README.md" }],
    });
    assert.ok(saved.id > 0);
    const fetched = store.getById(saved.id);
    assert.equal(fetched?.turnId, "turn_1");
    assert.equal(fetched?.activities.length, 1);
    assert.equal(fetched?.workedMs, 9100);
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
