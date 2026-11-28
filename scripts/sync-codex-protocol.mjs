import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const outDir = path.join(repoRoot, "src", "codex", "protocol");

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

execFileSync("codex", ["app-server", "generate-ts", "--out", outDir], {
  stdio: "inherit",
  shell: process.platform === "win32",
});

function patchImportsForNodeNext(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      patchImportsForNodeNext(fullPath);
      continue;
    }
    if (!entry.name.endsWith(".ts")) continue;

    let content = fs.readFileSync(fullPath, "utf8");
    content = content.replace(
      /(from\s+["'])(\.[^"']+)(["'])/g,
      (full, prefix, specifier, suffix) => {
        if (specifier.endsWith(".js") || specifier.endsWith(".json")) {
          return full;
        }
        const targetDir = path.join(path.dirname(fullPath), specifier);
        if (fs.existsSync(targetDir) && fs.statSync(targetDir).isDirectory()) {
          return `${prefix}${specifier}/index.js${suffix}`;
        }
        return `${prefix}${specifier}.js${suffix}`;
      },
    );
    fs.writeFileSync(fullPath, content, "utf8");
  }
}

patchImportsForNodeNext(outDir);
console.log(`[sync-codex-protocol] Đã đồng bộ & chuẩn hóa NodeNext TypeScript protocol tại: ${outDir}`);
