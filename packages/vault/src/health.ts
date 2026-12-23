import fs from "node:fs";
import path from "node:path";
import type { DriftAlert } from "@xzctx/contract";
import { getLocalDir, resolveVaultDir, writeFileAtomic } from "./config.js";
import { collectSessions, type AgentCollectStats } from "./collector.js";

export interface AgentHealthState {
  agent: string;
  status: "ok" | "warn" | "error";
  discovered: number;
  collected: number;
  errors: number;
  alerts: DriftAlert[];
  last_checked: string;
}

export interface HealthSnapshot {
  updated_at: string;
  agents: Record<string, AgentHealthState>;
}

export function getHealthPath(vaultDir: string): string {
  return path.join(getLocalDir(vaultDir), "health.json");
}

export function loadHealthSnapshot(vaultDir: string): HealthSnapshot | null {
  const p = getHealthPath(vaultDir);
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, "utf8")) as HealthSnapshot;
  } catch {
    return null;
  }
}

export function saveHealthSnapshot(
  vaultDir: string,
  byAgent: AgentCollectStats[],
  alerts: DriftAlert[],
): HealthSnapshot {
  const prev = loadHealthSnapshot(vaultDir);
  const now = new Date().toISOString();
  const agents: Record<string, AgentHealthState> = { ...(prev?.agents ?? {}) };

  for (const s of byAgent) {
    const agentAlerts = alerts.filter((a) => a.agent === s.agent);
    const hasErr = agentAlerts.some((a) => a.severity === "error");
    const hasWarn = agentAlerts.some((a) => a.severity === "warn");
    agents[s.agent] = {
      agent: s.agent,
      status: hasErr ? "error" : hasWarn ? "warn" : "ok",
      discovered: s.discovered,
      collected: s.collected,
      errors: s.errors,
      alerts: agentAlerts,
      last_checked: now,
    };
  }

  const snapshot: HealthSnapshot = { updated_at: now, agents };
  writeFileAtomic(getHealthPath(vaultDir), `${JSON.stringify(snapshot, null, 2)}\n`);
  return snapshot;
}

export interface DoctorOptions {
  vaultDir?: string;
  agent?: string;
  sample?: number;
}

export interface DoctorReport {
  vault_dir: string;
  sample_per_agent: number;
  overall_status: "ok" | "warn" | "error";
  by_agent: AgentCollectStats[];
  alerts: DriftAlert[];
}

/**
 * Run a read-only schema drift & health check across the freshest native sessions
 * for each adapter, checking for unknown record/block types, silent empty yields,
 * parse errors, unrecognized compressed formats, and disappeared source directories.
 */
export async function runDoctor(opts: DoctorOptions = {}): Promise<DoctorReport> {
  const vaultDir = resolveVaultDir(opts.vaultDir);
  const sample = opts.sample ?? 10;
  const report = await collectSessions({
    vaultDir,
    agent: opts.agent,
    dryRun: true,
    force: true,
    limit: sample,
  });

  const hasErr = report.alerts.some((a) => a.severity === "error");
  const hasWarn = report.alerts.some((a) => a.severity === "warn");

  return {
    vault_dir: vaultDir,
    sample_per_agent: sample,
    overall_status: hasErr ? "error" : hasWarn ? "warn" : "ok",
    by_agent: report.by_agent,
    alerts: report.alerts,
  };
}
