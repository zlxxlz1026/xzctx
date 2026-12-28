import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CONTRACT_VERSION,
  LocalRedactionConfigSchema,
  VaultConfigSchema,
  slugifySegment,
  type CustomRedactionRules,
  type LocalRedactionConfig,
  type VaultConfig,
} from "@xzctx/contract";

export interface DeviceConfig {
  device_id: string;
  created_at: string;
  agent_roots?: Record<string, string[]>;
}

export interface WatermarkEntry {
  mtime_ms: number;
  size_bytes: number;
  fingerprint?: string;
  canonical_id: string;
  rel_path: string;
  skipped_empty?: boolean;
  /** Event IDs produced by this device's last local collection (used to preserve foreign-device events while allowing local re-redaction). */
  local_eids?: string[];
}

export type WatermarkStore = Record<string, WatermarkEntry>;

export function resolveVaultDir(explicitDir?: string): string {
  if (explicitDir) return path.resolve(explicitDir);
  if (process.env.XZCTX_VAULT_DIR) {
    return path.resolve(process.env.XZCTX_VAULT_DIR);
  }
  return path.join(os.homedir(), ".xzctx");
}

export function getLocalDir(vaultDir: string): string {
  return path.join(vaultDir, ".local");
}

export function getSessionsDir(vaultDir: string): string {
  return path.join(vaultDir, "sessions");
}

export function getManifestPath(vaultDir: string): string {
  return path.join(getLocalDir(vaultDir), "manifest.jsonl");
}

export function getWatermarksPath(vaultDir: string): string {
  return path.join(getLocalDir(vaultDir), "watermarks.json");
}

export function getDeviceConfigPath(vaultDir: string): string {
  return path.join(getLocalDir(vaultDir), "device.json");
}

export function getVaultConfigPath(vaultDir: string): string {
  return path.join(vaultDir, "vault.json");
}

export function getLocalRedactionPath(vaultDir: string): string {
  return path.join(getLocalDir(vaultDir), "redaction.json");
}

export function getTombstonesPath(vaultDir: string): string {
  return path.join(vaultDir, "tombstones.jsonl");
}

export function getStarsPath(vaultDir: string): string {
  return path.join(vaultDir, "stars.jsonl");
}

export function getAnnotationsPath(vaultDir: string): string {
  return path.join(vaultDir, "annotations.jsonl");
}

export function getProjectRootsPath(vaultDir: string): string {
  return path.join(getLocalDir(vaultDir), "project-roots.json");
}

export function writeFileAtomic(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, filePath);
}

const DEFAULT_GITIGNORE = `# xzctx local-only derived indexes, device state & watermarks (NEVER commit)
.local/
.DS_Store
*.tmp
`;

export interface InitVaultOptions {
  vaultDir?: string;
  device?: string;
  remote?: string;
  initGit?: boolean;
}

export interface InitVaultResult {
  vaultDir: string;
  deviceId: string;
  gitInitialized: boolean;
  remote?: string;
}

export function initVault(opts: InitVaultOptions = {}): InitVaultResult {
  const vaultDir = resolveVaultDir(opts.vaultDir);
  fs.mkdirSync(getSessionsDir(vaultDir), { recursive: true });
  fs.mkdirSync(getLocalDir(vaultDir), { recursive: true });

  // Ensure .gitignore enforces .local/ exclusion
  const gitignorePath = path.join(vaultDir, ".gitignore");
  if (!fs.existsSync(gitignorePath)) {
    fs.writeFileSync(gitignorePath, DEFAULT_GITIGNORE, "utf8");
  } else {
    const existing = fs.readFileSync(gitignorePath, "utf8");
    if (!existing.includes(".local/")) {
      fs.appendFileSync(gitignorePath, "\n.local/\n", "utf8");
    }
  }

  // Ensure vault.json exists (without plaintext redact_literals, which belong in .local/redaction.json)
  const vaultConfigPath = getVaultConfigPath(vaultDir);
  if (!fs.existsSync(vaultConfigPath)) {
    const cfg: VaultConfig = {
      schema_version: CONTRACT_VERSION,
      default_profile: "default",
      profiles: {},
      redact_patterns: [],
    };
    writeFileAtomic(vaultConfigPath, `${JSON.stringify(cfg, null, 2)}\n`);
  }

  // Ensure local-only .local/redaction.json exists (never tracked by Git)
  const localRedactionPath = getLocalRedactionPath(vaultDir);
  if (!fs.existsSync(localRedactionPath)) {
    const localCfg: LocalRedactionConfig = {
      redact_patterns: [],
      redact_literals: [],
    };
    writeFileAtomic(localRedactionPath, `${JSON.stringify(localCfg, null, 2)}\n`);
  }

  // Ensure .local/device.json exists (or update device_id when explicitly passed)
  const devicePath = getDeviceConfigPath(vaultDir);
  let deviceId = opts.device
    ? slugifySegment(opts.device, 32)
    : slugifySegment(os.hostname().replace(/\.local$/i, ""), 32);

  if (fs.existsSync(devicePath)) {
    const existing = JSON.parse(
      fs.readFileSync(devicePath, "utf8"),
    ) as DeviceConfig;
    if (opts.device) {
      existing.device_id = deviceId;
      writeFileAtomic(devicePath, `${JSON.stringify(existing, null, 2)}\n`);
    } else {
      deviceId = existing.device_id;
    }
  } else {
    const dev: DeviceConfig = {
      device_id: deviceId,
      created_at: new Date().toISOString(),
    };
    writeFileAtomic(devicePath, `${JSON.stringify(dev, null, 2)}\n`);
  }

  let gitInitialized = fs.existsSync(path.join(vaultDir, ".git"));
  if (opts.initGit !== false && !gitInitialized) {
    execFileSync("git", ["init", "-b", "main"], {
      cwd: vaultDir,
      stdio: "ignore",
    });
    gitInitialized = true;
  }

  if (opts.remote && gitInitialized) {
    try {
      execFileSync("git", ["remote", "get-url", "origin"], {
        cwd: vaultDir,
        stdio: "ignore",
      });
      execFileSync("git", ["remote", "set-url", "origin", opts.remote], {
        cwd: vaultDir,
        stdio: "ignore",
      });
    } catch {
      execFileSync("git", ["remote", "add", "origin", opts.remote], {
        cwd: vaultDir,
        stdio: "ignore",
      });
    }
  }

  return { vaultDir, deviceId, gitInitialized, remote: opts.remote };
}

export function loadVaultConfig(vaultDir: string): VaultConfig {
  const p = getVaultConfigPath(vaultDir);
  if (!fs.existsSync(p)) {
    return {
      schema_version: CONTRACT_VERSION,
      default_profile: "default",
      profiles: {},
      redact_patterns: [],
    };
  }
  const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
  return VaultConfigSchema.parse(parsed);
}

export function loadLocalRedactionConfig(vaultDir: string): LocalRedactionConfig {
  const p = getLocalRedactionPath(vaultDir);
  if (!fs.existsSync(p)) {
    return {
      redact_patterns: [],
      redact_literals: [],
    };
  }
  const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
  return LocalRedactionConfigSchema.parse(parsed);
}

export function saveLocalRedactionConfig(
  vaultDir: string,
  cfg: LocalRedactionConfig,
): void {
  const validated = LocalRedactionConfigSchema.parse(cfg);
  writeFileAtomic(
    getLocalRedactionPath(vaultDir),
    `${JSON.stringify(validated, null, 2)}\n`,
  );
}

/**
 * Merge local-only `.local/redaction.json` rules with tracked `vault.json` rules
 * (including any deprecated legacy `vault.json` `redact_literals` so collection and
 * audit continue scrubbing them until migrated to `.local/redaction.json`).
 */
export function loadEffectiveRedactionRules(
  vaultDir: string,
): CustomRedactionRules {
  const vaultCfg = loadVaultConfig(vaultDir);
  const localCfg = loadLocalRedactionConfig(vaultDir);
  return {
    patterns: Array.from(
      new Set([...vaultCfg.redact_patterns, ...localCfg.redact_patterns]),
    ),
    literals: Array.from(
      new Set([
        ...localCfg.redact_literals,
        ...(vaultCfg.redact_literals ?? []),
      ]),
    ),
  };
}

export function loadDeviceConfig(vaultDir: string): DeviceConfig {
  const p = getDeviceConfigPath(vaultDir);
  if (fs.existsSync(p)) {
    return JSON.parse(fs.readFileSync(p, "utf8")) as DeviceConfig;
  }
  return {
    device_id: slugifySegment(os.hostname().replace(/\.local$/i, ""), 32),
    created_at: new Date().toISOString(),
  };
}

export function loadWatermarks(vaultDir: string): WatermarkStore {
  const p = getWatermarksPath(vaultDir);
  if (!fs.existsSync(p)) return {};
  try {
    return JSON.parse(fs.readFileSync(p, "utf8")) as WatermarkStore;
  } catch {
    return {};
  }
}

export function saveWatermarks(vaultDir: string, store: WatermarkStore): void {
  writeFileAtomic(getWatermarksPath(vaultDir), `${JSON.stringify(store, null, 2)}\n`);
}

export type ProjectRootMap = Record<string, string>;

export function loadProjectRoots(vaultDir: string): ProjectRootMap {
  const p = getProjectRootsPath(vaultDir);
  if (!fs.existsSync(p)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const out: ProjectRootMap = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === "string" && v.trim()) out[k] = v;
      }
      return out;
    }
  } catch {
    // ignore malformed local cache
  }
  return {};
}

export function saveProjectRoots(vaultDir: string, map: ProjectRootMap): void {
  writeFileAtomic(getProjectRootsPath(vaultDir), `${JSON.stringify(map, null, 2)}\n`);
}
