import fs from "node:fs";
import path from "node:path";
import { getLocalDir } from "./config.js";

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_STALE_MS = 10 * 60 * 1000; // 10 minutes
const SLEEP_ARR = new Int32Array(new SharedArrayBuffer(4));

// Re-entrant lock tracking within the same OS process keyed by resolved lock path
const inProcessRefCounts = new Map<string, number>();

export class VaultLockError extends Error {
  readonly code = "VAULT_LOCKED";
  constructor(message: string) {
    super(message);
    this.name = "VaultLockError";
  }
}

export interface LockOptions {
  timeoutMs?: number;
  staleMs?: number;
}

interface LockFilePayload {
  pid: number;
  acquired_at: string;
  label: string;
}

export function getVaultLockPath(vaultDir: string): string {
  return path.join(getLocalDir(vaultDir), "vault.lock");
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // EPERM means the process exists but belongs to another user
    return code === "EPERM";
  }
}

function tryBreakStaleLock(lockPath: string, staleMs: number): boolean {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(lockPath);
  } catch {
    return true; // Lock vanished
  }

  let payload: Partial<LockFilePayload> | null = null;
  try {
    payload = JSON.parse(fs.readFileSync(lockPath, "utf8")) as Partial<LockFilePayload>;
  } catch {
    // Partially written or corrupt lock file: break only if older than 2s
    if (Date.now() - stat.mtimeMs > 2_000) {
      try {
        fs.unlinkSync(lockPath);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  const ageMs = Date.now() - stat.mtimeMs;
  const pidDead =
    typeof payload?.pid === "number" && !isPidAlive(payload.pid);
  if (pidDead || ageMs > staleMs) {
    try {
      fs.unlinkSync(lockPath);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

function tryAcquireLockOnce(lockPath: string, label: string): boolean {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  try {
    const fd = fs.openSync(lockPath, "wx", 0o600);
    try {
      const payload: LockFilePayload = {
        pid: process.pid,
        acquired_at: new Date().toISOString(),
        label,
      };
      fs.writeFileSync(fd, `${JSON.stringify(payload)}\n`, "utf8");
    } finally {
      fs.closeSync(fd);
    }
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") return false;
    throw err;
  }
}

function releaseLockFile(lockPath: string): void {
  try {
    const raw = fs.readFileSync(lockPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<LockFilePayload>;
    if (parsed.pid === process.pid) {
      fs.unlinkSync(lockPath);
    }
  } catch {
    // Already removed or owned by another process
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(SLEEP_ARR, 0, 0, ms);
}

function readLockHolderInfo(lockPath: string): string {
  try {
    const parsed = JSON.parse(
      fs.readFileSync(lockPath, "utf8"),
    ) as Partial<LockFilePayload>;
    if (parsed.pid) {
      return `pid=${parsed.pid}${parsed.label ? ` (${parsed.label})` : ""}${parsed.acquired_at ? ` since ${parsed.acquired_at}` : ""}`;
    }
  } catch {
    // ignore
  }
  return "another process";
}

/**
 * Acquire an atomic, stale-PID-safe cross-process lock on `<vaultDir>/.local/vault.lock`
 * around an async vault mutation. Re-entrant within the same process.
 */
export async function withVaultLock<T>(
  vaultDir: string,
  label: string,
  fn: () => Promise<T>,
  opts: LockOptions = {},
): Promise<T> {
  const lockPath = path.resolve(getVaultLockPath(vaultDir));
  const curCount = inProcessRefCounts.get(lockPath) ?? 0;
  if (curCount > 0) {
    inProcessRefCounts.set(lockPath, curCount + 1);
    try {
      return await fn();
    } finally {
      const next = (inProcessRefCounts.get(lockPath) ?? 1) - 1;
      if (next <= 0) inProcessRefCounts.delete(lockPath);
      else inProcessRefCounts.set(lockPath, next);
    }
  }

  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const staleMs = opts.staleMs ?? DEFAULT_STALE_MS;
  const deadline = Date.now() + timeoutMs;
  let backoff = 25;

  while (!tryAcquireLockOnce(lockPath, label)) {
    if (tryBreakStaleLock(lockPath, staleMs)) {
      continue;
    }
    if (Date.now() >= deadline) {
      throw new VaultLockError(
        `Timed out waiting for vault lock at ${lockPath} (held by ${readLockHolderInfo(lockPath)})`,
      );
    }
    await new Promise((r) => setTimeout(r, backoff));
    backoff = Math.min(150, Math.round(backoff * 1.5));
  }

  inProcessRefCounts.set(lockPath, 1);
  try {
    return await fn();
  } finally {
    inProcessRefCounts.delete(lockPath);
    releaseLockFile(lockPath);
  }
}

/**
 * Synchronous variant of `withVaultLock` for sync vault operations (sync/rm/star/manifest).
 */
export function withVaultLockSync<T>(
  vaultDir: string,
  label: string,
  fn: () => T,
  opts: LockOptions = {},
): T {
  const lockPath = path.resolve(getVaultLockPath(vaultDir));
  const curCount = inProcessRefCounts.get(lockPath) ?? 0;
  if (curCount > 0) {
    inProcessRefCounts.set(lockPath, curCount + 1);
    try {
      return fn();
    } finally {
      const next = (inProcessRefCounts.get(lockPath) ?? 1) - 1;
      if (next <= 0) inProcessRefCounts.delete(lockPath);
      else inProcessRefCounts.set(lockPath, next);
    }
  }

  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const staleMs = opts.staleMs ?? DEFAULT_STALE_MS;
  const deadline = Date.now() + timeoutMs;
  let backoff = 25;

  while (!tryAcquireLockOnce(lockPath, label)) {
    if (tryBreakStaleLock(lockPath, staleMs)) {
      continue;
    }
    if (Date.now() >= deadline) {
      throw new VaultLockError(
        `Timed out waiting for vault lock at ${lockPath} (held by ${readLockHolderInfo(lockPath)})`,
      );
    }
    sleepSync(backoff);
    backoff = Math.min(150, Math.round(backoff * 1.5));
  }

  inProcessRefCounts.set(lockPath, 1);
  try {
    return fn();
  } finally {
    inProcessRefCounts.delete(lockPath);
    releaseLockFile(lockPath);
  }
}
