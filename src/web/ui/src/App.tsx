import React, { useCallback, useEffect, useState } from "react";
import {
  Activity,
  Bot,
  Eye,
  EyeOff,
  FolderLock,
  Plug,
  RefreshCw,
  ScrollText,
  ShieldAlert,
} from "lucide-react";
import styles from "./App.module.css";

type TabId = "overview" | "telegram" | "security" | "mcp-memory" | "audit";

interface PublicSettings {
  telegram: {
    hasBotToken: boolean;
    botTokenMasked: string;
    botUsername: string;
    allowedChatId: string;
    allowedUserId: string;
    maxReplayAgeSec: number;
  };
  gateway: {
    baseUrl: string;
    allowM365Copilot: boolean;
    defaultModel: string;
    reasoningEffort: "low" | "medium" | "high";
    healthPollIntervalSec: number;
    limitWarnThresholdPercent: number;
  };
  security: {
    allowedRoots: string[];
    autoApproveMcpServers: string[];
  };
  mcp: {
    servers: Array<{
      id: string;
      name: string;
      description: string;
      enabled: boolean;
      preset: boolean;
      command: string;
      args: string[];
    }>;
  };
  skills: {
    inheritHostCodexSkills: boolean;
    inheritedHostSkillNames: string[];
    disabledSkills: string[];
    extraDirs: string[];
  };
}

interface SkillsApiPayload {
  workspaceSkillsDir: string;
  hostCodexSkillsDir: string;
  skills: Array<{
    name: string;
    description: string;
    source: "workspace" | "extra" | "host";
    sourceDir: string;
    skillDir: string;
    enabled: boolean;
  }>;
  hostSkills: Array<{
    name: string;
    description: string;
    skillDir: string;
  }>;
}

interface StatusPayload {
  daemon: {
    pid: number;
    uptimeSec: number;
    workspaceDir: string;
    codexHomeDir: string;
    adminUrl: string;
  };
  telegram: {
    state: "stopped" | "listening" | "error";
    lastPollAt: string | null;
    lastError: string | null;
  };
  codex: {
    running: boolean;
    initialized: boolean;
    pid: number | null;
    lastError: string | null;
  };
  activeTurns: Array<{
    threadKey: string;
    model: string;
    provider: string;
    statusLine: string;
  }>;
  pendingApprovals: number;
  gateway: {
    checkedAt: string | null;
    online: boolean;
    version: string | null;
    activeHttpTurns: number;
    activeBrowserTurns: number;
    error: string | null;
    profileIssues: Array<{ providerId: string; profileName: string; status: string }>;
    limitWarnings: Array<{ providerId: string; profileName: string; usedPercent: number }>;
  };
  models: Array<{ slug: string; displayName: string; provider: string }>;
  effectiveModel: string;
  hardDenylist: string[];
}

interface MemoryFiles {
  profile: string;
  preferences: string;
  notes: string;
}

interface AuditEntry {
  id: number;
  kind: string;
  threadKey: string | null;
  actor: string;
  summary: string;
  createdAt: string;
}

const TABS: Array<{ id: TabId; label: string; icon: React.ReactNode }> = [
  { id: "overview", label: "Tổng quan", icon: <Activity size={16} /> },
  { id: "telegram", label: "Telegram & AI", icon: <Bot size={16} /> },
  { id: "security", label: "Thư mục & Quyền", icon: <FolderLock size={16} /> },
  { id: "mcp-memory", label: "MCP, Skills & Bộ nhớ", icon: <Plug size={16} /> },
  { id: "audit", label: "Nhật ký kiểm toán", icon: <ScrollText size={16} /> },
];

export const App: React.FC = () => {
  const [activeTab, setActiveTab] = useState<TabId>("overview");
  const [status, setStatus] = useState<StatusPayload | null>(null);
  const [settings, setSettings] = useState<PublicSettings | null>(null);
  const [memory, setMemory] = useState<MemoryFiles>({
    profile: "",
    preferences: "",
    notes: "",
  });
  const [auditLogs, setAuditLogs] = useState<AuditEntry[]>([]);
  const [skillsInfo, setSkillsInfo] = useState<SkillsApiPayload | null>(null);
  const [newSkillDirInput, setNewSkillDirInput] = useState("");
  const [notice, setNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const [botTokenInput, setBotTokenInput] = useState("");
  const [showToken, setShowToken] = useState(false);
  const [isPairing, setIsPairing] = useState(false);
  const [newRootInput, setNewRootInput] = useState("");
  const [customMcpId, setCustomMcpId] = useState("");
  const [customMcpCmd, setCustomMcpCmd] = useState("");
  const [customMcpArgs, setCustomMcpArgs] = useState("");
  const [saving, setSaving] = useState(false);

  const loadAll = useCallback(async () => {
    try {
      const [stRes, cfgRes, memRes, audRes, skRes] = await Promise.all([
        fetch("/api/status").then((r) => r.json()),
        fetch("/api/settings").then((r) => r.json()),
        fetch("/api/memory").then((r) => r.json()),
        fetch("/api/audit?limit=80").then((r) => r.json()),
        fetch("/api/skills").then((r) => r.json()),
      ]);
      if (stRes.ok) setStatus(stRes);
      if (cfgRes.ok) setSettings(cfgRes.settings);
      if (memRes.ok) setMemory(memRes.memory);
      if (audRes.ok) setAuditLogs(audRes.logs || []);
      if (skRes.ok) setSkillsInfo(skRes);
    } catch (err) {
      setNotice({
        kind: "err",
        text: `Không thể tải dữ liệu từ Daemon: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }, []);

  useEffect(() => {
    void loadAll();
    const timer = setInterval(() => void loadAll(), 10000);
    return () => clearInterval(timer);
  }, [loadAll]);

  const saveSettingsPatch = useCallback(
    async (patch: Record<string, unknown>, okMessage = "Đã lưu cấu hình.") => {
      setSaving(true);
      try {
        const res = await fetch("/api/settings", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(patch),
        });
        const data = await res.json();
        if (!res.ok || !data.ok) {
          throw new Error(data.error || "Lưu cấu hình thất bại.");
        }
        setSettings(data.settings);
        setNotice({ kind: "ok", text: okMessage });
        await loadAll();
      } catch (err) {
        setNotice({
          kind: "err",
          text: err instanceof Error ? err.message : String(err),
        });
      } finally {
        setSaving(false);
      }
    },
    [loadAll],
  );

  const handleTelegramSubmit = useCallback(
    async (e: React.FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      if (!settings) return;
      await saveSettingsPatch(
        {
          telegram: {
            ...(botTokenInput.trim() ? { botToken: botTokenInput.trim() } : {}),
            allowedChatId: settings.telegram.allowedChatId,
            allowedUserId: settings.telegram.allowedUserId,
            maxReplayAgeSec: settings.telegram.maxReplayAgeSec,
          },
          gateway: {
            baseUrl: settings.gateway.baseUrl,
            allowM365Copilot: settings.gateway.allowM365Copilot,
            defaultModel: settings.gateway.defaultModel,
            reasoningEffort: settings.gateway.reasoningEffort,
          },
        },
        "Đã lưu cấu hình Telegram & AI Gateway.",
      );
      setBotTokenInput("");
    },
    [botTokenInput, saveSettingsPatch, settings],
  );

  const handlePairClick = useCallback(async () => {
    setIsPairing(true);
    setNotice({
      kind: "ok",
      text: "Đang chờ 60 giây: Hãy nhắn /start vào bot trên Telegram (hoặc vào Topic trong Private Group)...",
    });
    try {
      const res = await fetch("/api/telegram/pair", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ botToken: botTokenInput.trim() }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || "Ghép nối thất bại.");
      }
      setSettings(data.settings);
      setBotTokenInput("");
      setNotice({
        kind: "ok",
        text: `Ghép nối thành công với ${data.pair.displayName} (Chat ID: ${data.pair.chatId}).`,
      });
      await loadAll();
    } catch (err) {
      setNotice({
        kind: "err",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setIsPairing(false);
    }
  }, [botTokenInput, loadAll]);

  const handleAddRoot = useCallback(
    async (e: React.FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      if (!settings || !newRootInput.trim()) return;
      const nextRoots = Array.from(
        new Set([...settings.security.allowedRoots, newRootInput.trim()]),
      );
      await saveSettingsPatch(
        { security: { allowedRoots: nextRoots } },
        "Đã thêm thư mục vào Allowed Roots.",
      );
      setNewRootInput("");
    },
    [newRootInput, saveSettingsPatch, settings],
  );

  const handleRemoveRoot = useCallback(
    async (target: string) => {
      if (!settings) return;
      const nextRoots = settings.security.allowedRoots.filter((r) => r !== target);
      await saveSettingsPatch(
        { security: { allowedRoots: nextRoots } },
        "Đã gỡ thư mục khỏi Allowed Roots.",
      );
    },
    [saveSettingsPatch, settings],
  );

  const handleToggleMcp = useCallback(
    async (id: string, enabled: boolean) => {
      if (!settings) return;
      const nextServers = settings.mcp.servers.map((srv) =>
        srv.id === id ? { ...srv, enabled } : srv,
      );
      await saveSettingsPatch(
        { mcp: { servers: nextServers } },
        `Đã ${enabled ? "bật" : "tắt"} MCP "${id}".`,
      );
    },
    [saveSettingsPatch, settings],
  );

  const handleToggleMcpAutoApprove = useCallback(
    async (serverId: string, allow: boolean) => {
      if (!settings) return;
      const current = settings.security.autoApproveMcpServers ?? ["assistant_telegram"];
      const next = allow
        ? Array.from(new Set([...current, serverId]))
        : current.filter((id) => id !== serverId);
      await saveSettingsPatch(
        { security: { autoApproveMcpServers: next } },
        `Đã ${allow ? "bật" : "tắt"} tự duyệt MCP "${serverId}" ở chế độ auto/full.`,
      );
    },
    [saveSettingsPatch, settings],
  );

  const handleAddCustomMcp = useCallback(
    async (e: React.FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      if (!settings || !customMcpId.trim() || !customMcpCmd.trim()) return;
      const args = customMcpArgs
        .split(/\s+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const nextServers = [
        ...settings.mcp.servers,
        {
          id: customMcpId.trim(),
          name: customMcpId.trim(),
          description: "MCP Server tùy chỉnh",
          enabled: true,
          preset: false,
          command: customMcpCmd.trim(),
          args,
        },
      ];
      await saveSettingsPatch(
        { mcp: { servers: nextServers } },
        `Đã thêm và bật MCP "${customMcpId.trim()}".`,
      );
      setCustomMcpId("");
      setCustomMcpCmd("");
      setCustomMcpArgs("");
    },
    [customMcpArgs, customMcpCmd, customMcpId, saveSettingsPatch, settings],
  );

  const handleAddSkillExtraDir = useCallback(
    async (e: React.FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      if (!settings || !newSkillDirInput.trim()) return;
      const nextDirs = Array.from(
        new Set([...settings.skills.extraDirs, newSkillDirInput.trim()]),
      );
      await saveSettingsPatch(
        { skills: { extraDirs: nextDirs } },
        "Đã thêm thư mục Skills mở rộng.",
      );
      setNewSkillDirInput("");
    },
    [newSkillDirInput, saveSettingsPatch, settings],
  );

  const handleRemoveSkillExtraDir = useCallback(
    async (target: string) => {
      if (!settings) return;
      const nextDirs = settings.skills.extraDirs.filter((d) => d !== target);
      await saveSettingsPatch(
        { skills: { extraDirs: nextDirs } },
        "Đã gỡ thư mục Skills mở rộng.",
      );
    },
    [saveSettingsPatch, settings],
  );

  const handleToggleSkillEnabled = useCallback(
    async (skillName: string, nextEnabled: boolean) => {
      if (!settings) return;
      const disabled = new Set(settings.skills.disabledSkills);
      if (nextEnabled) {
        disabled.delete(skillName);
      } else {
        disabled.add(skillName);
      }
      await saveSettingsPatch(
        { skills: { disabledSkills: Array.from(disabled) } },
        `Đã ${nextEnabled ? "bật" : "tắt"} skill "${skillName}".`,
      );
    },
    [saveSettingsPatch, settings],
  );

  const handleToggleHostSkillInherit = useCallback(
    async (skillName: string, checked: boolean) => {
      if (!settings) return;
      const inherited = new Set(settings.skills.inheritedHostSkillNames);
      if (checked) {
        inherited.add(skillName);
      } else {
        inherited.delete(skillName);
      }
      await saveSettingsPatch(
        { skills: { inheritedHostSkillNames: Array.from(inherited) } },
        `Đã ${checked ? "bật" : "tắt"} kế thừa host skill "${skillName}".`,
      );
    },
    [saveSettingsPatch, settings],
  );

  const handleSaveMemory = useCallback(
    async (name: "profile" | "preferences" | "notes") => {
      setSaving(true);
      try {
        const res = await fetch(`/api/memory/${name}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ content: memory[name] }),
        });
        const data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || "Lưu bộ nhớ thất bại.");
        setMemory(data.memory);
        setNotice({ kind: "ok", text: `Đã lưu tệp ${name}.md.` });
      } catch (err) {
        setNotice({ kind: "err", text: err instanceof Error ? err.message : String(err) });
      } finally {
        setSaving(false);
      }
    },
    [memory],
  );

  return (
    <div className={styles.shell}>
      <header className={styles.header}>
        <div className={styles.titleGroup}>
          <h1>Codex Personal Assistant</h1>
          <p className={styles.subtitle}>
            Trợ lý AI cục bộ điều khiển qua Telegram · Loopback Admin UI
          </p>
        </div>
        <button type="button" className={styles.btn} onClick={() => void loadAll()}>
          <RefreshCw size={15} /> Làm mới
        </button>
      </header>

      {notice && (
        <div
          role="status"
          aria-live="polite"
          className={`${styles.statusToast} ${
            notice.kind === "ok" ? styles.statusToastOk : styles.statusToastErr
          }`}
        >
          {notice.text}
        </div>
      )}

      <div role="tablist" aria-label="Bảng điều khiển trợ lý" className={styles.tablist}>
        {TABS.map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            id={`tab-${tab.id}`}
            aria-selected={activeTab === tab.id}
            className={styles.tabBtn}
            onClick={() => setActiveTab(tab.id)}
          >
            {tab.icon}
            <span>{tab.label}</span>
          </button>
        ))}
      </div>

      {/* Tab 1: Tổng quan */}
      <div
        role="tabpanel"
        aria-labelledby="tab-overview"
        hidden={activeTab !== "overview"}
      >
        <div className={styles.panelInner}>
          <div className={styles.gridCards}>
            <div className={styles.card}>
              <h3>Telegram Long Polling</h3>
              <span
                className={`${styles.badge} ${
                  status?.telegram.state === "listening"
                    ? styles.badgeOk
                    : status?.telegram.state === "error"
                      ? styles.badgeErr
                      : styles.badgeWarn
                }`}
              >
                {status?.telegram.state || "loading"}
              </span>
              <p className={styles.muted}>
                {status?.telegram.lastError ||
                  (status?.telegram.lastPollAt
                    ? `Poll gần nhất: ${new Date(status.telegram.lastPollAt).toLocaleTimeString("vi-VN")}`
                    : "Chưa kết nối")}
              </p>
            </div>

            <div className={styles.card}>
              <h3>Codex App-Server</h3>
              <span
                className={`${styles.badge} ${
                  status?.codex.running ? styles.badgeOk : styles.badgeWarn
                }`}
              >
                {status?.codex.running ? `Đang chạy (PID ${status.codex.pid})` : "Chờ lượt đầu tiên"}
              </span>
              <p className={styles.muted}>
                Model hiệu lực: <code>{status?.effectiveModel || "..."}</code>
              </p>
            </div>

            <div className={styles.card}>
              <h3>Gateway codex-chatgpt-web</h3>
              <span
                className={`${styles.badge} ${
                  status?.gateway.online ? styles.badgeOk : styles.badgeErr
                }`}
              >
                {status?.gateway.online
                  ? `Online v${status.gateway.version || ""}`
                  : "Offline"}
              </span>
              <p className={styles.muted}>
                {status?.gateway.online
                  ? `HTTP turns: ${status.gateway.activeHttpTurns} · Browser turns: ${status.gateway.activeBrowserTurns}`
                  : status?.gateway.error || "Chưa kết nối"}
              </p>
            </div>

            <div className={styles.card}>
              <h3>Hoạt động hiện tại</h3>
              <span className={styles.badge}>
                Đang chạy: {status?.activeTurns.length ?? 0} · Chờ duyệt:{" "}
                {status?.pendingApprovals ?? 0}
              </span>
              <p className={styles.mono}>{status?.daemon.workspaceDir}</p>
            </div>
          </div>

          {status && (status.gateway.profileIssues.length > 0 || status.gateway.limitWarnings.length > 0) && (
            <div className={styles.card}>
              <h3>Cảnh báo Gateway</h3>
              <div className={styles.list}>
                {status.gateway.profileIssues.map((iss, idx) => (
                  <div key={idx} className={styles.listItem}>
                    <span>
                      <ShieldAlert size={15} /> {iss.providerId} ({iss.profileName})
                    </span>
                    <span className={`${styles.badge} ${styles.badgeErr}`}>{iss.status}</span>
                  </div>
                ))}
                {status.gateway.limitWarnings.map((warn, idx) => (
                  <div key={idx} className={styles.listItem}>
                    <span>
                      {warn.providerId} ({warn.profileName})
                    </span>
                    <span className={`${styles.badge} ${styles.badgeWarn}`}>
                      Đã dùng {warn.usedPercent}%
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Tab 2: Telegram & AI */}
      <div
        role="tabpanel"
        aria-labelledby="tab-telegram"
        hidden={activeTab !== "telegram"}
      >
        {settings && (
          <form onSubmit={(e) => void handleTelegramSubmit(e)} className={styles.panelInner}>
            <div className={styles.card}>
              <h2>Kết nối Telegram Bot</h2>
              <div className={styles.field}>
                <label htmlFor="tg-token">
                  Bot Token{" "}
                  {settings.telegram.hasBotToken
                    ? `(đã lưu: ${settings.telegram.botTokenMasked})`
                    : "(chưa cấu hình)"}
                </label>
                <div className={styles.fieldRow}>
                  <input
                    id="tg-token"
                    type={showToken ? "text" : "password"}
                    className={styles.input}
                    value={botTokenInput}
                    onChange={(e) => setBotTokenInput(e.target.value)}
                    placeholder="Dán token mới từ @BotFather nếu muốn thay đổi..."
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                  />
                  <button
                    type="button"
                    className={styles.btn}
                    aria-pressed={showToken}
                    aria-label={showToken ? "Ẩn token" : "Hiện token"}
                    onClick={() => setShowToken((v) => !v)}
                  >
                    {showToken ? <EyeOff size={16} /> : <Eye size={16} />}
                  </button>
                  <button
                    type="button"
                    className={styles.btn}
                    disabled={isPairing}
                    onClick={() => void handlePairClick()}
                  >
                    {isPairing ? "Đang chờ /start..." : "Ghép nối nhanh (60s)"}
                  </button>
                </div>
              </div>

              <div className={styles.gridCards}>
                <div className={styles.field}>
                  <label htmlFor="tg-chat-id">Allowed Chat ID</label>
                  <input
                    id="tg-chat-id"
                    type="text"
                    className={styles.input}
                    value={settings.telegram.allowedChatId}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        telegram: { ...settings.telegram, allowedChatId: e.target.value },
                      })
                    }
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                  />
                </div>
                <div className={styles.field}>
                  <label htmlFor="tg-user-id">Allowed User ID</label>
                  <input
                    id="tg-user-id"
                    type="text"
                    className={styles.input}
                    value={settings.telegram.allowedUserId}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        telegram: { ...settings.telegram, allowedUserId: e.target.value },
                      })
                    }
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                  />
                </div>
              </div>
            </div>

            <div className={styles.card}>
              <h2>Cấu hình Model & Gateway</h2>
              <div className={styles.gridCards}>
                <div className={styles.field}>
                  <label htmlFor="gw-url">codex-chatgpt-web URL</label>
                  <input
                    id="gw-url"
                    type="url"
                    className={styles.input}
                    value={settings.gateway.baseUrl}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        gateway: { ...settings.gateway, baseUrl: e.target.value },
                      })
                    }
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                  />
                </div>
                <div className={styles.field}>
                  <label htmlFor="gw-model">Model mặc định</label>
                  <select
                    id="gw-model"
                    className={styles.select}
                    value={settings.gateway.defaultModel}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        gateway: { ...settings.gateway, defaultModel: e.target.value },
                      })
                    }
                  >
                    <option value="">Tự động chọn model khả dụng đầu tiên</option>
                    {(status?.models ?? []).map((m) => (
                      <option key={m.slug} value={m.slug}>
                        {m.displayName} ({m.slug})
                      </option>
                    ))}
                  </select>
                </div>
                <div className={styles.field}>
                  <label htmlFor="gw-reasoning">Mức thinking mặc định</label>
                  <select
                    id="gw-reasoning"
                    className={styles.select}
                    value={settings.gateway.reasoningEffort}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        gateway: {
                          ...settings.gateway,
                          reasoningEffort: e.target.value as "low" | "medium" | "high",
                        },
                      })
                    }
                  >
                    <option value="low">Thấp (low)</option>
                    <option value="medium">Trung bình (medium)</option>
                    <option value="high">Cao (high)</option>
                  </select>
                </div>
              </div>

              <div className={styles.checkRow}>
                <input
                  id="allow-m365"
                  type="checkbox"
                  checked={settings.gateway.allowM365Copilot}
                  onChange={(e) =>
                    setSettings({
                      ...settings,
                      gateway: { ...settings.gateway, allowM365Copilot: e.target.checked },
                    })
                  }
                />
                <label htmlFor="allow-m365">
                  Cho phép dùng <b>M365 Copilot</b> qua Telegram (mặc định tắt để tránh đưa dữ liệu doanh nghiệp qua mạng ngoài)
                </label>
              </div>

              <button type="submit" className={`${styles.btn} ${styles.btnPrimary}`} disabled={saving}>
                Lưu cấu hình
              </button>
            </div>
          </form>
        )}
      </div>

      {/* Tab 3: Thư mục & Quyền */}
      <div
        role="tabpanel"
        aria-labelledby="tab-security"
        hidden={activeTab !== "security"}
      >
        {settings && (
          <div className={styles.panelInner}>
            <div className={styles.card}>
              <h2>Workspace tự do & Allowed Roots</h2>
              <p className={styles.muted}>
                Thư mục gốc của Trợ lý (được ghi tự do):{" "}
                <code className={styles.mono}>{status?.daemon.workspaceDir}</code>
              </p>

              <form onSubmit={(e) => void handleAddRoot(e)} className={styles.fieldRow}>
                <input
                  type="text"
                  className={styles.input}
                  value={newRootInput}
                  onChange={(e) => setNewRootInput(e.target.value)}
                  placeholder="Ví dụ: ~/Projects hoặc /Users/huytv/Documents"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                />
                <button type="submit" className={`${styles.btn} ${styles.btnPrimary}`}>
                  Thêm Root
                </button>
              </form>

              <div className={styles.list} style={{ marginTop: 12 }}>
                {settings.security.allowedRoots.map((rootPath) => (
                  <div key={rootPath} className={styles.listItem}>
                    <span className={styles.mono}>{rootPath}</span>
                    <button
                      type="button"
                      className={styles.btn}
                      onClick={() => void handleRemoveRoot(rootPath)}
                    >
                      Gỡ
                    </button>
                  </div>
                ))}
              </div>
            </div>

            <div className={styles.card}>
              <h3>Hard Denylist (Khóa cứng bằng code, không thể vượt qua từ Telegram)</h3>
              <div className={styles.list}>
                {(status?.hardDenylist ?? []).map((item) => (
                  <div key={item} className={styles.listItem}>
                    <code className={styles.mono}>{item}</code>
                    <span className={`${styles.badge} ${styles.badgeErr}`}>Bị chặn</span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Tab 4: MCP, Skills & Bộ nhớ */}
      <div
        role="tabpanel"
        aria-labelledby="tab-mcp-memory"
        hidden={activeTab !== "mcp-memory"}
      >
        {settings && (
          <div className={styles.panelInner}>
            <div className={styles.card}>
              <h2>Kho Skills riêng của Trợ lý</h2>
              <p className={styles.muted}>
                Thư mục Skill riêng (tự động nạp mọi thư mục con có <code>SKILL.md</code>):{" "}
                <code className={styles.mono}>
                  {skillsInfo?.workspaceSkillsDir || "~/CodexAssistant/skills"}
                </code>
              </p>

              <form onSubmit={(e) => void handleAddSkillExtraDir(e)} className={styles.fieldRow}>
                <input
                  type="text"
                  className={styles.input}
                  value={newSkillDirInput}
                  onChange={(e) => setNewSkillDirInput(e.target.value)}
                  placeholder="Thêm thư mục chứa skills mở rộng (vd: ~/MyAssistantSkills)"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                />
                <button type="submit" className={`${styles.btn} ${styles.btnPrimary}`}>
                  Thêm thư mục Skill
                </button>
              </form>

              {settings.skills.extraDirs.length > 0 && (
                <div className={styles.list} style={{ marginTop: 10 }}>
                  {settings.skills.extraDirs.map((dirPath) => (
                    <div key={dirPath} className={styles.listItem}>
                      <span className={styles.mono}>{dirPath}</span>
                      <button
                        type="button"
                        className={styles.btn}
                        onClick={() => void handleRemoveSkillExtraDir(dirPath)}
                      >
                        Gỡ
                      </button>
                    </div>
                  ))}
                </div>
              )}

              <div className={styles.checkRow} style={{ marginTop: 14 }}>
                <input
                  id="inherit-skills"
                  type="checkbox"
                  checked={settings.skills.inheritHostCodexSkills}
                  onChange={(e) =>
                    void saveSettingsPatch(
                      { skills: { inheritHostCodexSkills: e.target.checked } },
                      "Đã cập nhật cấu hình kế thừa Skills.",
                    )
                  }
                />
                <label htmlFor="inherit-skills">
                  Kế thừa chọn lọc từ <code>~/.codex/skills</code> (chỉ đồng bộ các skill được đánh dấu bên dưới)
                </label>
              </div>

              {settings.skills.inheritHostCodexSkills && (skillsInfo?.hostSkills.length ?? 0) > 0 && (
                <div className={styles.list} style={{ marginTop: 8 }}>
                  {skillsInfo!.hostSkills.map((hostSkill) => {
                    const selected = settings.skills.inheritedHostSkillNames.includes(hostSkill.name);
                    return (
                      <div key={hostSkill.name} className={styles.listItem}>
                        <div>
                          <div>
                            <strong>{hostSkill.name}</strong>{" "}
                            <span className={styles.badge}>host</span>
                          </div>
                          {hostSkill.description && (
                            <div className={styles.muted}>{hostSkill.description}</div>
                          )}
                        </div>
                        <button
                          type="button"
                          className={`${styles.btn} ${selected ? styles.btnPrimary : ""}`}
                          onClick={() => void handleToggleHostSkillInherit(hostSkill.name, !selected)}
                        >
                          {selected ? "Đang kế thừa" : "Không kế thừa"}
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}

              <h3 style={{ marginTop: 16 }}>Skills đang nạp vào Trợ lý</h3>
              {(skillsInfo?.skills.length ?? 0) === 0 ? (
                <p className={styles.muted}>
                  Chưa có skill nào được nạp. Bạn có thể đặt thư mục skill vào{" "}
                  <code>{skillsInfo?.workspaceSkillsDir || "~/CodexAssistant/skills"}</code>.
                </p>
              ) : (
                <div className={styles.list}>
                  {skillsInfo!.skills.map((skill) => (
                    <div key={skill.name} className={styles.listItem}>
                      <div>
                        <div>
                          <strong>{skill.name}</strong>{" "}
                          <span className={styles.badge}>{skill.source}</span>
                        </div>
                        {skill.description && <div className={styles.muted}>{skill.description}</div>}
                        <div className={styles.mono}>{skill.skillDir}</div>
                      </div>
                      <button
                        type="button"
                        className={`${styles.btn} ${skill.enabled ? styles.btnPrimary : ""}`}
                        onClick={() => void handleToggleSkillEnabled(skill.name, !skill.enabled)}
                      >
                        {skill.enabled ? "Đang bật" : "Đang tắt"}
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className={styles.card}>
              <h2>MCP Servers</h2>
              <p className={styles.muted} style={{ marginTop: 4, marginBottom: 12 }}>
                Tự duyệt chỉ áp dụng khi <code>/approve</code> ở chế độ <code>auto</code> hoặc{" "}
                <code>full</code> (<code>ask</code> luôn hỏi); Hard Denylist vẫn bị chặn ở mọi chế độ.
              </p>

              <div className={styles.list}>
                {(() => {
                  const autoList = settings.security.autoApproveMcpServers ?? ["assistant_telegram"];
                  const tgAuto = autoList.includes("assistant_telegram");
                  return (
                    <div key="assistant_telegram" className={styles.listItem}>
                      <div>
                        <div>
                          <strong>Telegram nội bộ</strong>{" "}
                          <span className={styles.muted}>(assistant_telegram · Nội bộ)</span>
                        </div>
                        <div className={styles.muted}>
                          Gửi tin nhắn, ảnh và tệp qua Telegram nội bộ (đi qua PathPolicy).
                        </div>
                        <div className={styles.mono}>internal-ipc /internal/mcp</div>
                      </div>
                      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                        <button
                          type="button"
                          className={`${styles.btn} ${tgAuto ? styles.btnPrimary : ""}`}
                          onClick={() =>
                            void handleToggleMcpAutoApprove("assistant_telegram", !tgAuto)
                          }
                        >
                          {tgAuto ? "Tự duyệt: Bật" : "Tự duyệt: Tắt"}
                        </button>
                        <button type="button" className={`${styles.btn} ${styles.btnPrimary}`} disabled>
                          Luôn bật
                        </button>
                      </div>
                    </div>
                  );
                })()}
                {settings.mcp.servers.map((srv) => {
                  const autoList = settings.security.autoApproveMcpServers ?? ["assistant_telegram"];
                  const isAutoApproved = autoList.includes(srv.id);
                  return (
                    <div key={srv.id} className={styles.listItem}>
                      <div>
                        <div>
                          <strong>{srv.name}</strong>{" "}
                          <span className={styles.muted}>({srv.id})</span>
                        </div>
                        <div className={styles.muted}>{srv.description}</div>
                        <div className={styles.mono}>
                          {srv.command} {srv.args.join(" ")}
                        </div>
                      </div>
                      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                        <button
                          type="button"
                          className={`${styles.btn} ${isAutoApproved ? styles.btnPrimary : ""}`}
                          onClick={() => void handleToggleMcpAutoApprove(srv.id, !isAutoApproved)}
                        >
                          {isAutoApproved ? "Tự duyệt: Bật" : "Tự duyệt: Tắt"}
                        </button>
                        <button
                          type="button"
                          className={`${styles.btn} ${srv.enabled ? styles.btnPrimary : ""}`}
                          onClick={() => void handleToggleMcp(srv.id, !srv.enabled)}
                        >
                          {srv.enabled ? "Đang bật" : "Đang tắt"}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>

              <form
                onSubmit={(e) => void handleAddCustomMcp(e)}
                className={styles.gridCards}
                style={{ marginTop: 14 }}
              >
                <input
                  type="text"
                  className={styles.input}
                  value={customMcpId}
                  onChange={(e) => setCustomMcpId(e.target.value)}
                  placeholder="ID MCP mới (vd: obsidian)"
                />
                <input
                  type="text"
                  className={styles.input}
                  value={customMcpCmd}
                  onChange={(e) => setCustomMcpCmd(e.target.value)}
                  placeholder="Command (vd: npx)"
                />
                <input
                  type="text"
                  className={styles.input}
                  value={customMcpArgs}
                  onChange={(e) => setCustomMcpArgs(e.target.value)}
                  placeholder="Args cách nhau dấu cách"
                />
                <button type="submit" className={styles.btn}>
                  Thêm MCP
                </button>
              </form>
            </div>

            <div className={styles.card}>
              <h2>Bộ nhớ dài hạn Markdown (~/CodexAssistant/memory)</h2>
              {(["profile", "preferences", "notes"] as const).map((memKey) => (
                <div key={memKey} className={styles.field}>
                  <label htmlFor={`mem-${memKey}`}>{memKey}.md</label>
                  <textarea
                    id={`mem-${memKey}`}
                    className={styles.textarea}
                    value={memory[memKey]}
                    onChange={(e) => setMemory({ ...memory, [memKey]: e.target.value })}
                  />
                  <div>
                    <button
                      type="button"
                      className={styles.btn}
                      onClick={() => void handleSaveMemory(memKey)}
                    >
                      Lưu {memKey}.md
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Tab 5: Nhật ký kiểm toán */}
      <div
        role="tabpanel"
        aria-labelledby="tab-audit"
        hidden={activeTab !== "audit"}
      >
        <div className={styles.card}>
          <h2>Nhật ký kiểm toán (Audit Log)</h2>
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>Thời gian</th>
                  <th>Loại</th>
                  <th>Nguồn</th>
                  <th>Tóm tắt</th>
                </tr>
              </thead>
              <tbody>
                {auditLogs.map((log) => (
                  <tr key={log.id}>
                    <td>{new Date(log.createdAt).toLocaleString("vi-VN")}</td>
                    <td>
                      <code>{log.kind}</code>
                    </td>
                    <td>{log.actor}</td>
                    <td>{log.summary}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
};
