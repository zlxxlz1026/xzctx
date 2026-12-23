import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  exportToMarkdown,
  projectSession,
  resolveProfile,
  serializeCanonicalJsonl,
} from "@xzctx/contract";
import {
  collectSessions,
  deleteSession,
  findSessions,
  initVault,
  loadTombstones,
  loadVaultConfig,
  readManifest,
  resolveSessionById,
  resolveVaultDir,
  restoreSession,
  runDoctor,
  starSession,
  syncVault,
  unstarSession,
} from "@xzctx/vault";
import { startWebServer } from "@xzctx/web";
import type { DriftAlert } from "@xzctx/contract";

function printDriftAlerts(alerts: DriftAlert[]): void {
  if (alerts.length === 0) {
    process.stdout.write("Schema Health: OK (0 drift alerts)\n");
    return;
  }
  process.stdout.write(`\n⚠ Schema Drift & Health Alerts (${alerts.length}):\n`);
  for (const a of alerts) {
    const tag = a.severity === "error" ? "ERROR" : "WARN ";
    process.stdout.write(`  [${tag}] ${a.agent} · ${a.code}: ${a.message}\n`);
    if (a.sample_path) {
      process.stdout.write(`          sample: ${a.sample_path}\n`);
    }
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function openInBrowser(url: string): void {
  const cmd =
    process.platform === "darwin"
      ? { bin: "open", args: [url] }
      : process.platform === "win32"
        ? { bin: "cmd", args: ["/c", "start", "", url] }
        : { bin: "xdg-open", args: [url] };
  try {
    const child = spawn(cmd.bin, cmd.args, {
      stdio: "ignore",
      detached: true,
    });
    child.on("error", () => {
      // Ignore if browser launcher is unavailable (e.g. headless SSH)
    });
    child.unref();
  } catch {
    // Ignore spawn errors
  }
}

function parseFlags(args: string[]): {
  positionals: string[];
  flags: Record<string, string | boolean>;
} {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  const booleanFlags = new Set([
    "dry-run",
    "force",
    "json",
    "paths",
    "subagents",
    "starred",
    "list",
    "collect",
    "no-push",
    "no-open",
    "no-sync",
    "strict",
    "help",
    "h",
    "version",
    "v",
  ]);

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq !== -1) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const key = token.slice(2);
        if (booleanFlags.has(key)) {
          flags[key] = true;
        } else {
          const next = args[i + 1];
          if (next !== undefined && !next.startsWith("-")) {
            flags[key] = next;
            i += 1;
          } else {
            flags[key] = true;
          }
        }
      }
    } else if (token.startsWith("-") && token.length === 2) {
      const key = token.slice(1);
      if (booleanFlags.has(key)) {
        flags[key] = true;
      } else {
        const next = args[i + 1];
        if (next !== undefined && !next.startsWith("-")) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(token);
    }
  }
  return { positionals, flags };
}

function strFlag(flags: Record<string, string | boolean>, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = flags[k];
    if (typeof v === "string") return v;
  }
  return undefined;
}

function boolFlag(flags: Record<string, string | boolean>, ...keys: string[]): boolean {
  return keys.some((k) => flags[k] === true);
}

const HELP_TEXT = `xzctx — Agent-friendly JSONL session vault & cross-device Git sync

Usage:
  xzctx <command> [options]

Commands:
  init [dir]      Initialize a local xzctx vault (default: ~/.xzctx)
  collect         Extract & sanitize sessions from local coding agents
  find [query]    Search sessions by metadata & content (--starred, --sort recent|turns, --paths)
  show <id>       Print a session in jsonl or md (supports --profile default|slim|dialogue)
  export <id>     Export a projected session to stdout or a file (-o <path>)
  star <id>       Star / pin a session (stored in Git-tracked stars.jsonl)
  unstar <id>     Remove star from a session
  rm <id>         Safely delete a session via tombstone (alias: delete; native files untouched)
  restore <id>    Remove tombstone so a deleted session can be re-collected (--list, --collect)
  sync            Commit sessions/ & root state, auto-merge JSONL conflicts, and push via Git
  doctor          Audit native agent formats for schema drift, silent drops, or new file types
  stats           Show vault session counts & storage breakdown by agent
  web             Launch local web session viewer & REST API (alias: ui; --port, --host, --no-open, --no-sync)

Common Options:
  --vault <dir>   Override vault directory (or set XZCTX_VAULT_DIR)
  --agent <list>  Filter by agent(s), e.g. claude-code,codex,xzcode
  --profile <p>   Retention profile: default | slim | dialogue | <custom>
  --strict        Exit non-zero (code 2) if high-severity schema drift is detected
  --json          Machine-readable JSON output
  --help, -h      Show help
`;

export async function runCli(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
    process.stdout.write(HELP_TEXT);
    return 0;
  }
  if (cmd === "--version" || cmd === "-v") {
    process.stdout.write("xzctx 0.1.0\n");
    return 0;
  }

  const { positionals, flags } = parseFlags(rest);
  if (boolFlag(flags, "help", "h")) {
    process.stdout.write(HELP_TEXT);
    return 0;
  }

  const vaultDir = resolveVaultDir(strFlag(flags, "vault"));

  switch (cmd) {
    case "init": {
      const targetDir = positionals[0] ? path.resolve(positionals[0]) : vaultDir;
      const res = initVault({
        vaultDir: targetDir,
        device: strFlag(flags, "device"),
        remote: strFlag(flags, "remote"),
      });
      if (boolFlag(flags, "json")) {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        process.stdout.write(
          `Initialized xzctx vault at ${res.vaultDir}\n  device: ${res.deviceId}\n  git: ${res.gitInitialized ? "ready" : "disabled"}${res.remote ? `\n  remote: ${res.remote}` : ""}\n`,
        );
      }
      return 0;
    }

    case "collect": {
      const limitRaw = strFlag(flags, "limit");
      const report = await collectSessions({
        vaultDir,
        agent: strFlag(flags, "agent"),
        profile: strFlag(flags, "profile"),
        dryRun: boolFlag(flags, "dry-run"),
        force: boolFlag(flags, "force"),
        limit: limitRaw ? Number.parseInt(limitRaw, 10) : undefined,
      });

      if (boolFlag(flags, "json")) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
        return 0;
      }

      const mode = report.dry_run ? " (dry-run)" : "";
      process.stdout.write(
        `xzctx collect${mode} · vault=${report.vault_dir} · profile=${report.profile}\n\n`,
      );
      for (const s of report.by_agent) {
        const ratio =
          s.raw_bytes > 0
            ? `${((1 - s.vault_bytes / s.raw_bytes) * 100).toFixed(1)}% saved`
            : "n/a";
        const deletedPart =
          (s.skipped_deleted ?? 0) > 0 ? `  deleted=${s.skipped_deleted}` : "";
        process.stdout.write(
          `  ${s.agent.padEnd(13)} discovered=${String(s.discovered).padStart(3)}  collected=${String(s.collected).padStart(3)} (sub:${s.subagents})  unchanged=${s.skipped_unchanged}  empty=${s.skipped_empty}${deletedPart}  ${formatBytes(s.raw_bytes)} -> ${formatBytes(s.vault_bytes)} (${ratio})\n`,
        );
      }
      const t = report.totals;
      const totalRatio =
        t.raw_bytes > 0
          ? `${((1 - t.vault_bytes / t.raw_bytes) * 100).toFixed(1)}% saved`
          : "n/a";
      const totalDeletedPart =
        (t.skipped_deleted ?? 0) > 0 ? `, deleted=${t.skipped_deleted}` : "";
      process.stdout.write(
        `\nTotal: collected=${t.collected} (subagents=${t.subagents}), unchanged=${t.skipped_unchanged}, empty=${t.skipped_empty}${totalDeletedPart}, errors=${t.errors} | ${formatBytes(t.raw_bytes)} -> ${formatBytes(t.vault_bytes)} (${totalRatio})\n`,
      );
      printDriftAlerts(report.alerts);
      if (
        boolFlag(flags, "strict") &&
        report.alerts.some((a) => a.severity === "error")
      ) {
        return 2;
      }
      return 0;
    }

    case "doctor": {
      const sampleRaw = strFlag(flags, "sample", "limit");
      const doc = await runDoctor({
        vaultDir,
        agent: strFlag(flags, "agent"),
        sample: sampleRaw ? Number.parseInt(sampleRaw, 10) : 10,
      });

      if (boolFlag(flags, "json")) {
        process.stdout.write(`${JSON.stringify(doc, null, 2)}\n`);
      } else {
        process.stdout.write(
          `xzctx doctor · status=${doc.overall_status.toUpperCase()} · sample=${doc.sample_per_agent}/agent\n\n`,
        );
        for (const s of doc.by_agent) {
          const agentAlerts = doc.alerts.filter((a) => a.agent === s.agent);
          const badge = agentAlerts.some((a) => a.severity === "error")
            ? "ERR "
            : agentAlerts.some((a) => a.severity === "warn")
              ? "WARN"
              : "OK  ";
          process.stdout.write(
            `  [${badge}] ${s.agent.padEnd(13)} sampled=${String(s.discovered).padStart(2)}  extracted=${String(s.collected).padStart(2)}  empty=${s.skipped_empty}  errors=${s.errors}\n`,
          );
        }
        printDriftAlerts(doc.alerts);
      }

      if (
        boolFlag(flags, "strict") &&
        doc.alerts.some((a) => a.severity === "error")
      ) {
        return 2;
      }
      return 0;
    }

    case "find": {
      const query = positionals.join(" ").trim() || undefined;
      const limitRaw = strFlag(flags, "limit");
      const sortRaw = strFlag(flags, "sort")?.trim().toLowerCase();
      let sort: "recent" | "turns" | undefined;
      if (sortRaw !== undefined) {
        if (sortRaw === "recent" || sortRaw === "turns") {
          sort = sortRaw;
        } else {
          process.stderr.write(
            `Invalid --sort value: "${sortRaw}". Expected "recent" or "turns".\n`,
          );
          return 1;
        }
      }
      const hits = await findSessions(vaultDir, {
        query,
        agent: strFlag(flags, "agent"),
        project: strFlag(flags, "project"),
        device: strFlag(flags, "device"),
        since: strFlag(flags, "since"),
        includeSubagents: boolFlag(flags, "subagents"),
        starred: boolFlag(flags, "starred"),
        sort,
        limit: limitRaw ? Number.parseInt(limitRaw, 10) : 20,
      });

      if (boolFlag(flags, "json")) {
        process.stdout.write(`${JSON.stringify(hits, null, 2)}\n`);
        return 0;
      }
      if (boolFlag(flags, "paths")) {
        for (const h of hits) {
          process.stdout.write(`${h.abs_path}\n`);
        }
        return 0;
      }

      if (hits.length === 0) {
        process.stdout.write("No matching sessions found.\n");
        return 0;
      }
      for (const h of hits) {
        const e = h.entry;
        const starBadge = h.starred ? "★ " : "";
        const subBadge = e.lineage?.relation === "spawn" ? " [sub]" : "";
        const date = e.updated_at.slice(0, 16).replace("T", " ");
        process.stdout.write(
          `${starBadge}${e.id}  [${e.agent}${subBadge}]  ${date}  ${e.project_id}  (${formatBytes(e.file_bytes)}, ${e.stats.turns}t/${e.stats.tool_calls}tc)\n`,
        );
        if (e.title) process.stdout.write(`  title: ${e.title}\n`);
        process.stdout.write(`  path:  ${h.abs_path}\n`);
        for (const snip of h.snippets) {
          process.stdout.write(`  match: ${snip}\n`);
        }
      }
      return 0;
    }

    case "star": {
      const id = positionals[0];
      if (!id) {
        process.stderr.write("Usage: xzctx star <session-id-or-prefix>\n");
        return 1;
      }
      const res = starSession(vaultDir, id);
      if (boolFlag(flags, "json")) {
        process.stdout.write(
          `${JSON.stringify(
            {
              id: res.entry.id,
              starred: true,
              starred_at: res.record.starred_at,
              already_starred: res.already_starred,
            },
            null,
            2,
          )}\n`,
        );
        return 0;
      }
      const label = res.entry.title ? ` ("${res.entry.title}")` : "";
      process.stdout.write(
        res.already_starred
          ? `★ Already starred ${res.entry.id}${label}\n`
          : `★ Starred ${res.entry.id}${label}\n`,
      );
      return 0;
    }

    case "unstar": {
      const id = positionals[0];
      if (!id) {
        process.stderr.write("Usage: xzctx unstar <session-id-or-prefix>\n");
        return 1;
      }
      const res = unstarSession(vaultDir, id);
      if (boolFlag(flags, "json")) {
        process.stdout.write(
          `${JSON.stringify(
            { id: res.id, starred: false, removed: res.removed },
            null,
            2,
          )}\n`,
        );
        return 0;
      }
      process.stdout.write(
        res.removed
          ? `Unstarred ${res.id}\n`
          : `Session ${res.id} was not starred\n`,
      );
      return 0;
    }

    case "rm":
    case "delete": {
      const id = positionals[0];
      if (!id) {
        process.stderr.write(`Usage: xzctx ${cmd} <session-id-or-prefix>\n`);
        return 1;
      }
      const res = deleteSession(vaultDir, id);
      if (boolFlag(flags, "json")) {
        process.stdout.write(
          `${JSON.stringify(
            {
              id: res.target.id,
              deleted_count: res.deleted.length,
              deleted: res.deleted,
              removed_paths: res.removed_paths,
            },
            null,
            2,
          )}\n`,
        );
        return 0;
      }
      const subCount = Math.max(0, res.deleted.length - 1);
      const subText = subCount > 0 ? ` + ${subCount} subagent(s)` : "";
      const titleText = res.target.title ? `, "${res.target.title}"` : "";
      process.stdout.write(
        `Deleted ${res.target.id} (${res.target.agent}${titleText})${subText}\n` +
          `  tombstoned in ${path.join(vaultDir, "tombstones.jsonl")} (native agent files untouched)\n` +
          `  restore anytime: xzctx restore ${res.target.id}\n`,
      );
      return 0;
    }

    case "restore": {
      if (boolFlag(flags, "list")) {
        const tombs = loadTombstones(vaultDir);
        if (boolFlag(flags, "json")) {
          process.stdout.write(`${JSON.stringify(tombs, null, 2)}\n`);
          return 0;
        }
        if (tombs.length === 0) {
          process.stdout.write("No tombstoned sessions.\n");
          return 0;
        }
        for (const t of tombs) {
          const date = t.deleted_at.slice(0, 16).replace("T", " ");
          const subTag = t.parent_id ? ` [sub of ${t.parent_id}]` : "";
          process.stdout.write(
            `${t.id}  [${t.agent}${subTag}]  deleted=${date}  device=${t.device}${t.title ? `  "${t.title}"` : ""}\n`,
          );
        }
        return 0;
      }

      const id = positionals[0];
      if (!id) {
        process.stderr.write(
          "Usage: xzctx restore <session-id-or-prefix> [--collect] | xzctx restore --list\n",
        );
        return 1;
      }
      const res = restoreSession(vaultDir, id);
      const agents = Array.from(new Set(res.restored.map((t) => t.agent)));

      let collectReport: Awaited<ReturnType<typeof collectSessions>> | undefined;
      if (boolFlag(flags, "collect")) {
        collectReport = await collectSessions({
          vaultDir,
          agent: agents.join(","),
        });
      }

      if (boolFlag(flags, "json")) {
        process.stdout.write(
          `${JSON.stringify(
            {
              restored_count: res.restored.length,
              restored: res.restored,
              ...(collectReport ? { collect: collectReport } : {}),
            },
            null,
            2,
          )}\n`,
        );
        return 0;
      }

      const main = res.restored[0]!;
      const subCount = Math.max(0, res.restored.length - 1);
      const subText = subCount > 0 ? ` + ${subCount} subagent(s)` : "";
      process.stdout.write(
        `Restored ${main.id}${subText} (removed tombstone(s) & cleared watermarks)\n`,
      );
      if (collectReport) {
        process.stdout.write(
          `Re-collected ${collectReport.totals.collected} session(s) for ${agents.join(", ")}.\n`,
        );
      } else {
        process.stdout.write(
          `Run "xzctx collect --agent ${agents.join(",")}" to re-collect from native storage.\n`,
        );
      }
      return 0;
    }

    case "show":
    case "export": {
      const id = positionals[0];
      if (!id) {
        process.stderr.write(`Usage: xzctx ${cmd} <session-id-or-prefix> [--profile default|slim|dialogue] [--format jsonl|md] [-o file]\n`);
        return 1;
      }
      const { session } = resolveSessionById(vaultDir, id);
      const vaultCfg = loadVaultConfig(vaultDir);
      const profileName = strFlag(flags, "profile");
      const projected = profileName
        ? projectSession(session, resolveProfile(profileName, vaultCfg.profiles))
        : session;
      const format = strFlag(flags, "format") ?? (cmd === "show" ? "md" : "jsonl");
      const output =
        format === "md" || format === "markdown"
          ? exportToMarkdown(projected)
          : serializeCanonicalJsonl(projected);

      const outPath = strFlag(flags, "o", "out");
      if (outPath) {
        fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
        fs.writeFileSync(outPath, output, "utf8");
        process.stdout.write(
          `Exported ${projected.meta.id} (${projected.meta.profile}, ${format}) -> ${path.resolve(outPath)}\n`,
        );
      } else {
        process.stdout.write(output);
      }
      return 0;
    }

    case "sync": {
      const res = syncVault({
        vaultDir,
        noPush: boolFlag(flags, "no-push"),
        dryRun: boolFlag(flags, "dry-run"),
      });
      if (boolFlag(flags, "json")) {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        process.stdout.write(
          `xzctx sync · vault=${res.vault_dir}\n  committed: ${res.committed ? res.commit_message : "no changes"}\n  pulled:    ${res.pulled}\n  merged:    ${res.conflicts_auto_merged.length} conflict(s)\n  pushed:    ${res.pushed}\n  manifest:  ${res.manifest_sessions} sessions indexed\n`,
        );
      }
      return 0;
    }

    case "stats": {
      const manifest = readManifest(vaultDir, true);
      const byAgent = new Map<
        string,
        { sessions: number; subagents: number; bytes: number; turns: number }
      >();
      let totalBytes = 0;
      for (const e of manifest) {
        const cur = byAgent.get(e.agent) ?? {
          sessions: 0,
          subagents: 0,
          bytes: 0,
          turns: 0,
        };
        cur.sessions += 1;
        if (e.lineage?.relation === "spawn") cur.subagents += 1;
        cur.bytes += e.file_bytes;
        cur.turns += e.stats.turns;
        totalBytes += e.file_bytes;
        byAgent.set(e.agent, cur);
      }

      if (boolFlag(flags, "json")) {
        process.stdout.write(
          `${JSON.stringify(
            {
              vault_dir: vaultDir,
              total_sessions: manifest.length,
              total_bytes: totalBytes,
              by_agent: Object.fromEntries(byAgent),
            },
            null,
            2,
          )}\n`,
        );
        return 0;
      }

      process.stdout.write(
        `xzctx stats · vault=${vaultDir} · ${manifest.length} sessions · ${formatBytes(totalBytes)}\n\n`,
      );
      for (const [agent, s] of Array.from(byAgent.entries()).sort(
        (a, b) => b[1].sessions - a[1].sessions,
      )) {
        process.stdout.write(
          `  ${agent.padEnd(13)} sessions=${String(s.sessions).padStart(4)} (sub:${String(s.subagents).padStart(3)})  turns=${String(s.turns).padStart(5)}  size=${formatBytes(s.bytes)}\n`,
        );
      }
      return 0;
    }

    case "web":
    case "ui": {
      const host = strFlag(flags, "host") ?? "127.0.0.1";
      const portRaw = strFlag(flags, "port", "p");
      let explicitPort: number | undefined;
      if (portRaw !== undefined) {
        const parsed = Number.parseInt(portRaw, 10);
        if (
          !/^\d+$/.test(portRaw.trim()) ||
          !Number.isInteger(parsed) ||
          parsed < 0 ||
          parsed > 65535
        ) {
          process.stderr.write(
            `Invalid --port value: "${portRaw}". Expected an integer between 0 and 65535.\n`,
          );
          return 1;
        }
        explicitPort = parsed;
      }

      const syncOnStart = !boolFlag(flags, "no-sync");
      const handle = await startWebServer({
        vaultDir,
        host,
        port: explicitPort,
        portFallback: explicitPort === undefined,
        syncOnStart,
        onBackgroundSyncDone: (report, err) => {
          if (err) {
            process.stderr.write(
              `  background sync failed: ${err instanceof Error ? err.message : String(err)}\n`,
            );
            return;
          }
          if (!report) return;
          const parts: string[] = [];
          if (report.totals.collected > 0) {
            parts.push(`+${report.totals.collected} updated`);
          } else {
            parts.push("up to date");
          }
          if (report.alerts.length > 0) {
            parts.push(`⚠ ${report.alerts.length} schema drift alert(s)`);
          } else {
            parts.push("schema OK");
          }
          process.stdout.write(`  sync: ${parts.join(" · ")}\n`);
          if (report.alerts.length > 0) {
            printDriftAlerts(report.alerts);
          }
        },
      });

      process.stdout.write(
        `xzctx web · listening at ${handle.url}\n  vault: ${handle.vaultDir}${syncOnStart ? "\n  sync: checking for new sessions & schema drift in background..." : ""}\n  Press Ctrl+C to stop\n`,
      );

      if (!boolFlag(flags, "no-open")) {
        openInBrowser(handle.url);
      }

      await new Promise<void>((resolve) => {
        let closing = false;
        const shutdown = () => {
          if (closing) return;
          closing = true;
          process.off("SIGINT", shutdown);
          process.off("SIGTERM", shutdown);
          process.stdout.write("\nStopping xzctx web...\n");
          handle
            .close()
            .catch(() => {})
            .finally(() => resolve());
        };
        process.on("SIGINT", shutdown);
        process.on("SIGTERM", shutdown);
      });

      return 0;
    }

    default:
      process.stderr.write(`Unknown command: "${cmd}"\n\n${HELP_TEXT}`);
      return 1;
  }
}
