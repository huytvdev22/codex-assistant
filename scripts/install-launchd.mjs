import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const homeDir = os.homedir();
const dataDir = path.join(homeDir, ".codex-assistant");
const appBundle = path.join(homeDir, "Applications", "CodexAssistantDaemon.app");
const macOsDir = path.join(appBundle, "Contents", "MacOS");
const execWrapperPath = path.join(macOsDir, "codex-assistant-daemon");
const launchAgentsDir = path.join(homeDir, "Library", "LaunchAgents");
const plistLabel = "com.codex-assistant.daemon";
const plistPath = path.join(launchAgentsDir, `${plistLabel}.plist`);

fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(macOsDir, { recursive: true });
fs.mkdirSync(launchAgentsDir, { recursive: true });

const infoPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>${plistLabel}</string>
  <key>CFBundleName</key>
  <string>Codex Assistant Daemon</string>
  <key>CFBundleExecutable</key>
  <string>codex-assistant-daemon</string>
  <key>CFBundleVersion</key>
  <string>0.1.0</string>
  <key>LSUIElement</key>
  <true/>
</dict>
</plist>
`;

fs.writeFileSync(path.join(appBundle, "Contents", "Info.plist"), infoPlist, "utf8");

const cliEntry = path.join(repoRoot, "dist", "cli.js");
const wrapperScript = `#!/bin/zsh
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:$PATH"
exec "${process.execPath}" "${cliEntry}" start
`;
fs.writeFileSync(execWrapperPath, wrapperScript, { encoding: "utf8", mode: 0o755 });
fs.chmodSync(execWrapperPath, 0o755);

const launchPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${plistLabel}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${execWrapperPath}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${repoRoot}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${path.join(dataDir, "daemon.log")}</string>
  <key>StandardErrorPath</key>
  <string>${path.join(dataDir, "daemon.log")}</string>
</dict>
</plist>
`;

fs.writeFileSync(plistPath, launchPlist, "utf8");

try {
  execFileSync("launchctl", ["unload", plistPath], { stdio: "ignore" });
} catch {
  // Bỏ qua nếu chưa nạp.
}
execFileSync("launchctl", ["load", plistPath], { stdio: "inherit" });

console.log(`✅ Đã tạo App Bundle cách ly quyền TCC: ${appBundle}`);
console.log(`✅ Đã nạp LaunchAgent: ${plistPath}`);
console.log("ℹ️ Nếu dùng Allowed Roots (Documents/Downloads/Desktop), hãy cấp quyền Files and Folders cho CodexAssistantDaemon.app trong System Settings.");
