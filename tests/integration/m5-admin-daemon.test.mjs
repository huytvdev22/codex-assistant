import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { resolveAssistantPaths } from "../../dist/config/paths.js";
import { AssistantDaemon } from "../../dist/daemon.js";

test("M5: AdminServer + AssistantDaemon phục vụ /api/status và chặn gửi tệp nhạy cảm qua internal MCP IPC", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-assistant-m5-"));
  const homeDir = path.join(root, "home");
  fs.mkdirSync(path.join(homeDir, ".ssh"), { recursive: true });
  fs.writeFileSync(path.join(homeDir, ".ssh", "id_rsa"), "SECRET_KEY", "utf8");
  fs.mkdirSync(path.join(homeDir, ".codex-m365-copilot"), { recursive: true });
  fs.writeFileSync(
    path.join(homeDir, ".codex-m365-copilot", "catalog.json"),
    JSON.stringify({ models: [{ slug: "gemini/gemini-2.5-flash", display_name: "Gemini" }] }),
    "utf8",
  );

  const paths = resolveAssistantPaths({
    homeDir,
    dataDir: path.join(homeDir, ".codex-assistant"),
    workspaceDir: path.join(homeDir, "CodexAssistant"),
  });

  const daemon = new AssistantDaemon(paths);
  daemon.settingsStore.update({
    webUi: { host: "127.0.0.1", port: 18921 },
  });

  try {
    await daemon.adminServer.start();
    const baseUrl = daemon.adminServer.getPublicUrl();

    const statusRes = await fetch(`${baseUrl}/api/status`);
    assert.equal(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.ok, true);
    assert.equal(statusJson.effectiveModel, "gemini/gemini-2.5-flash");

    // Gọi internal MCP IPC không có token -> bị từ chối 401.
    const unauth = await fetch(`${baseUrl}/internal/mcp/send-attachment`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "document", threadToken: "x", path: "/tmp/a" }),
    });
    assert.equal(unauth.status, 401);

    // Gọi internal MCP IPC có secret nhưng threadToken không có active turn -> bị từ chối 403.
    const noTurn = await fetch(`${baseUrl}/internal/mcp/send-attachment`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${daemon.adminServer.getInternalSecret()}`,
      },
      body: JSON.stringify({
        kind: "document",
        threadToken: "thd_not_active",
        path: path.join(homeDir, ".ssh", "id_rsa"),
      }),
    });
    assert.equal(noTurn.status, 403);
  } finally {
    await daemon.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
