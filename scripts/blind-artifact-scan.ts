// 盲测产物脱敏扫描：只判密钥类命中（模型路由名与路径属正常盲测内容，不算密钥泄漏）。
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import { isBinaryFile, scanText, type Finding } from "./privacy.ts";

export function findArtifactSecrets(text: string, file = "<text>"): Finding[] {
  return scanText(text, file).filter((f) => f.kind.startsWith("secret:"));
}

function scanBlindArtifactDir(root: string): Finding[] {
  const out: Finding[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const st = lstatSync(full);
      if (st.isDirectory()) walk(full);
      else if (st.isFile() && !isBinaryFile(full)) {
        const rel = relative(root, full);
        out.push(...findArtifactSecrets(readFileSync(full, "utf8"), rel));
      }
    }
  };
  walk(root);
  return out;
}

export function checkBlindArtifactDir(root: string): { exitCode: number; report: string } {
  const findings = scanBlindArtifactDir(root);
  return {
    exitCode: findings.length === 0 ? 0 : 1,
    report: findings.map((f) => `${f.file}:${f.line} [${f.kind}]`).join("；"),
  };
}
