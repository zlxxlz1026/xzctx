import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  scanSecrets,
  type CustomRedactionRules,
} from "@xzctx/contract";
import {
  getAnnotationsPath,
  getSessionsDir,
  getVaultConfigPath,
  loadEffectiveRedactionRules,
  loadLocalRedactionConfig,
  resolveVaultDir,
} from "./config.js";
import {
  listStagedAuditPaths,
  listTrackedLocalPaths,
  withGitBlobFile,
  type PendingAuditBlob,
} from "./git-utils.js";

export interface AuditFinding {
  rel_path: string;
  line: number;
  rule: string;
  severity: "high" | "medium";
  sample: string;
}

export interface AuditReport {
  vault_dir: string;
  scope: "all" | "staged" | "files" | "commits";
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

function forEachFileLineSync(
  filePath: string,
  onLine: (line: string, lineNumber: number) => void,
): void {
  const fd = fs.openSync(filePath, "r");
  const decoder = new StringDecoder("utf8");
  const buf = Buffer.allocUnsafe(64 * 1024);
  let carry = "";
  let lineNumber = 0;
  try {
    while (true) {
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, null);
      if (bytesRead <= 0) break;
      carry += decoder.write(buf.subarray(0, bytesRead));
      let idx: number;
      while ((idx = carry.indexOf("\n")) !== -1) {
        const line = carry.slice(0, idx).replace(/\r$/, "");
        carry = carry.slice(idx + 1);
        lineNumber += 1;
        onLine(line, lineNumber);
      }
    }
    carry += decoder.end();
    if (carry.length > 0) {
      lineNumber += 1;
      onLine(carry.replace(/\r$/, ""), lineNumber);
    }
  } finally {
    fs.closeSync(fd);
  }
}

interface AuditAccumulator {
  findings: AuditFinding[];
  highCount: number;
  mediumCount: number;
  filesScanned: number;
  maxFindings: number;
}

function recordFinding(acc: AuditAccumulator, finding: AuditFinding): void {
  if (finding.severity === "high") acc.highCount += 1;
  else acc.mediumCount += 1;
  if (acc.findings.length < acc.maxFindings) {
    acc.findings.push(finding);
  }
}

function scanVaultJsonFile(
  filePath: string,
  displayRelPath: string,
  localRedaction: CustomRedactionRules,
  homeVariants: string[],
  acc: AuditAccumulator,
): void {
  const raw = fs.readFileSync(filePath, "utf8");
  acc.filesScanned += 1;

  // Detect deprecated plaintext `redact_literals` stored inside Git-tracked `vault.json`
  try {
    const parsed = JSON.parse(raw) as { redact_literals?: unknown };
    if (Array.isArray(parsed?.redact_literals)) {
      const nonEmpty = parsed.redact_literals.filter(
        (v): v is string => typeof v === "string" && v.trim().length > 0,
      );
      if (nonEmpty.length > 0) {
        const lines = raw.split(/\r?\n/);
        const idx = lines.findIndex((l) => l.includes('"redact_literals"'));
        recordFinding(acc, {
          rel_path: displayRelPath,
          line: idx >= 0 ? idx + 1 : 1,
          rule: "tracked_vault_redact_literals",
          severity: "high",
          sample: `${nonEmpty.length} literal(s) in tracked vault.json (move to .local/redaction.json)`,
        });
      }
    }
  } catch {
    // Still line-scan malformed vault.json below
  }

  // Also scan lines of vault.json for built-in secret patterns, local-only literals/patterns, and home paths
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line) continue;
    const secretHits = scanSecrets(line, localRedaction);
    for (const hit of secretHits) {
      recordFinding(acc, {
        rel_path: displayRelPath,
        line: i + 1,
        rule: hit.rule,
        severity: hit.severity,
        sample: hit.sample,
      });
    }
    if (homeVariants.length > 0) {
      const matchedVariant = homeVariants.find((v) => line.includes(v));
      if (matchedVariant) {
        recordFinding(acc, {
          rel_path: displayRelPath,
          line: i + 1,
          rule: "unstripped_home_path",
          severity: "medium",
          sample: `${matchedVariant.slice(0, 8)}... (${matchedVariant.length} chars)`,
        });
      }
    }
  }
}

function scanJsonlFileStreaming(
  filePath: string,
  displayRelPath: string,
  customRedaction: CustomRedactionRules,
  homeVariants: string[],
  acc: AuditAccumulator,
): void {
  acc.filesScanned += 1;
  forEachFileLineSync(filePath, (line, lineNum) => {
    if (!line) return;
    const secretHits = scanSecrets(line, customRedaction);
    for (const hit of secretHits) {
      recordFinding(acc, {
        rel_path: displayRelPath,
        line: lineNum,
        rule: hit.rule,
        severity: hit.severity,
        sample: hit.sample,
      });
    }
    if (homeVariants.length > 0) {
      const matchedVariant = homeVariants.find((v) => line.includes(v));
      if (matchedVariant) {
        recordFinding(acc, {
          rel_path: displayRelPath,
          line: lineNum,
          rule: "unstripped_home_path",
          severity: "medium",
          sample: `${matchedVariant.slice(0, 8)}... (${matchedVariant.length} chars)`,
        });
      }
    }
  });
}

function recordTrackedLocalFileFinding(
  relPath: string,
  displayRelPath: string,
  acc: AuditAccumulator,
): void {
  acc.filesScanned += 1;
  const isRedactionCfg = relPath === ".local/redaction.json";
  recordFinding(acc, {
    rel_path: displayRelPath,
    line: 1,
    rule: isRedactionCfg ? "tracked_local_redaction" : "tracked_local_file",
    severity: "high",
    sample: isRedactionCfg
      ? "Local-only .local/redaction.json must never be tracked or synced to Git"
      : `Local-only file "${relPath}" must never be tracked or synced to Git`,
  });
}

function scanAuditTargetFile(
  filePath: string,
  relPath: string,
  displayRelPath: string,
  effectiveRedaction: CustomRedactionRules,
  localRedaction: CustomRedactionRules,
  homeVariants: string[],
  acc: AuditAccumulator,
): void {
  if (relPath.startsWith(".local/")) {
    recordTrackedLocalFileFinding(relPath, displayRelPath, acc);
    return;
  }
  if (relPath === "vault.json" || path.posix.basename(relPath) === "vault.json") {
    scanVaultJsonFile(
      filePath,
      displayRelPath,
      localRedaction,
      homeVariants,
      acc,
    );
  } else {
    scanJsonlFileStreaming(
      filePath,
      displayRelPath,
      effectiveRedaction,
      homeVariants,
      acc,
    );
  }
}

/**
 * Audit arbitrary Git blobs (used by `syncVault` to cover every file version across
 * all pending commits in `origin/<branch>..HEAD` before `git push`).
 */
export function auditGitBlobs(
  vaultDirInput: string,
  blobs: PendingAuditBlob[],
  opts: { homeDir?: string; maxFindings?: number; headSha?: string } = {},
): AuditReport {
  const vaultDir = resolveVaultDir(vaultDirInput);
  const effectiveRedaction = loadEffectiveRedactionRules(vaultDir);
  const localCfg = loadLocalRedactionConfig(vaultDir);
  const localRedaction: CustomRedactionRules = {
    patterns: localCfg.redact_patterns,
    literals: localCfg.redact_literals,
  };
  const homeVariants = buildHomePathVariants(opts.homeDir ?? os.homedir());
  const acc: AuditAccumulator = {
    findings: [],
    highCount: 0,
    mediumCount: 0,
    filesScanned: 0,
    maxFindings: opts.maxFindings ?? 200,
  };

  for (const blob of blobs) {
    const displayRel =
      opts.headSha && blob.commitSha === opts.headSha
        ? blob.relPath
        : `${blob.relPath} (commit ${blob.commitSha.slice(0, 8)})`;
    if (blob.relPath.startsWith(".local/")) {
      recordTrackedLocalFileFinding(blob.relPath, displayRel, acc);
      continue;
    }
    withGitBlobFile(vaultDir, blob.blobSha, (tmpPath) => {
      scanAuditTargetFile(
        tmpPath,
        blob.relPath,
        displayRel,
        effectiveRedaction,
        localRedaction,
        homeVariants,
        acc,
      );
    });
  }

  return {
    vault_dir: vaultDir,
    scope: "commits",
    files_scanned: acc.filesScanned,
    findings: acc.findings,
    high_count: acc.highCount,
    medium_count: acc.mediumCount,
    clean: acc.highCount === 0 && acc.mediumCount === 0,
  };
}

/**
 * Scan vaulted JSONL session files, annotations, and tracked `vault.json` for potential
 * leaked secrets, opaque encrypted blobs, user-configured custom redaction rules,
 * plaintext `redact_literals` in tracked config, and unstripped local home directory paths.
 *
 * When `stagedOnly` is true, reads content directly from the Git staging index (`:0:<path>`)
 * using NUL-delimited `-z` paths and streaming object reads so non-ASCII filenames,
 * >1 MiB files, and index/worktree divergence are handled accurately.
 */
export function auditVault(opts: AuditOptions = {}): AuditReport {
  const vaultDir = resolveVaultDir(opts.vaultDir);
  const effectiveRedaction = loadEffectiveRedactionRules(vaultDir);
  const localCfg = loadLocalRedactionConfig(vaultDir);
  const localRedaction: CustomRedactionRules = {
    patterns: localCfg.redact_patterns,
    literals: localCfg.redact_literals,
  };
  const homeDir = opts.homeDir ?? os.homedir();
  const homeVariants = buildHomePathVariants(homeDir);
  const acc: AuditAccumulator = {
    findings: [],
    highCount: 0,
    mediumCount: 0,
    filesScanned: 0,
    maxFindings: opts.maxFindings ?? 200,
  };

  let scope: "all" | "staged" | "files" = "all";

  if (opts.files) {
    scope = "files";
    const targetFiles = opts.files
      .map((f) => (path.isAbsolute(f) ? f : path.join(vaultDir, f)))
      .filter(
        (f) =>
          (f.endsWith(".jsonl") || path.basename(f) === "vault.json") &&
          fs.existsSync(f),
      );
    for (const absPath of targetFiles) {
      const relPath = path.relative(vaultDir, absPath).split(path.sep).join("/");
      try {
        scanAuditTargetFile(
          absPath,
          relPath,
          relPath,
          effectiveRedaction,
          localRedaction,
          homeVariants,
          acc,
        );
      } catch {
        continue;
      }
    }
  } else if (opts.stagedOnly) {
    scope = "staged";
    const stagedRelPaths = listStagedAuditPaths(vaultDir);
    for (const relPath of stagedRelPaths) {
      if (relPath.startsWith(".local/")) {
        recordTrackedLocalFileFinding(relPath, relPath, acc);
        continue;
      }
      // Read directly from Git index (`:0:<relPath>`) — never from the working tree
      withGitBlobFile(vaultDir, `:0:${relPath}`, (tmpPath) => {
        scanAuditTargetFile(
          tmpPath,
          relPath,
          relPath,
          effectiveRedaction,
          localRedaction,
          homeVariants,
          acc,
        );
      });
    }
  } else {
    const targetFiles: string[] = [];
    walkJsonlFiles(getSessionsDir(vaultDir), targetFiles);
    const annPath = getAnnotationsPath(vaultDir);
    if (fs.existsSync(annPath)) {
      targetFiles.push(annPath);
    }
    const vaultCfgPath = getVaultConfigPath(vaultDir);
    if (fs.existsSync(vaultCfgPath)) {
      targetFiles.push(vaultCfgPath);
    }

    for (const absPath of targetFiles) {
      const relPath = path.relative(vaultDir, absPath).split(path.sep).join("/");
      try {
        scanAuditTargetFile(
          absPath,
          relPath,
          relPath,
          effectiveRedaction,
          localRedaction,
          homeVariants,
          acc,
        );
      } catch {
        continue;
      }
    }

    // Flag any local-only `.local/*` files (especially `.local/redaction.json`) if force-tracked in Git
    for (const trackedLocal of listTrackedLocalPaths(vaultDir)) {
      recordTrackedLocalFileFinding(trackedLocal, trackedLocal, acc);
    }
  }

  return {
    vault_dir: vaultDir,
    scope,
    files_scanned: acc.filesScanned,
    findings: acc.findings,
    high_count: acc.highCount,
    medium_count: acc.mediumCount,
    clean: acc.highCount === 0 && acc.mediumCount === 0,
  };
}
