import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CONTRACT_VERSION,
  serializeCanonicalJsonl,
  type CanonicalSession,
} from "@xzctx/contract";
import {
  getDeviceConfigPath,
  initVault,
  rebuildManifest,
  saveHealthSnapshot,
} from "@xzctx/vault";

const CLI_BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "bin.js");

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeSession(
  vaultDir: string,
  relPath: string,
  session: CanonicalSession,
): void {
  const abs = path.join(vaultDir, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, serializeCanonicalJsonl(session), "utf8");
}

function captureCli(
  argv: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [CLI_BIN, ...argv],
      { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const e = err as { code?: number | string } | null;
        const code =
          e === null ? 0 : typeof e.code === "number" ? e.code : 1;
        resolve({ code, stdout: stdout ?? "", stderr: stderr ?? "" });
      },
    );
  });
}

describe("@xzctx/cli star, delete/rm, restore, audit, flag hygiene, and find filters", () => {
  it("supports star, unstar, find --starred --sort turns, rm/delete, and restore --list/<id>", async () => {
    const tmp = makeTempDir("xzctx-cli-test-");
    const vaultDir = path.join(tmp, "vault");
    initVault({ vaultDir, device: "cli-mac", initGit: false });

    writeSession(
      vaultDir,
      "sessions/codex/2026-12/20261223-1000__recent-short__1111aaaa.jsonl",
      {
        meta: {
          v: CONTRACT_VERSION,
          type: "meta",
          id: "ses_1111aaaa0001",
          native_id: "cx-1",
          agent: "codex",
          device: "cli-mac",
          project_id: "github.com/acme/demo",
          title: "Recent short session",
          stats: { events: 2, turns: 1, tool_calls: 0, subagents: 0 },
          profile: "default",
          created_at: "2026-12-23T10:00:00.000Z",
          updated_at: "2026-12-23T10:05:00.000Z",
        },
        events: [
          { eid: "e1", seq: 1, type: "user", text: "Hi" },
          { eid: "e2", seq: 2, type: "assistant", text: "Hello" },
        ],
      },
    );

    writeSession(
      vaultDir,
      "sessions/claude-code/2026-12/20261220-0800__deep-thread__2222bbbb.jsonl",
      {
        meta: {
          v: CONTRACT_VERSION,
          type: "meta",
          id: "ses_2222bbbb0002",
          native_id: "cc-2",
          agent: "claude-code",
          device: "cli-mac",
          project_id: "github.com/acme/demo",
          title: "Deep multi-turn thread",
          stats: { events: 10, turns: 5, tool_calls: 2, subagents: 0 },
          profile: "default",
          created_at: "2026-12-20T08:00:00.000Z",
          updated_at: "2026-12-20T09:00:00.000Z",
        },
        events: [
          { eid: "d1", seq: 1, type: "user", text: "Turn 1" },
          { eid: "d2", seq: 2, type: "assistant", text: "Reply 1" },
        ],
      },
    );

    rebuildManifest(vaultDir);

    // star
    const rStar = await captureCli(["star", "2222bbbb", "--vault", vaultDir, "--json"]);
    assert.equal(rStar.code, 0);
    const starJson = JSON.parse(rStar.stdout) as { id: string; starred: boolean };
    assert.equal(starJson.id, "ses_2222bbbb0002");
    assert.equal(starJson.starred, true);

    // find --starred
    const rFindStarred = await captureCli(["find", "--starred", "--vault", vaultDir]);
    assert.equal(rFindStarred.code, 0);
    assert.ok(rFindStarred.stdout.includes("★ ses_2222bbbb0002"));
    assert.equal(rFindStarred.stdout.includes("ses_1111aaaa0001"), false);

    // find --sort turns --json
    const rFindTurns = await captureCli([
      "find",
      "--sort",
      "turns",
      "--vault",
      vaultDir,
      "--json",
    ]);
    assert.equal(rFindTurns.code, 0);
    const turnsHits = JSON.parse(rFindTurns.stdout) as Array<{
      entry: { id: string };
      starred: boolean;
    }>;
    assert.deepEqual(
      turnsHits.map((h) => h.entry.id),
      ["ses_2222bbbb0002", "ses_1111aaaa0001"],
    );
    assert.equal(turnsHits[0]!.starred, true);
    assert.equal(turnsHits[1]!.starred, false);

    // invalid --sort returns exit code 1
    const rBadSort = await captureCli(["find", "--sort", "bogus", "--vault", vaultDir]);
    assert.equal(rBadSort.code, 1);

    // unstar
    const rUnstar = await captureCli(["unstar", "2222bbbb", "--vault", vaultDir]);
    assert.equal(rUnstar.code, 0);
    assert.ok(rUnstar.stdout.includes("Unstarred ses_2222bbbb0002"));

    // rm (and alias delete)
    const rRm = await captureCli(["rm", "1111aaaa", "--vault", vaultDir, "--json"]);
    assert.equal(rRm.code, 0);
    const rmJson = JSON.parse(rRm.stdout) as { id: string; deleted_count: number };
    assert.equal(rmJson.id, "ses_1111aaaa0001");
    assert.equal(rmJson.deleted_count, 1);

    const rDel = await captureCli(["delete", "2222bbbb", "--vault", vaultDir]);
    assert.equal(rDel.code, 0);
    assert.ok(rDel.stdout.includes("Deleted ses_2222bbbb0002"));

    // restore --list
    const rList = await captureCli(["restore", "--list", "--vault", vaultDir, "--json"]);
    assert.equal(rList.code, 0);
    const tombs = JSON.parse(rList.stdout) as Array<{ id: string }>;
    assert.equal(tombs.length, 2);

    // restore <id>
    const rRestore = await captureCli(["restore", "1111aaaa", "--vault", vaultDir]);
    assert.equal(rRestore.code, 0);
    assert.ok(rRestore.stdout.includes("Restored ses_1111aaaa0001"));

    const rListAfter = await captureCli(["restore", "--list", "--vault", vaultDir, "--json"]);
    assert.equal((JSON.parse(rListAfter.stdout) as Array<{ id: string }>).length, 1);

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("runs real-adapter collect -> rm -> collect (blocked) -> restore --collect end-to-end without mutating native files", async () => {
    const tmp = makeTempDir("xzctx-cli-real-adapter-");
    const vaultDir = path.join(tmp, "vault");
    const fakeClaudeRoot = path.join(tmp, "fake-claude", "projects", "-tmp-demo");
    fs.mkdirSync(fakeClaudeRoot, { recursive: true });

    const nativeFile = path.join(fakeClaudeRoot, "real-cc-uuid-1.jsonl");
    const nativePayload = [
      JSON.stringify({
        type: "user",
        sessionId: "real-cc-uuid-1",
        uuid: "u-1",
        timestamp: "2026-12-23T10:00:00.000Z",
        cwd: "/tmp/demo",
        message: { role: "user", content: "Explain tombstone restoration" },
      }),
      JSON.stringify({
        type: "assistant",
        sessionId: "real-cc-uuid-1",
        uuid: "a-1",
        timestamp: "2026-12-23T10:00:05.000Z",
        message: {
          role: "assistant",
          model: "claude-sonnet-4",
          content: [{ type: "text", text: "Tombstones block resurrection until restored." }],
        },
      }),
    ].join("\n") + "\n";
    fs.writeFileSync(nativeFile, nativePayload, "utf8");

    initVault({ vaultDir, device: "cli-real", initGit: false });
    // Point claude-code adapter exclusively to our isolated temp directory
    const devCfgPath = getDeviceConfigPath(vaultDir);
    const devCfg = JSON.parse(fs.readFileSync(devCfgPath, "utf8")) as Record<string, unknown>;
    devCfg.agent_roots = { "claude-code": [path.join(tmp, "fake-claude", "projects")] };
    fs.writeFileSync(devCfgPath, `${JSON.stringify(devCfg, null, 2)}\n`, "utf8");

    // 1. Collect via real ClaudeCodeAdapter
    const rCol1 = await captureCli(["collect", "--agent", "claude-code", "--vault", vaultDir, "--json"]);
    assert.equal(rCol1.code, 0);
    const col1 = JSON.parse(rCol1.stdout) as { totals: { collected: number } };
    assert.equal(col1.totals.collected, 1);

    const rFind1 = await captureCli(["find", "--vault", vaultDir, "--json"]);
    const found1 = JSON.parse(rFind1.stdout) as Array<{ entry: { id: string } }>;
    assert.equal(found1.length, 1);
    const sessionId = found1[0]!.entry.id;

    // 2. Delete via CLI rm -> native file MUST remain untouched
    const rRm = await captureCli(["rm", sessionId, "--vault", vaultDir]);
    assert.equal(rRm.code, 0);
    assert.equal(fs.readFileSync(nativeFile, "utf8"), nativePayload);

    // 3. Collect again (even with --force) MUST NOT resurrect
    const rCol2 = await captureCli(["collect", "--agent", "claude-code", "--force", "--vault", vaultDir]);
    assert.equal(rCol2.code, 0);
    assert.ok(rCol2.stdout.includes("deleted=1"));
    const rFind2 = await captureCli(["find", "--vault", vaultDir, "--json"]);
    assert.equal((JSON.parse(rFind2.stdout) as unknown[]).length, 0);

    // 4. Restore with --collect re-imports via real ClaudeCodeAdapter
    const rRestore = await captureCli(["restore", sessionId, "--collect", "--vault", vaultDir, "--json"]);
    assert.equal(rRestore.code, 0);
    const restJson = JSON.parse(rRestore.stdout) as {
      restored_count: number;
      collect?: { totals: { collected: number } };
    };
    assert.equal(restJson.restored_count, 1);
    assert.equal(restJson.collect?.totals.collected, 1);

    const rFind3 = await captureCli(["find", "--vault", vaultDir, "--json"]);
    const found3 = JSON.parse(rFind3.stdout) as Array<{ entry: { id: string } }>;
    assert.equal(found3.length, 1);
    assert.equal(found3[0]!.entry.id, sessionId);

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("reports dynamic version from package.json and rejects unknown/typo flags cleanly", async () => {
    const pkg = JSON.parse(
      fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as { version: string };

    const ver = await captureCli(["--version"]);
    assert.equal(ver.code, 0);
    assert.equal(ver.stdout.trim(), `xzctx ${pkg.version}`);

    const typo = await captureCli(["collect", "--agents", "codex"]);
    assert.equal(typo.code, 1);
    assert.match(typo.stderr, /Unknown option "--agents"/);

    const missingVal = await captureCli(["find", "--agent", "--json"]);
    assert.equal(missingVal.code, 1);
    assert.match(missingVal.stderr, /Option "--agent" requires a value/);
  });

  it("runs xzctx audit --strict and exits 0 on clean vault, 2 on leaked secret", async () => {
    const tmp = makeTempDir("xzctx-cli-audit-");
    try {
      initVault({ vaultDir: tmp, device: "test-mac", initGit: false });
      const sessRel = "sessions/codex/2026-12/20261224-1000__clean__11112222.jsonl";
      writeSession(tmp, sessRel, {
        meta: {
          v: CONTRACT_VERSION,
          type: "meta",
          id: "ses_111122223333",
          native_id: "n1",
          agent: "codex",
          device: "test-mac",
          project_id: "github.com/acme/demo",
          stats: { events: 1, turns: 1, tool_calls: 0, subagents: 0 },
          profile: "default",
          created_at: "2026-12-24T10:00:00.000Z",
          updated_at: "2026-12-24T10:00:00.000Z",
        },
        events: [{ eid: "e1", seq: 1, type: "user", text: "Hello clean world" }],
      });
      rebuildManifest(tmp);

      const cleanRes = await captureCli(["audit", "--vault", tmp, "--strict", "--json"]);
      assert.equal(cleanRes.code, 0);
      assert.equal(JSON.parse(cleanRes.stdout).clean, true);

      // Inject a leaked token -> strict audit exits 2 even with --json!
      const absPath = path.join(tmp, sessRel);
      const fakeGhToken = ["ghp", "1234567890abcdefghijklmnop"].join("_");
      fs.writeFileSync(
        absPath,
        fs
          .readFileSync(absPath, "utf8")
          .replace("Hello clean world", `Leak ${fakeGhToken}`),
        "utf8",
      );
      const leakRes = await captureCli(["audit", "--vault", tmp, "--strict", "--json"]);
      assert.equal(leakRes.code, 2);
      assert.ok(JSON.parse(leakRes.stdout).high_count >= 1);

      // Staged audit on Git repo must read index content (even after worktree is cleaned) and handle Chinese filenames
      execFileSync("git", ["init", "-b", "main"], { cwd: tmp, stdio: "ignore" });
      execFileSync("git", ["config", "core.quotepath", "true"], { cwd: tmp });
      const cjkRel = "sessions/codex/2026-12/20261224-1001__中文审计__22223333.jsonl";
      writeSession(tmp, cjkRel, {
        meta: {
          v: CONTRACT_VERSION,
          type: "meta",
          id: "ses_222233334444",
          native_id: "n2",
          agent: "codex",
          device: "test-mac",
          project_id: "github.com/acme/demo",
          stats: { events: 1, turns: 1, tool_calls: 0, subagents: 0 },
          profile: "default",
          created_at: "2026-12-24T10:01:00.000Z",
          updated_at: "2026-12-24T10:01:00.000Z",
        },
        events: [{ eid: "e2", seq: 1, type: "user", text: `Staged ${fakeGhToken}` }],
      });
      execFileSync("git", ["add", "--", cjkRel], { cwd: tmp });
      // Overwrite worktree with clean text without re-staging
      writeSession(tmp, cjkRel, {
        meta: {
          v: CONTRACT_VERSION,
          type: "meta",
          id: "ses_222233334444",
          native_id: "n2",
          agent: "codex",
          device: "test-mac",
          project_id: "github.com/acme/demo",
          stats: { events: 1, turns: 1, tool_calls: 0, subagents: 0 },
          profile: "default",
          created_at: "2026-12-24T10:01:00.000Z",
          updated_at: "2026-12-24T10:01:00.000Z",
        },
        events: [{ eid: "e2", seq: 1, type: "user", text: "Cleaned worktree only" }],
      });
      const stagedLeakRes = await captureCli(["audit", "--vault", tmp, "--staged", "--strict", "--json"]);
      assert.equal(stagedLeakRes.code, 2);
      const stagedReport = JSON.parse(stagedLeakRes.stdout) as { files_scanned: number; high_count: number };
      assert.equal(stagedReport.files_scanned, 1);
      assert.ok(stagedReport.high_count >= 1);

      // Infeasible JSONL handoff budget via CLI fails clearly with non-zero exit code
      const tinyJsonlRes = await captureCli([
        "handoff",
        "ses_111122223333",
        "--vault",
        tmp,
        "--format",
        "jsonl",
        "--max-chars",
        "150",
        "--no-git-check",
      ]);
      assert.equal(tinyJsonlRes.code, 1);
      assert.match(tinyJsonlRes.stderr, /Budget too small for valid JSONL/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("exits with code 2 for xzctx collect --json --strict when high-severity drift alerts occur", async () => {
    const tmp = makeTempDir("xzctx-cli-strict-");
    const emptyRoot = path.join(tmp, "empty-agent-dir");
    fs.mkdirSync(emptyRoot, { recursive: true });
    try {
      initVault({ vaultDir: tmp, device: "test-mac", initGit: false });
      const devPath = getDeviceConfigPath(tmp);
      const devCfg = JSON.parse(fs.readFileSync(devPath, "utf8")) as Record<string, unknown>;
      devCfg.agent_roots = { pi: [emptyRoot] };
      fs.writeFileSync(devPath, `${JSON.stringify(devCfg, null, 2)}\n`, "utf8");

      saveHealthSnapshot(
        tmp,
        [
          {
            agent: "pi",
            discovered: 5,
            collected: 5,
            subagents: 0,
            skipped_unchanged: 0,
            skipped_empty: 0,
            errors: 0,
            raw_bytes: 1000,
            vault_bytes: 500,
          },
        ],
        [],
      );

      const res = await captureCli([
        "collect",
        "--vault",
        tmp,
        "--agent",
        "pi",
        "--dry-run",
        "--json",
        "--strict",
      ]);
      assert.equal(res.code, 2);
      const parsed = JSON.parse(res.stdout) as { alerts: Array<{ code: string }> };
      assert.ok(parsed.alerts.some((a) => a.code === "SOURCE_DROPPED_TO_ZERO"));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("supports rename, note, tag, annotate, find --tag, and handoff (--turns, --max-chars, md/jsonl, -o)", async () => {
    const tmp = makeTempDir("xzctx-cli-curate-");
    const vaultDir = path.join(tmp, "vault");
    initVault({ vaultDir, device: "cli-mac", initGit: false });

    writeSession(
      vaultDir,
      "sessions/codex/2026-12/20261224-1000__multi-turn__9999aaaa.jsonl",
      {
        meta: {
          v: CONTRACT_VERSION,
          type: "meta",
          id: "ses_9999aaaa0001",
          native_id: "mt-1",
          agent: "codex",
          model: "gpt-5",
          device: "cli-mac",
          project_id: "github.com/acme/demo",
          title: "Original Multi Turn",
          files_touched: ["src/a.ts", "src/b.ts"],
          stats: { events: 6, turns: 3, tool_calls: 0, subagents: 0 },
          profile: "default",
          created_at: "2026-12-24T10:00:00.000Z",
          updated_at: "2026-12-24T10:15:00.000Z",
        },
        events: [
          { eid: "e1", seq: 1, type: "user", text: "Turn one question" },
          { eid: "e2", seq: 2, type: "assistant", text: "Turn one answer" },
          { eid: "e3", seq: 3, type: "user", text: "Turn two question" },
          { eid: "e4", seq: 4, type: "assistant", text: "Turn two detailed answer" },
          { eid: "e5", seq: 5, type: "user", text: "Turn three final question" },
          { eid: "e6", seq: 6, type: "assistant", text: "Turn three final answer" },
        ],
      },
    );
    rebuildManifest(vaultDir);

    try {
      // rename
      const rRen = await captureCli(["rename", "9999aaaa", "Custom Auth Title", "--vault", vaultDir]);
      assert.equal(rRen.code, 0);
      assert.ok(rRen.stdout.includes("Custom Auth Title"));

      // note
      const rNote = await captureCli(["note", "9999aaaa", "Key decision: single-flight", "--vault", vaultDir]);
      assert.equal(rNote.code, 0);
      const rNoteView = await captureCli(["note", "9999aaaa", "--vault", vaultDir]);
      assert.equal(rNoteView.stdout.trim(), "Key decision: single-flight");

      // tag add, list, rm
      const rTagAdd = await captureCli(["tag", "9999aaaa", "auth", "bug", "--vault", vaultDir]);
      assert.equal(rTagAdd.code, 0);
      assert.ok(rTagAdd.stdout.includes("#auth"));

      const rTagList = await captureCli(["tag", "--list", "--vault", vaultDir, "--json"]);
      assert.equal(rTagList.code, 0);
      const tagList = JSON.parse(rTagList.stdout) as Array<{ tag: string; sessions: number }>;
      assert.equal(tagList.length, 2);

      // find --tag
      const rFindTag = await captureCli(["find", "--tag", "auth", "--vault", vaultDir]);
      assert.equal(rFindTag.code, 0);
      assert.ok(rFindTag.stdout.includes("Custom Auth Title"));
      assert.ok(rFindTag.stdout.includes("#auth"));
      assert.ok(rFindTag.stdout.includes("Key decision: single-flight"));

      const rFindMiss = await captureCli(["find", "--tag", "nonexistent", "--vault", vaultDir]);
      assert.equal(rFindMiss.code, 0);
      assert.ok(rFindMiss.stdout.includes("No matching sessions"));

      // annotate combined update
      const rAnn = await captureCli([
        "annotate",
        "9999aaaa",
        "--add-tag",
        "v2",
        "--rm-tag",
        "bug",
        "--vault",
        vaultDir,
        "--json",
      ]);
      assert.equal(rAnn.code, 0);
      const annJson = JSON.parse(rAnn.stdout) as { effective_tags: string[] };
      assert.deepEqual(annJson.effective_tags, ["auth", "v2"]);

      // handoff turns 2-3 to file (md) and jsonl stdout
      const outMd = path.join(tmp, "handoff.md");
      const rHf = await captureCli([
        "handoff",
        "9999aaaa",
        "--turns",
        "2-3",
        "--no-git-check",
        "-o",
        outMd,
        "--vault",
        vaultDir,
      ]);
      assert.equal(rHf.code, 0);
      const mdContent = fs.readFileSync(outMd, "utf8");
      assert.ok(mdContent.includes("Custom Auth Title"));
      assert.ok(mdContent.includes("Key decision: single-flight"));
      assert.ok(mdContent.includes("Turn two detailed answer"));
      assert.ok(mdContent.includes("Turn three final answer"));
      assert.equal(mdContent.includes("Turn one answer"), false);

      // export --turns last:1 --format jsonl
      const rExp = await captureCli([
        "export",
        "9999aaaa",
        "--turns",
        "last:1",
        "--format",
        "jsonl",
        "--vault",
        vaultDir,
      ]);
      assert.equal(rExp.code, 0);
      const lines = rExp.stdout.trim().split("\n");
      assert.equal(lines.length, 3); // 1 meta + 2 events (turn 3)
      assert.ok(lines[0]!.includes("Custom Auth Title"));

      // rename --clear reverts to original title
      const rClearTitle = await captureCli(["rename", "9999aaaa", "--clear", "--vault", vaultDir]);
      assert.equal(rClearTitle.code, 0);
      assert.ok(rClearTitle.stdout.includes("Original Multi Turn"));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("merges repeated list-valued CLI flags (--add-tag, --rm-tag, --tags, tag --rm/--remove/--set, find --tag/--agent, --eids, --turns)", async () => {
    const tmp = makeTempDir("xzctx-cli-repeat-flags-");
    const vaultDir = path.join(tmp, "vault");
    initVault({ vaultDir, device: "cli-mac", initGit: false });

    writeSession(
      vaultDir,
      "sessions/codex/2026-12/20261224-1100__codex-sess__aaaa1111.jsonl",
      {
        meta: {
          v: CONTRACT_VERSION,
          type: "meta",
          id: "ses_aaaa11110001",
          native_id: "rep-1",
          agent: "codex",
          device: "cli-mac",
          project_id: "github.com/acme/demo",
          title: "Codex Session",
          stats: { events: 6, turns: 3, tool_calls: 0, subagents: 0 },
          profile: "default",
          created_at: "2026-12-24T11:00:00.000Z",
          updated_at: "2026-12-24T11:05:00.000Z",
        },
        events: [
          { eid: "e1", seq: 1, type: "user", text: "Turn 1 prompt" },
          { eid: "e2", seq: 2, type: "assistant", text: "Turn 1 reply" },
          { eid: "e3", seq: 3, type: "user", text: "Turn 2 prompt" },
          { eid: "e4", seq: 4, type: "assistant", text: "Turn 2 reply" },
          { eid: "e5", seq: 5, type: "user", text: "Turn 3 prompt" },
          { eid: "e6", seq: 6, type: "assistant", text: "Turn 3 reply" },
        ],
      },
    );

    writeSession(
      vaultDir,
      "sessions/claude-code/2026-12/20261224-1110__claude-sess__bbbb2222.jsonl",
      {
        meta: {
          v: CONTRACT_VERSION,
          type: "meta",
          id: "ses_bbbb22220002",
          native_id: "rep-2",
          agent: "claude-code",
          device: "cli-mac",
          project_id: "github.com/acme/demo",
          title: "Claude Session",
          stats: { events: 2, turns: 1, tool_calls: 0, subagents: 0 },
          profile: "default",
          created_at: "2026-12-24T11:10:00.000Z",
          updated_at: "2026-12-24T11:15:00.000Z",
        },
        events: [
          { eid: "c1", seq: 1, type: "user", text: "Claude turn" },
          { eid: "c2", seq: 2, type: "assistant", text: "Claude reply" },
        ],
      },
    );

    writeSession(
      vaultDir,
      "sessions/opencode/2026-12/20261224-1120__opencode-sess__cccc3333.jsonl",
      {
        meta: {
          v: CONTRACT_VERSION,
          type: "meta",
          id: "ses_cccc33330003",
          native_id: "rep-3",
          agent: "opencode",
          device: "cli-mac",
          project_id: "github.com/acme/demo",
          title: "OpenCode Session",
          stats: { events: 2, turns: 1, tool_calls: 0, subagents: 0 },
          profile: "default",
          created_at: "2026-12-24T11:20:00.000Z",
          updated_at: "2026-12-24T11:25:00.000Z",
        },
        events: [
          { eid: "o1", seq: 1, type: "user", text: "OpenCode turn" },
          { eid: "o2", seq: 2, type: "assistant", text: "OpenCode reply" },
        ],
      },
    );
    rebuildManifest(vaultDir);

    try {
      // 1. Repeated annotate --add-tag (space-separated, inline =, comma-mixed) + single-valued --title last-wins
      const rAdd = await captureCli([
        "annotate",
        "aaaa1111",
        "--title",
        "First Title",
        "--title",
        "Final Title",
        "--add-tag",
        "alpha",
        "--add-tag",
        "beta",
        "--add-tag=gamma,delta",
        "--vault",
        vaultDir,
        "--json",
      ]);
      assert.equal(rAdd.code, 0);
      const addJson = JSON.parse(rAdd.stdout) as {
        effective_title: string;
        effective_tags: string[];
      };
      assert.equal(addJson.effective_title, "Final Title");
      assert.deepEqual(addJson.effective_tags, ["alpha", "beta", "delta", "gamma"]);

      // 2. Repeated annotate --rm-tag removes all specified occurrences
      const rRmTag = await captureCli([
        "annotate",
        "aaaa1111",
        "--rm-tag",
        "alpha",
        "--rm-tag=gamma",
        "--vault",
        vaultDir,
        "--json",
      ]);
      assert.equal(rRmTag.code, 0);
      const rmTagJson = JSON.parse(rRmTag.stdout) as { effective_tags: string[] };
      assert.deepEqual(rmTagJson.effective_tags, ["beta", "delta"]);

      // 3. Repeated annotate --tags replaces with merged union
      const rSetAnn = await captureCli([
        "annotate",
        "aaaa1111",
        "--tags",
        "one",
        "--tags",
        "two,three",
        "--vault",
        vaultDir,
        "--json",
      ]);
      assert.equal(rSetAnn.code, 0);
      assert.deepEqual(
        (JSON.parse(rSetAnn.stdout) as { effective_tags: string[] }).effective_tags,
        ["one", "three", "two"],
      );

      // 4. Repeated tag --rm and mixed --rm / --remove, plus repeated --set
      const rTagRm = await captureCli([
        "tag",
        "aaaa1111",
        "--rm",
        "one",
        "--remove",
        "two",
        "--vault",
        vaultDir,
        "--json",
      ]);
      assert.equal(rTagRm.code, 0);
      assert.deepEqual(
        (JSON.parse(rTagRm.stdout) as { effective_tags: string[] }).effective_tags,
        ["three"],
      );

      const rTagSet = await captureCli([
        "tag",
        "aaaa1111",
        "--set",
        "auth",
        "--set",
        "v2",
        "--vault",
        vaultDir,
        "--json",
      ]);
      assert.equal(rTagSet.code, 0);
      assert.deepEqual(
        (JSON.parse(rTagSet.stdout) as { effective_tags: string[] }).effective_tags,
        ["auth", "v2"],
      );

      // Give bbbb2222 only #v2 (not #auth) so find --tag auth --tag v2 proves #auth was NOT dropped
      const rTagB = await captureCli([
        "tag",
        "bbbb2222",
        "v2",
        "--vault",
        vaultDir,
      ]);
      assert.equal(rTagB.code, 0);

      // 5. Repeated find --tag requires ALL repeated tags
      const rFindTags = await captureCli([
        "find",
        "--tag",
        "auth",
        "--tag",
        "v2",
        "--vault",
        vaultDir,
        "--json",
      ]);
      assert.equal(rFindTags.code, 0);
      const tagHits = JSON.parse(rFindTags.stdout) as Array<{ entry: { id: string } }>;
      assert.deepEqual(
        tagHits.map((h) => h.entry.id),
        ["ses_aaaa11110001"],
      );

      // 6. Repeated find --agent includes ALL repeated agents and excludes others
      const rFindAgents = await captureCli([
        "find",
        "--agent",
        "codex",
        "--agent",
        "claude-code",
        "--vault",
        vaultDir,
        "--json",
      ]);
      assert.equal(rFindAgents.code, 0);
      const agentHits = JSON.parse(rFindAgents.stdout) as Array<{ entry: { id: string } }>;
      assert.deepEqual(
        agentHits.map((h) => h.entry.id).sort(),
        ["ses_aaaa11110001", "ses_bbbb22220002"],
      );

      // 6b. Repeated --agent on collect --dry-run and doctor (with isolated temp agent_roots)
      const emptyCodex = path.join(tmp, "empty-codex");
      const emptyOpencode = path.join(tmp, "empty-opencode");
      fs.mkdirSync(emptyCodex, { recursive: true });
      fs.mkdirSync(emptyOpencode, { recursive: true });
      const devCfgPath = getDeviceConfigPath(vaultDir);
      const devCfg = JSON.parse(fs.readFileSync(devCfgPath, "utf8")) as Record<string, unknown>;
      devCfg.agent_roots = { codex: [emptyCodex], opencode: [emptyOpencode] };
      fs.writeFileSync(devCfgPath, `${JSON.stringify(devCfg, null, 2)}\n`, "utf8");

      const rCollectAgents = await captureCli([
        "collect",
        "--dry-run",
        "--agent",
        "codex",
        "--agent",
        "opencode",
        "--vault",
        vaultDir,
        "--json",
      ]);
      assert.equal(rCollectAgents.code, 0);
      const colAgents = JSON.parse(rCollectAgents.stdout) as {
        by_agent: Array<{ agent: string }>;
      };
      assert.deepEqual(
        colAgents.by_agent.map((a) => a.agent).sort(),
        ["codex", "opencode"],
      );

      const rDoctorAgents = await captureCli([
        "doctor",
        "--agent",
        "codex",
        "--agent",
        "opencode",
        "--vault",
        vaultDir,
        "--json",
      ]);
      assert.equal(rDoctorAgents.code, 0);
      const docAgents = JSON.parse(rDoctorAgents.stdout) as {
        by_agent: Array<{ agent: string }>;
      };
      assert.deepEqual(
        docAgents.by_agent.map((a) => a.agent).sort(),
        ["codex", "opencode"],
      );

      // 7. Repeated --eids merges all specified event IDs
      const rEids = await captureCli([
        "handoff",
        "aaaa1111",
        "--eids",
        "e1",
        "--eids",
        "e4",
        "--format",
        "jsonl",
        "--no-git-check",
        "--vault",
        vaultDir,
      ]);
      assert.equal(rEids.code, 0);
      const eidLines = rEids.stdout
        .trim()
        .split("\n")
        .slice(1)
        .map((line) => (JSON.parse(line) as { eid: string }).eid);
      assert.deepEqual(eidLines, ["e1", "e4"]);

      // 8. Repeated --turns merges turn ranges, and combines cleanly with repeated --eids
      const rTurns = await captureCli([
        "show",
        "aaaa1111",
        "--turns",
        "1",
        "--turns",
        "3",
        "--format",
        "jsonl",
        "--vault",
        vaultDir,
      ]);
      assert.equal(rTurns.code, 0);
      const turnEids = rTurns.stdout
        .trim()
        .split("\n")
        .slice(1)
        .map((line) => (JSON.parse(line) as { eid: string }).eid);
      assert.deepEqual(turnEids, ["e1", "e2", "e5", "e6"]);

      const rCombined = await captureCli([
        "handoff",
        "aaaa1111",
        "--turns",
        "1",
        "--eids",
        "e4",
        "--eids",
        "e6",
        "--format",
        "jsonl",
        "--no-git-check",
        "--vault",
        vaultDir,
      ]);
      assert.equal(rCombined.code, 0);
      const combinedEids = rCombined.stdout
        .trim()
        .split("\n")
        .slice(1)
        .map((line) => (JSON.parse(line) as { eid: string }).eid);
      assert.deepEqual(combinedEids, ["e1", "e2", "e4", "e6"]);

      // Open-ended negative-prefix turn range (`-2`) still parses as value, not unknown flag
      const rNegTurns = await captureCli([
        "show",
        "aaaa1111",
        "--turns",
        "-2",
        "--format",
        "jsonl",
        "--vault",
        vaultDir,
      ]);
      assert.equal(rNegTurns.code, 0);
      const negTurnEids = rNegTurns.stdout
        .trim()
        .split("\n")
        .slice(1)
        .map((line) => (JSON.parse(line) as { eid: string }).eid);
      assert.deepEqual(negTurnEids, ["e1", "e2", "e3", "e4"]);

      // 8b. Positional tag additions mixed with repeated --rm in one `xzctx tag` call
      const rTagMixed = await captureCli([
        "tag",
        "aaaa1111",
        "release",
        "keep",
        "--rm",
        "auth",
        "--rm",
        "v2",
        "--vault",
        vaultDir,
        "--json",
      ]);
      assert.equal(rTagMixed.code, 0);
      assert.deepEqual(
        (JSON.parse(rTagMixed.stdout) as { effective_tags: string[] }).effective_tags,
        ["keep", "release"],
      );

      // annotate --tags "" clears all user tags
      const rClearTags = await captureCli([
        "annotate",
        "aaaa1111",
        "--tags",
        "",
        "--vault",
        vaultDir,
        "--json",
      ]);
      assert.equal(rClearTags.code, 0);
      assert.deepEqual(
        (JSON.parse(rClearTags.stdout) as { effective_tags: string[] }).effective_tags,
        [],
      );

      // 8c. Alias last-wins obeys CLI token order (-o a.md --out b.md writes b.md only)
      const outA = path.join(tmp, "out-a.md");
      const outB = path.join(tmp, "out-b.md");
      const rAliasOut = await captureCli([
        "handoff",
        "aaaa1111",
        "-o",
        outA,
        "--out",
        outB,
        "--no-git-check",
        "--vault",
        vaultDir,
      ]);
      assert.equal(rAliasOut.code, 0);
      assert.equal(fs.existsSync(outA), false);
      assert.equal(fs.existsSync(outB), true);

      // 9. Edge cases: missing value on repeated & short flags, and empty list filters fail cleanly
      const rMissing = await captureCli([
        "annotate",
        "aaaa1111",
        "--add-tag",
        "ok",
        "--add-tag",
        "--json",
        "--vault",
        vaultDir,
      ]);
      assert.equal(rMissing.code, 1);
      assert.match(rMissing.stderr, /Option "--add-tag" requires a value/);

      const rShortMissing = await captureCli([
        "handoff",
        "aaaa1111",
        "-o",
        "--json",
        "--no-git-check",
        "--vault",
        vaultDir,
      ]);
      assert.equal(rShortMissing.code, 1);
      assert.match(rShortMissing.stderr, /Option "-o" requires a value/);

      const rEmptyEids = await captureCli([
        "handoff",
        "aaaa1111",
        "--eids",
        "",
        "--no-git-check",
        "--vault",
        vaultDir,
      ]);
      assert.equal(rEmptyEids.code, 1);
      assert.match(rEmptyEids.stderr, /Selection matched 0 events/);

      const rEmptyTurns = await captureCli([
        "handoff",
        "aaaa1111",
        "--turns",
        "",
        "--turns",
        "",
        "--no-git-check",
        "--vault",
        vaultDir,
      ]);
      assert.equal(rEmptyTurns.code, 1);
      assert.match(rEmptyTurns.stderr, /Turn selector cannot be empty/);

      for (const emptyAgentArgs of [
        ["find", "--agent", "", "--vault", vaultDir],
        ["find", "--agent", "", "--agent", "", "--vault", vaultDir],
        ["collect", "--agent", "", "--dry-run", "--vault", vaultDir],
        ["doctor", "--agent", "", "--vault", vaultDir],
      ]) {
        const res = await captureCli(emptyAgentArgs);
        assert.equal(res.code, 1);
        assert.match(res.stderr, /Option "--agent" requires at least one agent name/);
      }

      for (const emptyTagArgs of [
        ["find", "--tag", "", "--vault", vaultDir],
        ["find", "--tag", "", "--tag", "", "--vault", vaultDir],
        ["find", "--tag", "#", "--vault", vaultDir],
      ]) {
        const res = await captureCli(emptyTagArgs);
        assert.equal(res.code, 1);
        assert.match(res.stderr, /Option "--tag" requires at least one valid tag/);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
