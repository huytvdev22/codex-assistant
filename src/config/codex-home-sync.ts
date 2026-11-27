import fs from "node:fs";
import path from "node:path";
import type { ReasoningEffortLevel } from "../db/thread-store.js";
import type { AssistantPaths } from "./paths.js";
import { writePrivateFileAtomic, type AssistantSettings } from "./settings-store.js";

export interface CatalogModelInfo {
  slug: string;
  displayName: string;
  description: string;
  provider: string;
  isM365: boolean;
  supportedReasoningLevels: Array<{
    effort: ReasoningEffortLevel;
    description: string;
  }>;
}

function tomlString(value: string): string {
  return JSON.stringify(String(value ?? ""));
}

function tomlStringArray(values: string[]): string {
  return `[${values.map((v) => tomlString(v)).join(", ")}]`;
}

function sanitizeTomlKey(raw: string): string {
  const cleaned = String(raw || "")
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, "_");
  return cleaned || "custom_mcp";
}

export function inferProviderFromSlug(slug: string): string {
  const clean = String(slug || "").trim();
  if (clean === "m365-copilot" || clean.startsWith("m365-copilot/")) {
    return "m365-copilot";
  }
  const slashIdx = clean.indexOf("/");
  if (slashIdx > 0) {
    return clean.slice(0, slashIdx);
  }
  return "codex";
}

export class CodexHomeSynchronizer {
  constructor(
    private readonly paths: AssistantPaths,
    private readonly assistantMcpScriptPath: string,
    private readonly internalIpcUrlProvider: () => string,
    private readonly internalSecretProvider: () => string,
  ) {}

  readGatewayCatalog(allowM365Copilot: boolean): CatalogModelInfo[] {
    if (!fs.existsSync(this.paths.gatewayCatalogPath)) {
      return [];
    }
    try {
      const raw = JSON.parse(fs.readFileSync(this.paths.gatewayCatalogPath, "utf8")) as {
        models?: Array<{
          slug?: string;
          display_name?: string;
          description?: string;
          supported_reasoning_levels?: Array<{
            effort?: string;
            description?: string;
          }>;
        }>;
      };
      const models = Array.isArray(raw?.models) ? raw.models : [];
      return models
        .map((m) => {
          const slug = String(m.slug || "").trim();
          const provider = inferProviderFromSlug(slug);
          const supportedReasoningLevels = Array.isArray(m.supported_reasoning_levels)
            ? m.supported_reasoning_levels
                .filter(
                  (lvl): lvl is { effort: ReasoningEffortLevel; description?: string } =>
                    lvl?.effort === "low" || lvl?.effort === "medium" || lvl?.effort === "high",
                )
                .map((lvl) => ({
                  effort: lvl.effort,
                  description: String(lvl.description || ""),
                }))
            : [];
          return {
            slug,
            displayName: String(m.display_name || slug),
            description: String(m.description || ""),
            provider,
            isM365: provider === "m365-copilot",
            supportedReasoningLevels,
          };
        })
        .filter((m) => Boolean(m.slug) && (allowM365Copilot || !m.isM365));
    } catch {
      return [];
    }
  }

  resolveEffectiveModel(settings: AssistantSettings): string {
    const models = this.readGatewayCatalog(settings.gateway.allowM365Copilot);
    const configured = settings.gateway.defaultModel.trim();
    if (configured) {
      if (settings.gateway.allowM365Copilot || inferProviderFromSlug(configured) !== "m365-copilot") {
        return configured;
      }
    }
    if (models.length > 0) {
      return models[0].slug;
    }
    return "chatgpt/gpt-5.4";
  }

  private syncAuthJson(): void {
    const targetAuth = path.join(this.paths.codexHomeDir, "auth.json");
    if (fs.existsSync(this.paths.hostCodexAuthPath)) {
      const content = fs.readFileSync(this.paths.hostCodexAuthPath, "utf8");
      writePrivateFileAtomic(targetAuth, content);
      return;
    }
    if (!fs.existsSync(targetAuth)) {
      writePrivateFileAtomic(
        targetAuth,
        `${JSON.stringify({ OPENAI_API_KEY: "codex-assistant-local-bridge" }, null, 2)}\n`,
      );
    }
  }

  private syncExecPolicyRules(): void {
    const rulesDir = path.join(this.paths.codexHomeDir, "rules");
    fs.mkdirSync(rulesDir, { recursive: true, mode: 0o700 });
    const rulesPath = path.join(rulesDir, "assistant.rules");
    const geminiScript = path.join(
      this.paths.hostCodexSkillsDir,
      "gemini-image",
      "scripts",
      "gemini-image.mjs",
    );

    const rulesContent = [
      "# Quy tắc cho phép các script loopback tin cậy của 1.codex-assistant",
      `prefix_rule(pattern=["node", ${JSON.stringify(geminiScript)}], decision="allow", justification="Gọi Gemini Image bridge cục bộ trên 127.0.0.1")`,
      "",
    ].join("\n");
    writePrivateFileAtomic(rulesPath, rulesContent);
  }

  private syncSkills(settings: AssistantSettings): void {
    const localSkillsDir = path.join(this.paths.codexHomeDir, "skills");
    fs.mkdirSync(localSkillsDir, { recursive: true, mode: 0o700 });

    const linkedGemini = path.join(localSkillsDir, "gemini-image");
    const hostGemini = path.join(this.paths.hostCodexSkillsDir, "gemini-image");
    if (settings.skills.inheritHostCodexSkills && fs.existsSync(hostGemini)) {
      try {
        const stat = fs.lstatSync(linkedGemini);
        if (!stat.isSymbolicLink()) {
          fs.rmSync(linkedGemini, { recursive: true, force: true });
          fs.symlinkSync(hostGemini, linkedGemini, "dir");
        }
      } catch {
        fs.symlinkSync(hostGemini, linkedGemini, "dir");
      }
    } else if (fs.existsSync(linkedGemini)) {
      try {
        if (fs.lstatSync(linkedGemini).isSymbolicLink()) {
          fs.unlinkSync(linkedGemini);
        }
      } catch {
        // Bỏ qua nếu không xóa được.
      }
    }
  }

  sync(settings: AssistantSettings): { effectiveModel: string; configTomlPath: string } {
    fs.mkdirSync(this.paths.codexHomeDir, { recursive: true, mode: 0o700 });

    this.syncAuthJson();
    this.syncExecPolicyRules();
    this.syncSkills(settings);

    const effectiveModel = this.resolveEffectiveModel(settings);
    const lines: string[] = [
      "# Tệp cấu hình được quản lý tự động bởi 1.codex-assistant.",
      `model = ${tomlString(effectiveModel)}`,
      `model_reasoning_effort = ${tomlString(settings.gateway.reasoningEffort)}`,
      `openai_base_url = ${tomlString(`${settings.gateway.baseUrl}/v1`)}`,
    ];

    if (fs.existsSync(this.paths.gatewayCatalogPath)) {
      lines.push(`model_catalog_json = ${tomlString(this.paths.gatewayCatalogPath)}`);
    }

    lines.push(
      "",
      "[mcp_servers.assistant_telegram]",
      `command = ${tomlString(process.execPath)}`,
      `args = ${tomlStringArray([this.assistantMcpScriptPath])}`,
      "",
      "[mcp_servers.assistant_telegram.env]",
      `CODEX_ASSISTANT_IPC_URL = ${tomlString(this.internalIpcUrlProvider())}`,
      `CODEX_ASSISTANT_IPC_SECRET = ${tomlString(this.internalSecretProvider())}`,
    );

    for (const server of settings.mcp.servers) {
      if (!server.enabled) continue;
      const key = sanitizeTomlKey(server.id);
      lines.push(
        "",
        `[mcp_servers.${key}]`,
        `command = ${tomlString(server.command)}`,
        `args = ${tomlStringArray(server.args)}`,
      );
      if (server.env && Object.keys(server.env).length > 0) {
        lines.push("", `[mcp_servers.${key}.env]`);
        for (const [envKey, envVal] of Object.entries(server.env)) {
          lines.push(`${sanitizeTomlKey(envKey)} = ${tomlString(envVal)}`);
        }
      }
    }

    const configTomlPath = path.join(this.paths.codexHomeDir, "config.toml");
    writePrivateFileAtomic(configTomlPath, `${lines.join("\n")}\n`);
    return { effectiveModel, configTomlPath };
  }
}
