import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { AssistantDatabase } from "../../dist/db/database.js";
import {
  APPROVAL_MODES,
  ApprovalModeStore,
  DEFAULT_APPROVAL_MODE,
  isApprovalMode,
  parseApprovalMode,
} from "../../dist/db/approval-mode-store.js";

const tempDirs = [];

function createTestStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-assistant-mode-test-"));
  tempDirs.push(dir);
  const dbPath = path.join(dir, "assistant.db");
  const assistantDb = new AssistantDatabase(dbPath);
  const store = new ApprovalModeStore(assistantDb.db);
  return { assistantDb, store };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("ApprovalModeStore", () => {
  it("mặc định trả về 'ask' khi chưa cấu hình", () => {
    const { assistantDb, store } = createTestStore();
    try {
      assert.equal(DEFAULT_APPROVAL_MODE, "ask");
      assert.deepEqual(APPROVAL_MODES, ["ask", "auto", "full"]);
      assert.equal(store.getMode(), "ask");
      assert.equal(store.getMode("chat:123"), "ask");
      assert.equal(store.getScopedMode("chat:123"), null);
    } finally {
      assistantDb.close();
    }
  });

  it("lưu và đọc lại các chế độ ask, auto, full theo mặc định và theo scope, không tự kế thừa mặc định mở rộng", () => {
    const { assistantDb, store } = createTestStore();
    try {
      store.setMode("auto");
      assert.equal(store.getMode(), "auto");
      // Scope riêng chưa cấu hình không được kế thừa global default ("auto" / "full")
      assert.equal(store.getMode("chat:999"), "ask");

      store.setMode("full", "chat:999");
      assert.equal(store.getMode("chat:999"), "full");
      assert.equal(store.getScopedMode("chat:999"), "full");
      assert.equal(store.getMode(), "auto");

      store.setMode("ask", "chat:999");
      assert.equal(store.getMode("chat:999"), "ask");

      const list = store.listScopedModes();
      assert.equal(list.length, 1);
      assert.equal(list[0].scopeKey, "chat:999");
      assert.equal(list[0].mode, "ask");
    } finally {
      assistantDb.close();
    }
  });

  it("resetMode xóa cấu hình và quay về 'ask' an toàn cho scope riêng", () => {
    const { assistantDb, store } = createTestStore();
    try {
      store.setMode("full");
      store.setMode("auto", "topic:42");
      assert.equal(store.resetMode("topic:42"), true);
      assert.equal(store.getScopedMode("topic:42"), null);
      assert.equal(store.getMode("topic:42"), "ask");

      assert.equal(store.resetMode(), true);
      assert.equal(store.getMode(), "ask");
      assert.equal(store.resetMode(), false);
    } finally {
      assistantDb.close();
    }
  });

  it("từ chối scope key rỗng/khoảng trắng để tránh ghi đè hoặc đọc nhầm global default", () => {
    const { assistantDb, store } = createTestStore();
    try {
      store.setMode("full");
      assert.equal(store.getMode("   "), "ask");
      assert.throws(() => store.setMode("auto", "   "), /Scope key không hợp lệ/);
      assert.equal(store.resetMode("   "), false);
      assert.equal(store.getMode(), "full");
    } finally {
      assistantDb.close();
    }
  });

  it("từ chối mode không hợp lệ khi setMode và fallback về 'ask' nếu dữ liệu DB bị hỏng", () => {
    const { assistantDb, store } = createTestStore();
    try {
      assert.throws(() => store.setMode("yolo"), /Chế độ duyệt không hợp lệ/);
      assert.equal(isApprovalMode("auto"), true);
      assert.equal(isApprovalMode("invalid"), false);
      assert.equal(parseApprovalMode("FULL"), "full");
      assert.equal(parseApprovalMode("something_else"), "ask");

      assistantDb.db
        .prepare(
          "INSERT INTO telegram_state (state_key, value, updated_at) VALUES (?, ?, ?)",
        )
        .run("approval_mode:scope:corrupt", "unsafe_mode", new Date().toISOString());

      assert.equal(store.getMode("corrupt"), "ask");
    } finally {
      assistantDb.close();
    }
  });
});
