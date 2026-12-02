import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CodexAppServerClient } from "../../dist/codex/codex-app-server-client.js";
import { TIERED_APPROVAL_POLICY } from "../../dist/codex/turn-queue-manager.js";
import { CodexHomeSynchronizer } from "../../dist/config/codex-home-sync.js";
import { resolveAssistantPaths } from "../../dist/config/paths.js";
import { SettingsStore } from "../../dist/config/settings-store.js";

test("Live handshake: CodexAppServerClient kết nối thật tới codex app-server 0.171.0 bằng CODEX_HOME tách biệt", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-assistant-live-"));
  const homeDir = path.join(root, "home");
  const realCatalog = path.join(os.homedir(), ".codex-m365-copilot", "catalog.json");
  fs.mkdirSync(path.join(homeDir, ".codex-m365-copilot"), { recursive: true });
  if (fs.existsSync(realCatalog)) {
    fs.copyFileSync(realCatalog, path.join(homeDir, ".codex-m365-copilot", "catalog.json"));
  } else {
    fs.writeFileSync(
      path.join(homeDir, ".codex-m365-copilot", "catalog.json"),
      JSON.stringify({
        models: [
          {
            slug: "gemini/gemini-2.5-flash",
            display_name: "Gemini Flash",
            description: "Fast",
            base_instructions:
              "You are Codex, a coding assistant. Answer the user's questions and help them solve tasks.",
            default_reasoning_level: "low",
            supported_reasoning_levels: [{ effort: "low", description: "Quick" }],
            default_reasoning_summary: "none",
            support_verbosity: true,
            default_verbosity: "low",
            shell_type: "unified_exec",
            visibility: "list",
            supported_in_api: true,
            priority: 10,
            input_modalities: ["text", "image"],
            context_window: 100000,
            truncation_policy: { mode: "tokens", limit: 10000 },
            experimental_supported_tools: [],
            supports_reasoning_summaries: false,
            supports_parallel_tool_calls: false,
          },
        ],
      }),
      "utf8",
    );
  }

  const paths = resolveAssistantPaths({
    homeDir,
    dataDir: path.join(homeDir, ".codex-assistant"),
    workspaceDir: path.join(homeDir, "CodexAssistant"),
  });
  fs.mkdirSync(paths.workspaceDir, { recursive: true });

  const settingsStore = new SettingsStore(paths);
  const syncer = new CodexHomeSynchronizer(
    paths,
    path.resolve("dist/mcp/assistant-telegram-mcp.js"),
    () => "http://127.0.0.1:17920/internal/mcp",
    () => "test-secret",
  );
  syncer.sync(settingsStore.getInternal());

  const client = new CodexAppServerClient({
    codexHomeDir: paths.codexHomeDir,
  });

  try {
    await client.ensureStarted();
    const st = client.getStatus();
    assert.equal(st.running, true);
    assert.equal(st.initialized, true);

    const started = await client.startThread({
      model: "gemini/gemini-2.5-flash",
      cwd: paths.workspaceDir,
      approvalPolicy: TIERED_APPROVAL_POLICY,
      sandbox: "workspace-write",
      developerInstructions: "Test handshake",
    });
    assert.ok(started.threadId.length > 0);
  } finally {
    await client.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
