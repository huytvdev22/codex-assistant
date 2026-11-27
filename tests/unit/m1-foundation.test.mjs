import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CodexHomeSynchronizer } from "../../dist/config/codex-home-sync.js";
import { resolveAssistantPaths } from "../../dist/config/paths.js";
import { SettingsStore } from "../../dist/config/settings-store.js";
import { ApprovalStore } from "../../dist/db/approval-store.js";
import { AuditStore } from "../../dist/db/audit-store.js";
import { AssistantDatabase } from "../../dist/db/database.js";
import { TelegramStateStore } from "../../dist/db/telegram-state-store.js";
import { ThreadStore } from "../../dist/db/thread-store.js";
import { MemoryLoader } from "../../dist/memory/memory-loader.js";
import { PathPolicy } from "../../dist/security/path-policy.js";

function createTempEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-assistant-m1-"));
  const homeDir = path.join(root, "home");
  fs.mkdirSync(path.join(homeDir, ".ssh"), { recursive: true });
  fs.writeFileSync(path.join(homeDir, ".ssh", "id_rsa"), "PRIVATE-KEY", "utf8");
  fs.mkdirSync(path.join(homeDir, "Documents"), { recursive: true });
  fs.mkdirSync(path.join(homeDir, ".codex"), { recursive: true });
  fs.writeFileSync(
    path.join(homeDir, ".codex", "auth.json"),
    JSON.stringify({ OPENAI_API_KEY: "test-key" }),
    "utf8",
  );
  fs.mkdirSync(path.join(homeDir, ".codex-m365-copilot"), { recursive: true });
  fs.writeFileSync(
    path.join(homeDir, ".codex-m365-copilot", "catalog.json"),
    JSON.stringify({
      models: [
        { slug: "m365-copilot", display_name: "M365 Copilot", description: "Work" },
        { slug: "gemini/gemini-2.5-flash", display_name: "Gemini Flash", description: "Fast" },
      ],
    }),
    "utf8",
  );

  const paths = resolveAssistantPaths({
    homeDir,
    dataDir: path.join(homeDir, ".codex-assistant"),
    workspaceDir: path.join(homeDir, "CodexAssistant"),
  });

  return { root, homeDir, paths };
}

test("PathPolicy phân tầng workspace/allowed_root và chặn symlink/secret", () => {
  const { root, homeDir, paths } = createTempEnv();
  try {
    const memory = new MemoryLoader(paths);
    memory.ensureWorkspaceScaffold();

    const docFile = path.join(homeDir, "Documents", "bao-cao.txt");
    fs.writeFileSync(docFile, "ok", "utf8");

    const wsFile = path.join(paths.outputsDir, "summary.md");
    fs.writeFileSync(wsFile, "# hi", "utf8");

    const envFile = path.join(paths.workspaceDir, ".env.local");
    fs.writeFileSync(envFile, "SECRET=1", "utf8");

    const symlinkToSsh = path.join(paths.workspaceDir, "evil-link");
    fs.symlinkSync(path.join(homeDir, ".ssh", "id_rsa"), symlinkToSsh);

    const policy = new PathPolicy(paths, () => [path.join(homeDir, "Documents")]);

    const wsRes = policy.checkTelegramSend(wsFile);
    assert.equal(wsRes.allowed, true);
    assert.equal(wsRes.tier, "workspace");

    const docRes = policy.checkTelegramSend(docFile);
    assert.equal(docRes.allowed, true);
    assert.equal(docRes.tier, "allowed_root");

    const envRes = policy.checkTelegramSend(envFile);
    assert.equal(envRes.allowed, false);
    assert.equal(envRes.tier, "denied");

    const symRes = policy.checkTelegramSend(symlinkToSsh);
    assert.equal(symRes.allowed, false);
    assert.equal(symRes.tier, "denied");

    const outsideRes = policy.checkPath(path.join(homeDir, "RandomOtherDir", "a.txt"));
    assert.equal(outsideRes.allowed, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("SQLite stores: ThreadStore, ApprovalStore claim nguyên tử, TelegramStateStore & AuditStore", () => {
  const { root, paths } = createTempEnv();
  try {
    const database = new AssistantDatabase(paths.databasePath);
    const threads = new ThreadStore(database.db);
    const approvals = new ApprovalStore(database.db);
    const tgState = new TelegramStateStore(database.db);
    const audits = new AuditStore(database.db);

    const t1 = threads.getOrCreate("1001", 42, "Chủ đề Podcast");
    const t2 = threads.getOrCreate("1001", 42);
    assert.equal(t1.threadKey, "1001:topic:42");
    assert.equal(t1.threadToken, t2.threadToken);
    assert.equal(threads.getByToken(t1.threadToken)?.threadKey, t1.threadKey);

    const apr = approvals.create({
      rpcRequestId: 7,
      method: "item/commandExecution/requestApproval",
      threadKey: t1.threadKey,
      chatId: "1001",
      topicId: 42,
      summaryHtml: "Run test",
    });

    const c1 = approvals.claimForProcessing(apr.approvalToken);
    const c2 = approvals.claimForProcessing(apr.approvalToken);
    assert.equal(c1.claimed, true);
    assert.equal(c2.claimed, false);

    approvals.markResolved(apr.approvalToken, "Đã duyệt");
    assert.equal(approvals.getByToken(apr.approvalToken)?.status, "resolved");

    tgState.setLastUpdateOffset(999);
    assert.equal(tgState.getLastUpdateOffset(), 999);

    audits.log({ kind: "test", threadKey: t1.threadKey, summary: "Kiểm tra log" });
    assert.equal(audits.listRecent(10).length, 1);

    database.close();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CodexHomeSynchronizer tách CODEX_HOME và lọc mặc định m365-copilot", () => {
  const { root, paths } = createTempEnv();
  try {
    const settingsStore = new SettingsStore(paths);
    const syncer = new CodexHomeSynchronizer(
      paths,
      "/tmp/fake-mcp.js",
      () => "http://127.0.0.1:17920/internal/mcp",
      () => "secret-xyz",
    );

    const hiddenCatalog = syncer.readGatewayCatalog(false);
    assert.equal(hiddenCatalog.some((m) => m.slug === "m365-copilot"), false);
    assert.equal(hiddenCatalog[0]?.slug, "gemini/gemini-2.5-flash");

    const { effectiveModel, configTomlPath } = syncer.sync(settingsStore.getInternal());
    assert.equal(effectiveModel, "gemini/gemini-2.5-flash");
    const toml = fs.readFileSync(configTomlPath, "utf8");
    assert.match(toml, /openai_base_url = "http:\/\/127\.0\.0\.1:17841\/clients\/assistant\/v1"/);
    assert.match(toml, /\[mcp_servers\.assistant_telegram\]/);
    assert.equal(fs.existsSync(path.join(paths.codexHomeDir, "auth.json")), true);
    assert.equal(fs.existsSync(path.join(paths.codexHomeDir, "rules", "assistant.rules")), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CodexHomeSynchronizer quản lý kho skills riêng (workspace > extraDirs > host) và dọn symlink cũ", () => {
  const { root, homeDir, paths } = createTempEnv();
  try {
    const writeSkill = (baseDir, name, desc) => {
      const dir = path.join(baseDir, name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${desc}\n---\nBody`, "utf8");
      return dir;
    };

    // Host skills: gemini-image (kế thừa mặc định) + dev-only (KHÔNG kế thừa)
    writeSkill(paths.hostCodexSkillsDir, "gemini-image", "Host Gemini Image");
    writeSkill(paths.hostCodexSkillsDir, "dev-only", "Chỉ dùng cho VS Code");

    // Workspace skill riêng của Trợ lý
    const wsSkillDir = writeSkill(paths.assistantSkillsDir, "bao-cao-ngay", "Tổng hợp báo cáo ngày");

    // Extra dir skill
    const extraRoot = path.join(homeDir, "ExtraSkills");
    writeSkill(extraRoot, "ghi-chu-hop", "Tóm tắt biên bản họp");

    const settingsStore = new SettingsStore(paths);
    settingsStore.update({
      skills: {
        extraDirs: [extraRoot],
      },
    });

    const syncer = new CodexHomeSynchronizer(
      paths,
      "/tmp/fake-mcp.js",
      () => "http://127.0.0.1:17920/internal/mcp",
      () => "secret-xyz",
    );

    // Tạo sẵn một symlink rác để xác nhận sync() sẽ dọn sạch
    const localSkillsDir = path.join(paths.codexHomeDir, "skills");
    fs.mkdirSync(localSkillsDir, { recursive: true });
    fs.symlinkSync(wsSkillDir, path.join(localSkillsDir, "stale-old-skill"), "dir");

    syncer.sync(settingsStore.getInternal());

    const managed = syncer.listManagedSkills(settingsStore.getInternal());
    assert.deepEqual(
      managed.map((s) => `${s.name}:${s.source}:${s.enabled}`),
      [
        "bao-cao-ngay:workspace:true",
        "gemini-image:host:true",
        "ghi-chu-hop:extra:true",
      ],
    );
    assert.equal(fs.existsSync(path.join(localSkillsDir, "bao-cao-ngay")), true);
    assert.equal(fs.existsSync(path.join(localSkillsDir, "gemini-image")), true);
    assert.equal(fs.existsSync(path.join(localSkillsDir, "ghi-chu-hop")), true);
    assert.equal(fs.existsSync(path.join(localSkillsDir, "dev-only")), false);
    assert.equal(fs.existsSync(path.join(localSkillsDir, "stale-old-skill")), false);

    // Tắt 1 skill bằng disabledSkills -> symlink phải bị gỡ
    settingsStore.update({ skills: { disabledSkills: ["ghi-chu-hop"] } });
    syncer.sync(settingsStore.getInternal());
    assert.equal(fs.existsSync(path.join(localSkillsDir, "ghi-chu-hop")), false);

    // MemoryLoader nén denylist, bỏ notes.md rỗng mặc định và nhắc tool_search("assistant_telegram")
    const memory = new MemoryLoader(paths);
    const devInstructions = memory.buildDeveloperInstructions({
      threadToken: "tok-123",
      allowedRoots: [path.join(homeDir, "Documents")],
      hardDenylistSummary: ["~/.ssh", "~/.aws"],
    });
    assert.match(devInstructions, /tool_search/);
    assert.match(devInstructions, /assistant_telegram/);
    assert.match(devInstructions, /~\/\.ssh, ~\/\.aws/);
    assert.doesNotMatch(devInstructions, /# Ghi chú dài hạn/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
