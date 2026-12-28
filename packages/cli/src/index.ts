import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  exportToMarkdown,
  formatTurnRanges,
  normalizeTags,
  projectSession,
  resolveProfile,
  serializeCanonicalJsonl,
  type DriftAlert,
} from "@xzctx/contract";
import {
  applyAnnotationToSession,
  auditVault,
  buildSessionHandoff,
  collectSessions,
  deleteSession,
  findSessions,
  initVault,
  listVaultTags,
  loadAnnotationMap,
  loadTombstones,
  loadVaultConfig,
  mergeEffectiveTags,
  readManifest,
  resolveSessionById,
  resolveVaultDir,
  restoreSession,
  runDoctor,
  starSession,
  syncVault,
  unstarSession,
  updateSessionAnnotation,
} from "@xzctx/vault";
import { startWebServer } from "@xzctx/web";

let cachedCliVersion: string | undefined;
function getCliVersion(): string {
  if (cachedCliVersion) return cachedCliVersion;
  try {
    const pkgPath = new URL("../package.json", import.meta.url);
    const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
      version?: string;
    };
    cachedCliVersion = parsed.version ?? "0.1.1";
  } catch {
    cachedCliVersion = "0.1.1";
  }
  return cachedCliVersion;
}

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

function copyTextToClipboard(text: string): boolean {
  const candidates: Array<{ bin: string; args: string[] }> =
    process.platform === "darwin"
      ? [{ bin: "pbcopy", args: [] }]
      : process.platform === "win32"
        ? [{ bin: "clip", args: [] }]
        : [
            { bin: "wl-copy", args: [] },
            { bin: "xclip", args: ["-selection", "clipboard"] },
            { bin: "xsel", args: ["--clipboard", "--input"] },
          ];
  for (const c of candidates) {
    try {
      execFileSync(c.bin, c.args, {
        input: text,
        stdio: ["pipe", "ignore", "ignore"],
        timeout: 2000,
      });
      return true;
    } catch {
      // try next clipboard backend
    }
  }
  return false;
}

function parsePositiveIntFlag(
  raw: string | undefined,
  flagName: string,
): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number.parseInt(raw.trim(), 10);
  if (!/^\d+$/.test(raw.trim()) || !Number.isFinite(n) || n <= 0) {
    throw new Error(
      `Invalid --${flagName} value "${raw}". Expected a positive integer.`,
    );
  }
  return n;
}

interface CommandFlagSpec {
  booleans: ReadonlySet<string>;
  values: ReadonlySet<string>;
}

const COMMON_BOOLEANS = ["help", "h", "json"] as const;
const COMMON_VALUES = ["vault"] as const;

function makeSpec(
  booleans: string[],
  values: string[],
): CommandFlagSpec {
  return {
    booleans: new Set([...COMMON_BOOLEANS, ...booleans]),
    values: new Set([...COMMON_VALUES, ...values]),
  };
}

const COMMAND_FLAG_SPECS: Record<string, CommandFlagSpec> = {
  init: makeSpec([], ["device", "remote"]),
  collect: makeSpec(["dry-run", "force", "strict"], ["agent", "profile", "limit"]),
  doctor: makeSpec(["strict"], ["agent", "sample", "limit"]),
  audit: makeSpec(["staged", "all", "strict"], []),
  find: makeSpec(
    ["paths", "subagents", "starred"],
    ["agent", "project", "device", "tag", "since", "sort", "limit"],
  ),
  star: makeSpec([], []),
  unstar: makeSpec([], []),
  rename: makeSpec(["clear"], []),
  note: makeSpec(["clear"], []),
  tag: makeSpec(["list", "clear"], ["rm", "remove", "set"]),
  annotate: makeSpec(
    ["clear-title", "clear-note", "clear-tags"],
    ["title", "note", "tags", "add-tag", "rm-tag"],
  ),
  rm: makeSpec([], []),
  delete: makeSpec([], []),
  restore: makeSpec(["list", "collect"], []),
  show: makeSpec(
    ["check-git"],
    ["profile", "format", "turns", "eids", "max-chars", "max-tokens", "repo", "o", "out"],
  ),
  export: makeSpec(
    ["check-git"],
    ["profile", "format", "turns", "eids", "max-chars", "max-tokens", "repo", "o", "out"],
  ),
  handoff: makeSpec(
    ["no-git-check", "copy"],
    ["profile", "format", "turns", "eids", "max-chars", "max-tokens", "repo", "o", "out"],
  ),
  sync: makeSpec(["no-push", "dry-run", "force-push-secrets"], []),
  stats: makeSpec([], []),
  web: makeSpec(["no-open", "no-sync"], ["host", "port", "p"]),
  ui: makeSpec(["no-open", "no-sync"], ["host", "port", "p"]),
};

interface FlagEntry {
  value: string;
  order: number;
}

type FlagValue = boolean | FlagEntry[];

function appendFlagValue(
  flags: Record<string, FlagValue>,
  key: string,
  val: string,
  order: number,
): void {
  const prev = flags[key];
  if (Array.isArray(prev)) {
    prev.push({ value: val, order });
  } else {
    flags[key] = [{ value: val, order }];
  }
}

function isKnownFlagToken(
  token: string | undefined,
  spec: CommandFlagSpec | undefined,
): boolean {
  if (!token || !spec) return false;
  if (token.startsWith("--") && token.length > 2) {
    const eq = token.indexOf("=");
    const key = eq !== -1 ? token.slice(2, eq) : token.slice(2);
    return spec.booleans.has(key) || spec.values.has(key);
  }
  if (token.startsWith("-") && token.length === 2) {
    const key = token.slice(1);
    return spec.booleans.has(key) || spec.values.has(key);
  }
  return false;
}

function parseFlags(
  cmd: string,
  args: string[],
): {
  positionals: string[];
  flags: Record<string, FlagValue>;
  error?: string;
} {
  const spec = COMMAND_FLAG_SPECS[cmd];
  const positionals: string[] = [];
  const flags: Record<string, FlagValue> = {};
  let order = 0;

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }

    if (token.startsWith("--") && token.length > 2) {
      const eq = token.indexOf("=");
      const key = eq !== -1 ? token.slice(2, eq) : token.slice(2);
      const inlineVal = eq !== -1 ? token.slice(eq + 1) : undefined;

      if (spec && !spec.booleans.has(key) && !spec.values.has(key)) {
        return {
          positionals,
          flags,
          error: `Unknown option "--${key}" for "xzctx ${cmd}". Run "xzctx --help".`,
        };
      }

      if (spec?.booleans.has(key)) {
        if (inlineVal !== undefined) {
          if (inlineVal === "true" || inlineVal === "1") flags[key] = true;
          else if (inlineVal === "false" || inlineVal === "0") flags[key] = false;
          else {
            return {
              positionals,
              flags,
              error: `Flag "--${key}" does not accept value "${inlineVal}".`,
            };
          }
        } else {
          flags[key] = true;
        }
      } else {
        if (inlineVal !== undefined) {
          appendFlagValue(flags, key, inlineVal, order++);
        } else {
          const next = args[i + 1];
          if (next === undefined || next === "--" || isKnownFlagToken(next, spec)) {
            return {
              positionals,
              flags,
              error: `Option "--${key}" requires a value.`,
            };
          }
          appendFlagValue(flags, key, next, order++);
          i += 1;
        }
      }
    } else if (token.startsWith("-") && token.length === 2) {
      const key = token.slice(1);
      if (spec && !spec.booleans.has(key) && !spec.values.has(key)) {
        return {
          positionals,
          flags,
          error: `Unknown option "-${key}" for "xzctx ${cmd}". Run "xzctx --help".`,
        };
      }
      if (spec?.booleans.has(key)) {
        flags[key] = true;
      } else {
        const next = args[i + 1];
        if (next === undefined || next === "--" || isKnownFlagToken(next, spec)) {
          return {
            positionals,
            flags,
            error: `Option "-${key}" requires a value.`,
          };
        }
        appendFlagValue(flags, key, next, order++);
        i += 1;
      }
    } else if (token.startsWith("-") && token.length > 2) {
      return {
        positionals,
        flags,
        error: `Unknown option "${token}" for "xzctx ${cmd}". Run "xzctx --help".`,
      };
    } else {
      positionals.push(token);
    }
  }
  return { positionals, flags };
}

function strFlag(flags: Record<string, FlagValue>, ...keys: string[]): string | undefined {
  let best: FlagEntry | undefined;
  for (const k of keys) {
    const v = flags[k];
    if (Array.isArray(v) && v.length > 0) {
      const last = v[v.length - 1]!;
      if (!best || last.order > best.order) {
        best = last;
      }
    }
  }
  return best?.value;
}

function listFlag(flags: Record<string, FlagValue>, ...keys: string[]): string[] | undefined {
  const entries: FlagEntry[] = [];
  let seen = false;
  for (const k of keys) {
    const v = flags[k];
    if (Array.isArray(v)) {
      seen = true;
      entries.push(...v);
    }
  }
  if (!seen) return undefined;
  entries.sort((a, b) => a.order - b.order);
  return entries
    .flatMap((e) => e.value.split(","))
    .map((s) => s.trim())
    .filter(Boolean);
}

function boolFlag(flags: Record<string, FlagValue>, ...keys: string[]): boolean {
  return keys.some((k) => flags[k] === true);
}

const HELP_TEXT = `xzctx — Agent-friendly JSONL session vault & cross-device Git sync

Usage:
  xzctx <command> [options]

Commands:
  init [dir]      Initialize a local xzctx vault (default: ~/.xzctx)
  collect         Extract & sanitize sessions from local coding agents
  find [query]    Search sessions by metadata & content (--tag, --starred, --sort recent|turns, --since 7d, --paths)
  show <id>       Print a session in jsonl or md (--profile, --turns 2-5, --max-tokens, --check-git)
  export <id>     Export a session or excerpt to stdout or a file (--turns, --format md|jsonl, -o <path>)
  handoff <id>    Build an agent handoff packet from selected turns (--turns, --max-tokens, --copy, -o <path>)
  rename <id>     Set or clear a custom session title (stored in Git-tracked annotations.jsonl)
  note <id>       View, set, or clear a session remark/note (--clear)
  tag <id>        Manage session tags (<tags...>, --rm <tags>, --set <tags>, --clear, or tag --list)
  annotate <id>   Update title, note, and tags together (--title, --note, --tags, --add-tag, --rm-tag)
  star <id>       Star / pin a session (stored in Git-tracked stars.jsonl)
  unstar <id>     Remove star from a session
  rm <id>         Safely delete a session via tombstone (alias: delete; native files untouched)
  restore <id>    Remove tombstone so a deleted session can be re-collected (--list, --collect)
  sync            Commit sessions/ & root state, auto-merge conflicts, audit secrets, and push via Git
  audit           Scan vaulted sessions for leaked secrets, custom rules, or unstripped home paths
  doctor          Audit native agent formats for schema drift, silent drops, or new file types
  stats           Show vault session counts & storage breakdown by agent
  web             Launch local web session viewer & REST API (alias: ui; --port, --host, --no-open, --no-sync)

Common Options:
  --vault <dir>   Override vault directory (or set XZCTX_VAULT_DIR)
  --agent <list>  Filter by agent(s), e.g. claude-code,codex,opencode,gemini-cli
  --profile <p>   Retention profile: default | slim | dialogue | <custom>
  --strict        Exit non-zero (code 2) on high-severity drift (collect/doctor) or secret findings (audit)
  --json          Machine-readable JSON output
  --help, -h      Show help
  --version, -v   Show version
`;

export async function runCli(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
    process.stdout.write(HELP_TEXT);
    return 0;
  }
  if (cmd === "--version" || cmd === "-v") {
    process.stdout.write(`xzctx ${getCliVersion()}\n`);
    return 0;
  }

  if (!COMMAND_FLAG_SPECS[cmd]) {
    process.stderr.write(`Unknown command: "${cmd}"\n\n${HELP_TEXT}`);
    return 1;
  }

  const parsed = parseFlags(cmd, rest);
  if (parsed.error) {
    process.stderr.write(`xzctx error: ${parsed.error}\n`);
    return 1;
  }
  const { positionals, flags } = parsed;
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
        if (res.remote) {
          process.stdout.write(
            `  note: ensure this remote Git repository is PRIVATE before running "xzctx sync".\n`,
          );
        }
      }
      return 0;
    }

    case "collect": {
      const agentList = listFlag(flags, "agent");
      if (agentList !== undefined && agentList.length === 0) {
        process.stderr.write(
          'xzctx error: Option "--agent" requires at least one agent name.\n',
        );
        return 1;
      }
      const limitRaw = strFlag(flags, "limit");
      const report = await collectSessions({
        vaultDir,
        agent: agentList?.join(","),
        profile: strFlag(flags, "profile"),
        dryRun: boolFlag(flags, "dry-run"),
        force: boolFlag(flags, "force"),
        limit: limitRaw ? Number.parseInt(limitRaw, 10) : undefined,
      });

      if (boolFlag(flags, "json")) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      } else {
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
      }

      if (
        boolFlag(flags, "strict") &&
        report.alerts.some((a) => a.severity === "error")
      ) {
        return 2;
      }
      return 0;
    }

    case "doctor": {
      const agentList = listFlag(flags, "agent");
      if (agentList !== undefined && agentList.length === 0) {
        process.stderr.write(
          'xzctx error: Option "--agent" requires at least one agent name.\n',
        );
        return 1;
      }
      const sampleRaw = strFlag(flags, "sample", "limit");
      const doc = await runDoctor({
        vaultDir,
        agent: agentList?.join(","),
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

    case "audit": {
      const stagedOnly = boolFlag(flags, "staged") && !boolFlag(flags, "all");
      const report = auditVault({ vaultDir, stagedOnly });
      if (boolFlag(flags, "json")) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      } else {
        process.stdout.write(
          `xzctx audit · scope=${report.scope} · scanned=${report.files_scanned} file(s) · high=${report.high_count} · medium=${report.medium_count}\n`,
        );
        if (report.findings.length === 0) {
          process.stdout.write("Privacy Audit: CLEAN (0 findings)\n");
        } else {
          for (const f of report.findings.slice(0, 50)) {
            const tag = f.severity === "high" ? "HIGH" : "MED ";
            process.stdout.write(
              `  [${tag}] ${f.rel_path}:${f.line} · ${f.rule} · ${f.sample}\n`,
            );
          }
          if (report.findings.length > 50) {
            process.stdout.write(
              `  ... and ${report.findings.length - 50} more finding(s) (use --json for full list)\n`,
            );
          }
        }
      }
      if (boolFlag(flags, "strict") && report.high_count > 0) {
        return 2;
      }
      return 0;
    }

    case "find": {
      const agentList = listFlag(flags, "agent");
      if (agentList !== undefined && agentList.length === 0) {
        process.stderr.write(
          'xzctx error: Option "--agent" requires at least one agent name.\n',
        );
        return 1;
      }
      const tagList = listFlag(flags, "tag");
      const normalizedTags =
        tagList !== undefined ? normalizeTags(tagList) : undefined;
      if (normalizedTags !== undefined && normalizedTags.length === 0) {
        process.stderr.write(
          'xzctx error: Option "--tag" requires at least one valid tag.\n',
        );
        return 1;
      }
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
        agent: agentList?.join(","),
        project: strFlag(flags, "project"),
        device: strFlag(flags, "device"),
        tag: normalizedTags?.join(","),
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
        const tagPart =
          e.tags && e.tags.length > 0
            ? `  [${e.tags.map((t) => `#${t}`).join(" ")}]`
            : "";
        process.stdout.write(
          `${starBadge}${e.id}  [${e.agent}${subBadge}]  ${date}  ${e.project_id}  (${formatBytes(e.file_bytes)}, ${e.stats.turns}t/${e.stats.tool_calls}tc)${tagPart}\n`,
        );
        if (e.title) process.stdout.write(`  title: ${e.title}\n`);
        if (h.note) {
          const flatNote = h.note.replace(/\s+/g, " ").trim();
          process.stdout.write(
            `  note:  ${flatNote.length > 120 ? `${flatNote.slice(0, 120)}…` : flatNote}\n`,
          );
        }
        process.stdout.write(`  path:  ${h.abs_path}\n`);
        for (const snip of h.snippets) {
          process.stdout.write(`  match: ${snip}\n`);
        }
      }
      return 0;
    }

    case "rename": {
      const id = positionals[0];
      const clear = boolFlag(flags, "clear");
      const newTitle = positionals.slice(1).join(" ").trim();
      if (!id || (!clear && !newTitle)) {
        process.stderr.write(
          'Usage: xzctx rename <session-id-or-prefix> "<new-title>" | xzctx rename <id> --clear\n',
        );
        return 1;
      }
      const res = updateSessionAnnotation(vaultDir, id, {
        title: clear ? null : newTitle,
      });
      if (boolFlag(flags, "json")) {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
        return 0;
      }
      process.stdout.write(
        clear
          ? `Cleared custom title for ${res.id}${res.effective_title ? ` (reverted to "${res.effective_title}")` : ""}\n`
          : `Renamed ${res.id} -> "${res.effective_title}"\n`,
      );
      return 0;
    }

    case "note": {
      const id = positionals[0];
      if (!id) {
        process.stderr.write(
          'Usage: xzctx note <session-id-or-prefix> ["<note-text>" | --clear]\n',
        );
        return 1;
      }
      const clear = boolFlag(flags, "clear");
      const noteText = positionals.slice(1).join(" ").trim();
      if (!clear && !noteText) {
        // Read-only view of current note & annotation
        const { entry } = resolveSessionById(vaultDir, id);
        const ann = loadAnnotationMap(vaultDir).get(entry.id) ?? null;
        if (boolFlag(flags, "json")) {
          process.stdout.write(
            `${JSON.stringify({ id: entry.id, annotation: ann }, null, 2)}\n`,
          );
          return 0;
        }
        if (ann?.note) {
          process.stdout.write(`${ann.note}\n`);
        } else {
          process.stdout.write(`No note recorded for ${entry.id}.\n`);
        }
        return 0;
      }
      const res = updateSessionAnnotation(vaultDir, id, {
        note: clear ? null : noteText,
      });
      if (boolFlag(flags, "json")) {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
        return 0;
      }
      process.stdout.write(
        clear
          ? `Cleared note for ${res.id}\n`
          : `Saved note for ${res.id}\n`,
      );
      return 0;
    }

    case "tag": {
      if (boolFlag(flags, "list") && positionals.length === 0) {
        const tags = listVaultTags(vaultDir);
        if (boolFlag(flags, "json")) {
          process.stdout.write(`${JSON.stringify(tags, null, 2)}\n`);
          return 0;
        }
        if (tags.length === 0) {
          process.stdout.write("No tags in vault yet.\n");
          return 0;
        }
        for (const t of tags) {
          process.stdout.write(
            `#${t.tag.padEnd(24)} ${String(t.sessions).padStart(4)} session(s)\n`,
          );
        }
        return 0;
      }

      const id = positionals[0];
      if (!id) {
        process.stderr.write(
          "Usage: xzctx tag <id> <tag1> [tag2...] | xzctx tag <id> --rm <tags> | xzctx tag <id> --set <tags> | xzctx tag <id> --clear | xzctx tag --list\n",
        );
        return 1;
      }

      const clear = boolFlag(flags, "clear");
      const setTags = listFlag(flags, "set");
      const rmTags = listFlag(flags, "rm", "remove");
      const posTags = positionals
        .slice(1)
        .flatMap((t) => t.split(","))
        .map((t) => t.trim())
        .filter(Boolean);

      if (!clear && setTags === undefined && rmTags === undefined && posTags.length === 0) {
        const { entry } = resolveSessionById(vaultDir, id);
        const ann = loadAnnotationMap(vaultDir).get(entry.id);
        const tags = mergeEffectiveTags(entry.tags, ann?.tags);
        if (boolFlag(flags, "json")) {
          process.stdout.write(
            `${JSON.stringify({ id: entry.id, tags }, null, 2)}\n`,
          );
          return 0;
        }
        process.stdout.write(
          tags.length > 0
            ? `${entry.id}: ${tags.map((t) => `#${t}`).join(" ")}\n`
            : `${entry.id}: (no tags)\n`,
        );
        return 0;
      }

      const res = updateSessionAnnotation(vaultDir, id, {
        ...(clear ? { tags: [] } : setTags !== undefined ? { tags: setTags } : {}),
        ...(posTags.length > 0 ? { addTags: posTags } : {}),
        ...(rmTags !== undefined ? { removeTags: rmTags } : {}),
      });

      if (boolFlag(flags, "json")) {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
        return 0;
      }
      process.stdout.write(
        res.effective_tags.length > 0
          ? `Tags for ${res.id}: ${res.effective_tags.map((t) => `#${t}`).join(" ")}\n`
          : `Cleared tags for ${res.id}\n`,
      );
      return 0;
    }

    case "annotate": {
      const id = positionals[0];
      if (!id) {
        process.stderr.write(
          'Usage: xzctx annotate <id> [--title "<t>" | --clear-title] [--note "<n>" | --clear-note] [--tags a,b | --add-tag a | --rm-tag b | --clear-tags]\n',
        );
        return 1;
      }
      const titleFlag = strFlag(flags, "title");
      const noteFlag = strFlag(flags, "note");
      const tagsFlag = listFlag(flags, "tags");
      const addTagFlag = listFlag(flags, "add-tag");
      const rmTagFlag = listFlag(flags, "rm-tag");
      const clearTitle = boolFlag(flags, "clear-title");
      const clearNote = boolFlag(flags, "clear-note");
      const clearTags = boolFlag(flags, "clear-tags");

      if (
        titleFlag === undefined &&
        noteFlag === undefined &&
        tagsFlag === undefined &&
        addTagFlag === undefined &&
        rmTagFlag === undefined &&
        !clearTitle &&
        !clearNote &&
        !clearTags
      ) {
        const { entry } = resolveSessionById(vaultDir, id);
        const ann = loadAnnotationMap(vaultDir).get(entry.id) ?? null;
        const effectiveTags = mergeEffectiveTags(entry.tags, ann?.tags);
        if (boolFlag(flags, "json")) {
          process.stdout.write(
            `${JSON.stringify(
              {
                id: entry.id,
                effective_title: ann?.title ?? entry.title,
                original_title: entry.title,
                custom_title: ann?.title,
                note: ann?.note,
                tags: effectiveTags,
                annotation: ann,
              },
              null,
              2,
            )}\n`,
          );
          return 0;
        }
        process.stdout.write(
          `${entry.id}\n  title: ${ann?.title ?? entry.title ?? "(untitled)"}${ann?.title && entry.title ? ` (original: ${entry.title})` : ""}\n  tags:  ${effectiveTags.length > 0 ? effectiveTags.map((t) => `#${t}`).join(" ") : "(none)"}\n  note:  ${ann?.note ?? "(none)"}\n`,
        );
        return 0;
      }

      const res = updateSessionAnnotation(vaultDir, id, {
        ...(clearTitle ? { title: null } : titleFlag !== undefined ? { title: titleFlag } : {}),
        ...(clearNote ? { note: null } : noteFlag !== undefined ? { note: noteFlag } : {}),
        ...(clearTags ? { tags: [] } : tagsFlag !== undefined ? { tags: tagsFlag } : {}),
        ...(addTagFlag !== undefined ? { addTags: addTagFlag } : {}),
        ...(rmTagFlag !== undefined ? { removeTags: rmTagFlag } : {}),
      });

      if (boolFlag(flags, "json")) {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
        return 0;
      }
      process.stdout.write(
        `Updated annotation for ${res.id}\n  title: ${res.effective_title ?? "(untitled)"}\n  tags:  ${res.effective_tags.length > 0 ? res.effective_tags.map((t) => `#${t}`).join(" ") : "(none)"}\n  note:  ${res.note ?? "(none)"}\n`,
      );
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
          const relLabel = t.relation && t.relation !== "spawn" ? t.relation : "sub";
          const subTag = t.parent_id ? ` [${relLabel} of ${t.parent_id}]` : "";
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
    case "export":
    case "handoff": {
      const id = positionals[0];
      if (!id) {
        process.stderr.write(
          `Usage: xzctx ${cmd} <session-id-or-prefix> [--turns 2-5|last:3] [--eids e1,e2] [--profile default|slim|dialogue] [--format md|jsonl] [--max-chars N | --max-tokens N] ${cmd === "handoff" ? "[--no-git-check] [--copy] " : "[--check-git] "}[-o file]\n`,
        );
        return 1;
      }

      const formatRaw = (
        strFlag(flags, "format") ?? (cmd === "export" ? "jsonl" : "md")
      )
        .trim()
        .toLowerCase();
      if (formatRaw !== "md" && formatRaw !== "markdown" && formatRaw !== "jsonl") {
        process.stderr.write(
          `Unsupported --format "${formatRaw}". Expected "md" or "jsonl".\n`,
        );
        return 1;
      }
      const format: "md" | "jsonl" = formatRaw === "jsonl" ? "jsonl" : "md";

      const turnsList = listFlag(flags, "turns");
      const turnsSpec = turnsList !== undefined ? turnsList.join(",") : undefined;
      const eidsList = listFlag(flags, "eids");
      const maxChars = parsePositiveIntFlag(strFlag(flags, "max-chars"), "max-chars");
      const maxTokens = parsePositiveIntFlag(strFlag(flags, "max-tokens"), "max-tokens");
      const profileName = strFlag(flags, "profile");
      const repoDir = strFlag(flags, "repo");
      const checkGit =
        cmd === "handoff"
          ? !boolFlag(flags, "no-git-check")
          : boolFlag(flags, "check-git");

      const useHandoffPipeline =
        cmd === "handoff" ||
        turnsSpec !== undefined ||
        eidsList !== undefined ||
        maxChars !== undefined ||
        maxTokens !== undefined ||
        checkGit;

      if (useHandoffPipeline) {
        const res = buildSessionHandoff(vaultDir, id, {
          profile: profileName,
          format,
          turns: turnsSpec,
          eids: eidsList,
          maxChars,
          maxTokens,
          checkGit,
          repoDir,
        });

        const outPath = strFlag(flags, "o", "out");
        const wantCopy = cmd === "handoff" && boolFlag(flags, "copy");
        let copied = false;
        if (wantCopy) {
          copied = copyTextToClipboard(res.content);
        }

        if (outPath) {
          fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
          fs.writeFileSync(outPath, res.content, "utf8");
        }

        if (boolFlag(flags, "json")) {
          process.stdout.write(
            `${JSON.stringify(
              {
                ...res,
                ...(outPath ? { output_path: path.resolve(outPath) } : {}),
                ...(wantCopy ? { copied } : {}),
              },
              null,
              2,
            )}\n`,
          );
          return 0;
        }

        if (outPath || wantCopy) {
          const scopeStr =
            res.selected_turns.length < res.total_turns
              ? `turns ${formatTurnRanges(res.selected_turns) || res.selected_events + " ev"} of ${res.total_turns}`
              : `${res.total_turns} turns`;
          const gitStr = res.git_drift?.checked
            ? ` · git: ${res.git_drift.stale_count} changed, ${res.git_drift.unchanged_count} clean`
            : "";
          const trimStr = res.trimmed
            ? ` · trimmed (${res.trim_notes.join(", ")})`
            : "";
          if (outPath) {
            process.stdout.write(
              `Saved ${res.id} (${scopeStr}, ~${res.approx_tokens} tok${trimStr}${gitStr}) -> ${path.resolve(outPath)}\n`,
            );
          }
          if (wantCopy) {
            process.stdout.write(
              copied
                ? `Copied handoff (${scopeStr}, ~${res.approx_tokens} tok${gitStr}) to clipboard\n`
                : `Warning: clipboard utility unavailable; pass -o <file> or omit --copy to print to stdout.\n`,
            );
          }
        } else {
          process.stdout.write(res.content);
        }
        return 0;
      }

      const { session: rawSession } = resolveSessionById(vaultDir, id);
      const ann = loadAnnotationMap(vaultDir).get(rawSession.meta.id);
      const annotated = applyAnnotationToSession(rawSession, ann);
      const vaultCfg = loadVaultConfig(vaultDir);
      const projected = profileName
        ? projectSession(annotated, resolveProfile(profileName, vaultCfg.profiles))
        : annotated;
      const output =
        format === "md"
          ? exportToMarkdown(projected, {
              title: ann?.title ?? projected.meta.title,
              note: ann?.note,
              tags: mergeEffectiveTags(projected.meta.tags, ann?.tags),
            })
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
        forcePushSecrets: boolFlag(flags, "force-push-secrets"),
      });
      if (boolFlag(flags, "json")) {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        const dedupLine =
          res.deduplicated_sessions && res.deduplicated_sessions.length > 0
            ? `\n  deduped:   ${res.deduplicated_sessions.length} session(s)`
            : "";
        process.stdout.write(
          `xzctx sync · vault=${res.vault_dir}\n  committed: ${res.committed ? res.commit_message : "no changes"}\n  pulled:    ${res.pulled}\n  merged:    ${res.conflicts_auto_merged.length} conflict(s)${dedupLine}\n  pushed:    ${res.pushed}\n  manifest:  ${res.manifest_sessions} sessions indexed\n`,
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
        const parsedPort = Number.parseInt(portRaw, 10);
        if (
          !/^\d+$/.test(portRaw.trim()) ||
          !Number.isInteger(parsedPort) ||
          parsedPort < 0 ||
          parsedPort > 65535
        ) {
          process.stderr.write(
            `Invalid --port value: "${portRaw}". Expected an integer between 0 and 65535.\n`,
          );
          return 1;
        }
        explicitPort = parsedPort;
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
              `  background collect failed: ${err instanceof Error ? err.message : String(err)}\n`,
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
          process.stdout.write(`  collect: ${parts.join(" · ")}\n`);
          if (report.alerts.length > 0) {
            printDriftAlerts(report.alerts);
          }
        },
      });

      process.stdout.write(
        `xzctx web · listening at ${handle.url}\n  vault: ${handle.vaultDir}${syncOnStart ? "\n  collect: checking for new sessions & schema drift in background..." : ""}\n  Press Ctrl+C to stop\n`,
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
