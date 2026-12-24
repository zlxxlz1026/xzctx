import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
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
});
