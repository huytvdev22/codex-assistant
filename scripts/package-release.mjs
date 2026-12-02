import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

function parseArgValue(flag) {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1];
  }
  return undefined;
}

function runCommand(cmd, args, cwd = repoRoot) {
  execFileSync(cmd, args, {
    cwd,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
}

const pkgPath = path.join(repoRoot, "package.json");
const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
const rawVersion = parseArgValue("--version") || process.env.RELEASE_VERSION || pkg.version;
const version = rawVersion.replace(/^v/, "");
const skipBuild = process.argv.includes("--skip-build");

if (!skipBuild) {
  console.log("[package-release] Đang build server & Web UI...");
  runCommand("npm", ["run", "build"]);
}

const distDir = path.join(repoRoot, "dist");
if (!fs.existsSync(path.join(distDir, "cli.js")) || !fs.existsSync(path.join(distDir, "ui", "index.html"))) {
  throw new Error("Thiếu dist/cli.js hoặc dist/ui/index.html. Hãy chạy 'npm run build' trước.");
}

const archiveBaseName = `${pkg.name}-v${version}-${process.platform}-${process.arch}`;
const releaseDir = path.join(repoRoot, "release");
const stagingRoot = path.join(releaseDir, ".staging");
const stageDir = path.join(stagingRoot, archiveBaseName);
const outZipPath = path.join(releaseDir, `${archiveBaseName}.zip`);

fs.rmSync(stagingRoot, { recursive: true, force: true });
fs.rmSync(outZipPath, { force: true });
fs.mkdirSync(stageDir, { recursive: true });

// 1. Copy runtime artifacts & docs
fs.cpSync(distDir, path.join(stageDir, "dist"), { recursive: true });
fs.copyFileSync(path.join(repoRoot, "package-lock.json"), path.join(stageDir, "package-lock.json"));
fs.copyFileSync(path.join(repoRoot, "README.md"), path.join(stageDir, "README.md"));

const launchdScript = path.join(repoRoot, "scripts", "install-launchd.mjs");
if (fs.existsSync(launchdScript)) {
  fs.mkdirSync(path.join(stageDir, "scripts"), { recursive: true });
  fs.copyFileSync(launchdScript, path.join(stageDir, "scripts", "install-launchd.mjs"));
}

// 2. Tạo package.json runtime tối giản (không phụ thuộc tsc/src/)
const runtimePkg = {
  name: pkg.name,
  version,
  private: true,
  description: pkg.description,
  type: pkg.type,
  bin: pkg.bin,
  scripts: {
    setup: "node dist/cli.js setup",
    start: "node dist/cli.js start",
    "start:daemon": "node dist/cli.js start --daemon",
    stop: "node dist/cli.js stop",
    status: "node dist/cli.js status",
    doctor: "node dist/cli.js doctor",
    "install:launchd": "node scripts/install-launchd.mjs",
  },
  dependencies: pkg.dependencies,
  engines: pkg.engines,
};
fs.writeFileSync(path.join(stageDir, "package.json"), `${JSON.stringify(runtimePkg, null, 2)}\n`, "utf8");

// 3. Cài production dependencies (kèm native binary cho đúng OS/arch hiện tại)
console.log(`[package-release] Đang cài production dependencies cho ${process.platform}-${process.arch}...`);
runCommand("npm", ["ci", "--omit=dev"], stageDir);

// 4. Nén thành .zip
console.log(`[package-release] Đang tạo gói ${outZipPath}...`);
if (process.platform === "win32") {
  execFileSync(
    "powershell",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `Compress-Archive -Path '${stageDir.replace(/'/g, "''")}' -DestinationPath '${outZipPath.replace(/'/g, "''")}' -Force`,
    ],
    { cwd: stagingRoot, stdio: "inherit" },
  );
} else {
  execFileSync("zip", ["-qr", outZipPath, archiveBaseName], {
    cwd: stagingRoot,
    stdio: "inherit",
  });
}

fs.rmSync(stagingRoot, { recursive: true, force: true });
const sizeMb = (fs.statSync(outZipPath).size / (1024 * 1024)).toFixed(2);
console.log(`✅ Đã đóng gói thành công: ${outZipPath} (${sizeMb} MB)`);
