import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  scanSecrets,
  type CustomRedactionRules,
} from "@xzctx/contract";
import {
  getAnnotationsPath,
  getSessionsDir,
  loadVaultConfig,
  resolveVaultDir,
} from "./config.js";

export interface AuditFinding {
  rel_path: string;
  line: number;
  rule: string;
  severity: "high" | "medium";
  sample: string;
}

export interface AuditReport {
  vault_dir: string;
  scope: "all" | "staged" | "files";
  files_scanned: number;
  findings: AuditFinding[];
  high_count: number;
  medium_count: number;
  clean: boolean;
}

export interface AuditOptions {
  vaultDir?: string;
  stagedOnly?: boolean;
  /** Optional list of vault-relative or absolute paths to scan. */
  files?: string[];
  homeDir?: string;
  /** Maximum total findings recorded before capping (still counts all). */
  maxFindings?: number;
}

function walkJsonlFiles(dir: string, out: string[]): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      walkJsonlFiles(full, out);
    } else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
      out.push(full);
    }
  }
}

function getStagedSessionFiles(vaultDir: string): string[] {
  try {
    const out = execFileSync(
      "git",
      [
        "diff",
        "--cached",
        "--name-only",
        "--diff-filter=ACMR",
        "--",
        "sessions",
        "annotations.jsonl",
      ],
      {
        cwd: vaultDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    ).trim();
    if (!out) return [];
    return out
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s.endsWith(".jsonl"))
      .map((rel) => path.join(vaultDir, rel));
  } catch {
    return [];
  }
}

function buildHomePathVariants(homeDir: string): string[] {
  const trimmed = homeDir.replace(/[\\/]+$/, "");
  if (!trimmed || trimmed === "/") return [];
  const variants = new Set<string>([trimmed]);
  if (/^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.includes("\\")) {
    const fwd = trimmed.replace(/\\/g, "/");
    const back = trimmed.replace(/\//g, "\\");
    variants.add(back.replace(/\\/g, "\\\\"));
    variants.add(back);
    variants.add(fwd);
  }
  return Array.from(variants);
}

/**
 * Scan vaulted JSONL session files for potential leaked secrets, opaque encrypted blobs,
 * user-configured custom redaction rules, and unstripped local home directory paths.
 * Samples are always masked so audit output never exposes raw credentials.
 */
export function auditVault(opts: AuditOptions = {}): AuditReport {
  const vaultDir = resolveVaultDir(opts.vaultDir);
  const vaultCfg = loadVaultConfig(vaultDir);
  const customRedaction: CustomRedactionRules = {
    patterns: vaultCfg.redact_patterns,
    literals: vaultCfg.redact_literals,
  };
  const homeDir = opts.homeDir ?? os.homedir();
  const homeVariants = buildHomePathVariants(homeDir);
  const maxFindings = opts.maxFindings ?? 200;

  let scope: "all" | "staged" | "files" = "all";
  let targetFiles: string[] = [];

  if (opts.files) {
    scope = "files";
    targetFiles = opts.files
      .map((f) => (path.isAbsolute(f) ? f : path.join(vaultDir, f)))
      .filter((f) => f.endsWith(".jsonl") && fs.existsSync(f));
  } else if (opts.stagedOnly) {
    scope = "staged";
    targetFiles = getStagedSessionFiles(vaultDir).filter((f) =>
      fs.existsSync(f),
    );
  } else {
    walkJsonlFiles(getSessionsDir(vaultDir), targetFiles);
    const annPath = getAnnotationsPath(vaultDir);
    if (fs.existsSync(annPath)) {
      targetFiles.push(annPath);
    }
  }

  const findings: AuditFinding[] = [];
  let highCount = 0;
  let mediumCount = 0;
  let filesScanned = 0;

  for (const absPath of targetFiles) {
    let content: string;
    try {
      content = fs.readFileSync(absPath, "utf8");
    } catch {
      continue;
    }
    filesScanned += 1;
    const relPath = path.relative(vaultDir, absPath).split(path.sep).join("/");
    const lines = content.split(/\r?\n/);

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line) continue;

      const secretHits = scanSecrets(line, customRedaction);
      for (const hit of secretHits) {
        if (hit.severity === "high") highCount += 1;
        else mediumCount += 1;
        if (findings.length < maxFindings) {
          findings.push({
            rel_path: relPath,
            line: i + 1,
            rule: hit.rule,
            severity: hit.severity,
            sample: hit.sample,
          });
        }
      }

      if (homeVariants.length > 0) {
        const matchedVariant = homeVariants.find((v) => line.includes(v));
        if (matchedVariant) {
          mediumCount += 1;
          if (findings.length < maxFindings) {
            findings.push({
              rel_path: relPath,
              line: i + 1,
              rule: "unstripped_home_path",
              severity: "medium",
              sample: `${matchedVariant.slice(0, 8)}... (${matchedVariant.length} chars)`,
            });
          }
        }
      }
    }
  }

  return {
    vault_dir: vaultDir,
    scope,
    files_scanned: filesScanned,
    findings,
    high_count: highCount,
    medium_count: mediumCount,
    clean: highCount === 0 && mediumCount === 0,
  };
}
