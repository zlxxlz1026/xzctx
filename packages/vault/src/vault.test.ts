import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  NativeSessionRef,
  RawExtractedSession,
  SessionAdapter,
} from "@xzctx/contract";
import {
  collectSessions,
  deleteSession,
  findSessions,
  initVault,
  loadStars,
  loadTombstones,
  resolveSessionById,
  restoreSession,
  starSession,
  syncVault,
  unstarSession,
} from "./index.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function configureGitUser(dir: string): void {
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
}

function makeMockAdapter(
  sessions: Array<{ ref: NativeSessionRef; raw: RawExtractedSession }>,
): SessionAdapter {
  const byPath = new Map(sessions.map((s) => [s.ref.source_path, s.raw]));
  return {
    agent: "claude-code",
    async *discover() {
      for (const s of sessions) yield s.ref;
    },
    async extract(ref) {
      return byPath.get(ref.source_path) ?? null;
    },
  };
}

describe("@xzctx/vault end-to-end collect, search, and 2-device Git sync", () => {
  it("clusters subagents, searches by content, and auto-merges conflicting JSONL across two devices", async () => {
    const tmp = makeTempDir("xzctx-e2e-");
    const bareRemote = path.join(tmp, "remote.git");
    const vaultA = path.join(tmp, "vault-a");
    const vaultB = path.join(tmp, "vault-b");
    const srcDir = path.join(tmp, "sources");
    fs.mkdirSync(srcDir, { recursive: true });
    execFileSync("git", ["init", "--bare", "-b", "main", bareRemote]);

    initVault({ vaultDir: vaultA, device: "mac-a", remote: bareRemote });
    configureGitUser(vaultA);

    const mainFile = path.join(srcDir, "main.jsonl");
    const subFile = path.join(srcDir, "sub.jsonl");
    fs.writeFileSync(mainFile, "mock-main\n");
    fs.writeFileSync(subFile, "mock-sub\n");

    const adapterA = makeMockAdapter([
      {
        ref: {
          agent: "claude-code",
          native_id: "cc-main-1",
          source_path: mainFile,
          mtime_ms: 1000,
          size_bytes: 5000,
        },
        raw: {
          agent: "claude-code",
          native_id: "cc-main-1",
          created_at: "2026-12-23T10:00:00Z",
          updated_at: "2026-12-23T10:01:00Z",
          title: "Investigate OAuth token refresh race",
          events: [
            {
              type: "user",
              ts: "2026-12-23T10:00:01Z",
              native_event_id: "u1",
              text: "Find why OAuth refresh fails under concurrency",
            },
            {
              type: "assistant",
              ts: "2026-12-23T10:00:05Z",
              native_event_id: "a1",
              text: "Delegating codebase scan to researcher subagent.",
            },
          ],
        },
      },
      {
        ref: {
          agent: "claude-code",
          native_id: "cc-sub-1",
          source_path: subFile,
          mtime_ms: 1001,
          size_bytes: 2000,
          parent_native_id: "cc-main-1",
          subagent_role: "Researcher",
        },
        raw: {
          agent: "claude-code",
          native_id: "cc-sub-1",
          created_at: "2026-12-23T10:00:06Z",
          updated_at: "2026-12-23T10:00:30Z",
          lineage: {
            parent_native_id: "cc-main-1",
            relation: "spawn",
            role: "Researcher",
          },
          events: [
            { type: "user", ts: "2026-12-23T10:00:06Z", text: "Scan auth files" },
            {
              type: "assistant",
              ts: "2026-12-23T10:00:30Z",
              text: "Found missing mutex in refreshToken().",
            },
          ],
        },
      },
    ]);

    const repA = await collectSessions({
      vaultDir: vaultA,
      adapters: [adapterA],
    });
    assert.equal(repA.totals.collected, 2);
    assert.equal(repA.totals.subagents, 1);

    // Search on device A
    const hits = await findSessions(vaultA, { query: "OAuth mutex" });
    assert.equal(hits.length, 1);
    assert.ok(hits[0]!.entry.rel_path.startsWith("sessions/claude-code/2026-12/"));

    const resolved = resolveSessionById(vaultA, hits[0]!.entry.id.slice(0, 8));
    const subRef = resolved.session.events.find((e) => e.type === "subagent_ref");
    assert.ok(subRef && subRef.type === "subagent_ref");
    assert.ok(subRef.child_path.includes(".subagents/sub__"));
    assert.ok(subRef.summary?.includes("refreshToken()"));

    // Push from device A
    const syncA1 = syncVault({ vaultDir: vaultA });
    assert.equal(syncA1.committed, true);
    assert.equal(syncA1.pushed, true);

    // Clone to device B and initialize local device state
    execFileSync("git", ["clone", bareRemote, vaultB]);
    initVault({ vaultDir: vaultB, device: "linux-b", initGit: false });
    configureGitUser(vaultB);

    // Simulate concurrent edits to the SAME session file on both devices!
    const adapterA2 = makeMockAdapter([
      {
        ref: {
          agent: "claude-code",
          native_id: "cc-main-1",
          source_path: mainFile,
          mtime_ms: 2000,
          size_bytes: 6000,
        },
        raw: {
          agent: "claude-code",
          native_id: "cc-main-1",
          created_at: "2026-12-23T10:00:00Z",
          updated_at: "2026-12-23T10:05:00Z",
          title: "Investigate OAuth token refresh race",
          events: [
            { type: "user", ts: "2026-12-23T10:00:01Z", native_event_id: "u1", text: "Find why OAuth refresh fails under concurrency" },
            { type: "assistant", ts: "2026-12-23T10:00:05Z", native_event_id: "a1", text: "Delegating codebase scan to researcher subagent." },
            { type: "user", ts: "2026-12-23T10:05:00Z", native_event_id: "u2-a", text: "Extra note from device A" },
          ],
        },
      },
    ]);
    await collectSessions({ vaultDir: vaultA, adapters: [adapterA2] });
    syncVault({ vaultDir: vaultA });

    const adapterB2 = makeMockAdapter([
      {
        ref: {
          agent: "claude-code",
          native_id: "cc-main-1",
          source_path: mainFile,
          mtime_ms: 3000,
          size_bytes: 6100,
        },
        raw: {
          agent: "claude-code",
          native_id: "cc-main-1",
          created_at: "2026-12-23T10:00:00Z",
          updated_at: "2026-12-23T10:06:00Z",
          title: "Investigate OAuth token refresh race",
          events: [
            { type: "user", ts: "2026-12-23T10:00:01Z", native_event_id: "u1", text: "Find why OAuth refresh fails under concurrency" },
            { type: "assistant", ts: "2026-12-23T10:00:05Z", native_event_id: "a1", text: "Delegating codebase scan to researcher subagent." },
            { type: "user", ts: "2026-12-23T10:06:00Z", native_event_id: "u2-b", text: "Extra note from device B" },
          ],
        },
      },
    ]);
    await collectSessions({ vaultDir: vaultB, adapters: [adapterB2] });

    // Device B sync must automatically semantically merge the conflict!
    const syncB = syncVault({ vaultDir: vaultB });
    assert.equal(syncB.pulled, true);
    assert.equal(syncB.pushed, true);
    assert.equal(syncB.conflicts_auto_merged.length, 1);

    const mergedOnB = resolveSessionById(vaultB, hits[0]!.entry.id);
    const texts = mergedOnB.session.events
      .filter((e) => e.type === "user")
      .map((e) => (e.type === "user" ? e.text : ""));
    assert.ok(texts.includes("Extra note from device A"));
    assert.ok(texts.includes("Extra note from device B"));

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("raises explicit drift alerts on unknown schema types, parse error spikes, and non-trivial empty yields", async () => {
    const tmp = makeTempDir("xzctx-drift-");
    const vaultDir = path.join(tmp, "vault");
    initVault({ vaultDir, device: "mac-a", initGit: false });

    const driftAdapter: SessionAdapter = {
      agent: "codex",
      async *discover() {
        yield {
          agent: "codex",
          native_id: "broken-big-session",
          source_path: "/mock/broken.jsonl",
          mtime_ms: 1000,
          size_bytes: 16_384, // 16 KB non-trivial file
        };
        yield {
          agent: "codex",
          native_id: "new-field-session",
          source_path: "/mock/drifted.jsonl",
          mtime_ms: 1001,
          size_bytes: 4_096,
        };
      },
      async extract(ref): Promise<RawExtractedSession | null> {
        if (ref.native_id === "broken-big-session") {
          return {
            agent: "codex",
            native_id: ref.native_id,
            events: [], // 0 dialogue events from a 16 KB file!
            diagnostics: {
              total_lines: 20,
              parse_errors: 10, // 50% parse error spike!
              unknown_record_types: { v2_turn_envelope: 10 },
              unknown_block_types: {},
            },
          };
        }
        return {
          agent: "codex",
          native_id: ref.native_id,
          events: [{ type: "user", text: "Hello" }],
          diagnostics: {
            total_lines: 5,
            parse_errors: 0,
            unknown_record_types: {},
            unknown_block_types: { "assistant:server_tool_use": 3 },
          },
        };
      },
      async probeUnrecognizedFiles() {
        return ["/mock/rollout-2026-12-24.jsonl.zst"];
      },
    };

    const rep = await collectSessions({
      vaultDir,
      adapters: [driftAdapter],
      dryRun: true,
    });

    const codes = new Set(rep.alerts.map((a) => a.code));
    assert.ok(codes.has("EMPTY_ON_NON_TRIVIAL_FILE"));
    assert.ok(codes.has("PARSE_ERROR_SPIKE"));
    assert.ok(codes.has("UNKNOWN_SCHEMA_TYPE"));
    assert.ok(codes.has("UNRECOGNIZED_SESSION_FILES"));

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("skips unchanged sessions on subsequent collect and updates modified sessions in-place without duplicates", async () => {
    const tmp = makeTempDir("xzctx-incr-");
    const vaultDir = path.join(tmp, "vault");
    initVault({ vaultDir, device: "mac-a", initGit: false });

    let s1Version = 1;
    const incrementalAdapter: SessionAdapter = {
      agent: "codex",
      async *discover() {
        yield {
          agent: "codex",
          native_id: "sess-1",
          source_path: "/mock/s1.jsonl",
          mtime_ms: s1Version === 1 ? 1000 : 2000,
          size_bytes: s1Version === 1 ? 500 : 900,
        };
        yield {
          agent: "codex",
          native_id: "sess-2",
          source_path: "/mock/s2.jsonl",
          mtime_ms: 1000,
          size_bytes: 500,
        };
      },
      async extract(ref): Promise<RawExtractedSession | null> {
        if (ref.native_id === "sess-1") {
          const events: RawExtractedSession["events"] = [
            { type: "user", ts: "2026-12-23T10:00:00Z", native_event_id: "e1", text: "Initial prompt" },
            { type: "assistant", ts: "2026-12-23T10:00:05Z", native_event_id: "e2", text: "Initial reply" },
          ];
          if (s1Version === 2) {
            events.push(
              { type: "user", ts: "2026-12-23T10:10:00Z", native_event_id: "e3", text: "Follow-up after resume" },
              { type: "assistant", ts: "2026-12-23T10:10:05Z", native_event_id: "e4", text: "Updated reply" },
            );
          }
          return {
            agent: "codex",
            native_id: "sess-1",
            created_at: "2026-12-23T10:00:00Z",
            updated_at: s1Version === 1 ? "2026-12-23T10:00:05Z" : "2026-12-23T10:10:05Z",
            title: s1Version === 1 ? "Initial prompt" : "Renamed later",
            events,
          };
        }
        return {
          agent: "codex",
          native_id: "sess-2",
          created_at: "2026-12-23T09:00:00Z",
          updated_at: "2026-12-23T09:00:05Z",
          title: "Unchanged session",
          events: [{ type: "user", ts: "2026-12-23T09:00:00Z", text: "Stay untouched" }],
        };
      },
    };

    // Run 1: collects both
    const r1 = await collectSessions({ vaultDir, adapters: [incrementalAdapter] });
    assert.equal(r1.totals.collected, 2);
    assert.equal(r1.totals.skipped_unchanged, 0);
    const firstPath = resolveSessionById(vaultDir, "sess-1").abs_path;

    // Run 2: nothing changed -> both skipped instantly
    const r2 = await collectSessions({ vaultDir, adapters: [incrementalAdapter] });
    assert.equal(r2.totals.collected, 0);
    assert.equal(r2.totals.skipped_unchanged, 2);

    // Run 3: sess-1 gets new turns -> ONLY sess-1 re-collected, updated in-place at SAME path!
    s1Version = 2;
    const r3 = await collectSessions({ vaultDir, adapters: [incrementalAdapter] });
    assert.equal(r3.totals.collected, 1);
    assert.equal(r3.totals.skipped_unchanged, 1);

    const updated = resolveSessionById(vaultDir, "sess-1");
    assert.equal(updated.abs_path, firstPath); // No duplicate file!
    assert.equal(updated.session.meta.stats.turns, 2);
    assert.equal(updated.session.meta.updated_at, "2026-12-23T10:10:05Z");

    // Verify only 2 total sessions exist in vault (zero duplicates)
    const allHits = await findSessions(vaultDir, {});
    assert.equal(allHits.length, 2);

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("safely deletes sessions with subagents via tombstones without touching native files, blocks collect resurrection, and restores cleanly", async () => {
    const tmp = makeTempDir("xzctx-tombstone-");
    const vaultDir = path.join(tmp, "vault");
    const srcDir = path.join(tmp, "native");
    fs.mkdirSync(srcDir, { recursive: true });
    initVault({ vaultDir, device: "mac-a", initGit: false });

    const mainNative = path.join(srcDir, "main.jsonl");
    const subNative = path.join(srcDir, "sub.jsonl");
    const keepNative = path.join(srcDir, "keep.jsonl");
    fs.writeFileSync(mainNative, "native-main-untouched\n");
    fs.writeFileSync(subNative, "native-sub-untouched\n");
    fs.writeFileSync(keepNative, "native-keep-untouched\n");

    let mtimeBump = 0;
    const adapter: SessionAdapter = {
      agent: "claude-code",
      async *discover() {
        yield {
          agent: "claude-code",
          native_id: "del-main-1",
          source_path: mainNative,
          mtime_ms: 1000 + mtimeBump,
          size_bytes: 500 + mtimeBump,
        };
        yield {
          agent: "claude-code",
          native_id: "del-sub-1",
          source_path: subNative,
          mtime_ms: 1001 + mtimeBump,
          size_bytes: 300 + mtimeBump,
          parent_native_id: "del-main-1",
          subagent_role: "explorer",
        };
        yield {
          agent: "claude-code",
          native_id: "keep-main-2",
          source_path: keepNative,
          mtime_ms: 1002,
          size_bytes: 400,
        };
      },
      async extract(ref): Promise<RawExtractedSession | null> {
        if (ref.native_id === "del-main-1") {
          return {
            agent: "claude-code",
            native_id: "del-main-1",
            created_at: "2026-12-23T10:00:00Z",
            updated_at: "2026-12-23T10:01:00Z",
            title: "Throwaway test chat",
            events: [
              { type: "user", ts: "2026-12-23T10:00:01Z", text: "Test prompt" },
              { type: "assistant", ts: "2026-12-23T10:00:05Z", text: "Test answer" },
            ],
          };
        }
        if (ref.native_id === "del-sub-1") {
          return {
            agent: "claude-code",
            native_id: "del-sub-1",
            created_at: "2026-12-23T10:00:02Z",
            updated_at: "2026-12-23T10:00:20Z",
            lineage: { parent_native_id: "del-main-1", relation: "spawn", role: "explorer" },
            events: [
              { type: "user", ts: "2026-12-23T10:00:02Z", text: "Sub prompt" },
              { type: "assistant", ts: "2026-12-23T10:00:20Z", text: "Sub answer" },
            ],
          };
        }
        return {
          agent: "claude-code",
          native_id: "keep-main-2",
          created_at: "2026-12-23T11:00:00Z",
          updated_at: "2026-12-23T11:01:00Z",
          title: "Keep me",
          events: [
            { type: "user", ts: "2026-12-23T11:00:01Z", text: "Important session" },
            { type: "assistant", ts: "2026-12-23T11:00:05Z", text: "Important reply" },
          ],
        };
      },
    };

    const r1 = await collectSessions({ vaultDir, adapters: [adapter] });
    assert.equal(r1.totals.collected, 3);

    const mainRes = resolveSessionById(vaultDir, "del-main-1");
    const subRes = resolveSessionById(vaultDir, "del-sub-1");
    const subDir = `${mainRes.abs_path.slice(0, -".jsonl".length)}.subagents`;
    assert.ok(fs.existsSync(mainRes.abs_path));
    assert.ok(fs.existsSync(subRes.abs_path));
    assert.ok(fs.existsSync(subDir));

    // Star before deleting to verify delete also cleans up stars.jsonl
    starSession(vaultDir, mainRes.entry.id);
    assert.equal(loadStars(vaultDir).length, 1);

    // Delete main session -> deletes main + subagent + .subagents/ dir, leaves native files untouched!
    const delRes = deleteSession(vaultDir, mainRes.entry.id.slice(0, 10));
    assert.equal(delRes.deleted.length, 2);
    assert.equal(fs.existsSync(mainRes.abs_path), false);
    assert.equal(fs.existsSync(subRes.abs_path), false);
    assert.equal(fs.existsSync(subDir), false);
    // Native files MUST be completely untouched
    assert.equal(fs.readFileSync(mainNative, "utf8"), "native-main-untouched\n");
    assert.equal(fs.readFileSync(subNative, "utf8"), "native-sub-untouched\n");
    // Star removed
    assert.equal(loadStars(vaultDir).length, 0);
    // Tombstones recorded
    const tombs = loadTombstones(vaultDir);
    assert.equal(tombs.length, 2);
    assert.ok(tombs.some((t) => t.id === mainRes.entry.id));
    assert.ok(tombs.some((t) => t.id === subRes.entry.id && t.parent_id === mainRes.entry.id));

    // Only keep-main-2 remains in search
    const afterDel = await findSessions(vaultDir, { includeSubagents: true });
    assert.equal(afterDel.length, 1);
    assert.equal(afterDel[0]!.entry.native_id, "keep-main-2");

    // Subsequent collect, even with modified native mtime/size AND --force, MUST NOT resurrect!
    mtimeBump = 500;
    const r2 = await collectSessions({ vaultDir, adapters: [adapter] });
    assert.equal(r2.totals.collected, 0);
    assert.equal(r2.totals.skipped_deleted, 2);

    const r3 = await collectSessions({ vaultDir, adapters: [adapter], force: true });
    assert.equal(r3.totals.collected, 1); // only keep-main-2 re-collected under --force
    assert.equal(r3.totals.skipped_deleted, 2);
    assert.equal(
      (await findSessions(vaultDir, { includeSubagents: true })).length,
      1,
    );

    // Restore main session -> removes parent & child tombstones, clears watermarks
    const restRes = restoreSession(vaultDir, mainRes.entry.id.slice(0, 10));
    assert.equal(restRes.restored.length, 2);
    assert.equal(loadTombstones(vaultDir).length, 0);

    // Normal collect (NO --force!) re-collects both main and subagent cleanly
    const r4 = await collectSessions({ vaultDir, adapters: [adapter] });
    assert.equal(r4.totals.collected, 2);
    assert.equal(
      (await findSessions(vaultDir, { includeSubagents: true })).length,
      3,
    );

    // Deleting a single subagent directly leaves parent intact and removes empty .subagents/
    const subAfterRestore = resolveSessionById(vaultDir, "del-sub-1");
    const delSub = deleteSession(vaultDir, subAfterRestore.entry.id);
    assert.equal(delSub.deleted.length, 1);
    assert.equal(fs.existsSync(subAfterRestore.abs_path), false);
    assert.equal(fs.existsSync(path.dirname(subAfterRestore.abs_path)), false);
    assert.ok(resolveSessionById(vaultDir, "del-main-1"));

    // Subsequent collect does not resurrect deleted subagent
    const r5 = await collectSessions({ vaultDir, adapters: [adapter], force: true });
    assert.equal(r5.totals.skipped_deleted, 1);
    assert.equal(
      (await findSessions(vaultDir, { includeSubagents: true })).length,
      2,
    );

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("stars sessions outside JSONL (surviving collect --force) and supports starred filter and sort=turns", async () => {
    const tmp = makeTempDir("xzctx-stars-");
    const vaultDir = path.join(tmp, "vault");
    initVault({ vaultDir, device: "mac-a", initGit: false });

    const adapter = makeMockAdapter([
      {
        ref: {
          agent: "claude-code",
          native_id: "short-recent",
          source_path: "/mock/short.jsonl",
          mtime_ms: 3000,
          size_bytes: 400,
        },
        raw: {
          agent: "claude-code",
          native_id: "short-recent",
          created_at: "2026-12-23T12:00:00Z",
          updated_at: "2026-12-23T12:05:00Z",
          title: "Quick question about caching",
          events: [
            { type: "user", ts: "2026-12-23T12:00:01Z", text: "Explain LRU caching" },
            { type: "assistant", ts: "2026-12-23T12:05:00Z", text: "LRU evicts least recently used." },
          ],
        },
      },
      {
        ref: {
          agent: "claude-code",
          native_id: "deep-older",
          source_path: "/mock/deep.jsonl",
          mtime_ms: 1000,
          size_bytes: 900,
        },
        raw: {
          agent: "claude-code",
          native_id: "deep-older",
          created_at: "2026-12-20T09:00:00Z",
          updated_at: "2026-12-20T11:00:00Z",
          title: "Deep caching architecture refactor",
          events: [
            { type: "user", ts: "2026-12-20T09:00:01Z", text: "Turn 1 caching" },
            { type: "assistant", ts: "2026-12-20T09:05:00Z", text: "Reply 1" },
            { type: "user", ts: "2026-12-20T09:30:00Z", text: "Turn 2 caching" },
            { type: "assistant", ts: "2026-12-20T09:35:00Z", text: "Reply 2" },
            { type: "user", ts: "2026-12-20T10:00:00Z", text: "Turn 3 caching" },
            { type: "assistant", ts: "2026-12-20T10:15:00Z", text: "Reply 3" },
            { type: "user", ts: "2026-12-20T10:45:00Z", text: "Turn 4 caching" },
            { type: "assistant", ts: "2026-12-20T11:00:00Z", text: "Reply 4" },
          ],
        },
      },
      {
        ref: {
          agent: "claude-code",
          native_id: "medium-mid",
          source_path: "/mock/med.jsonl",
          mtime_ms: 2000,
          size_bytes: 600,
        },
        raw: {
          agent: "claude-code",
          native_id: "medium-mid",
          created_at: "2026-12-22T09:00:00Z",
          updated_at: "2026-12-22T10:00:00Z",
          title: "Medium caching debug",
          events: [
            { type: "user", ts: "2026-12-22T09:00:01Z", text: "Turn 1 caching" },
            { type: "assistant", ts: "2026-12-22T09:10:00Z", text: "Reply 1" },
            { type: "user", ts: "2026-12-22T09:30:00Z", text: "Turn 2 caching" },
            { type: "assistant", ts: "2026-12-22T10:00:00Z", text: "Reply 2" },
          ],
        },
      },
    ]);

    await collectSessions({ vaultDir, adapters: [adapter] });
    const deep = resolveSessionById(vaultDir, "deep-older");
    const short = resolveSessionById(vaultDir, "short-recent");

    // Star deep session (idempotent on repeat)
    const st1 = starSession(vaultDir, deep.entry.id.slice(0, 10));
    assert.equal(st1.already_starred, false);
    const st2 = starSession(vaultDir, deep.entry.id);
    assert.equal(st2.already_starred, true);
    assert.equal(st2.record.starred_at, st1.record.starred_at);

    // Must survive collect --force!
    await collectSessions({ vaultDir, adapters: [adapter], force: true });
    assert.equal(loadStars(vaultDir).length, 1);
    assert.equal(loadStars(vaultDir)[0]!.id, deep.entry.id);

    // findSessions --starred returns only starred session
    const starredHits = await findSessions(vaultDir, { starred: true });
    assert.equal(starredHits.length, 1);
    assert.equal(starredHits[0]!.entry.id, deep.entry.id);
    assert.equal(starredHits[0]!.starred, true);
    assert.ok(starredHits[0]!.starred_at);

    // Default sort is recent; sort=turns puts 4-turn session first
    const byRecent = await findSessions(vaultDir, {});
    assert.deepEqual(
      byRecent.map((h) => h.entry.native_id),
      ["short-recent", "medium-mid", "deep-older"],
    );
    assert.equal(byRecent[0]!.starred, false);
    assert.equal(byRecent[2]!.starred, true);

    const byTurns = await findSessions(vaultDir, { sort: "turns" });
    assert.deepEqual(
      byTurns.map((h) => h.entry.native_id),
      ["deep-older", "medium-mid", "short-recent"],
    );

    const searchByTurns = await findSessions(vaultDir, {
      query: "caching",
      sort: "turns",
    });
    assert.deepEqual(
      searchByTurns.map((h) => h.entry.native_id),
      ["deep-older", "medium-mid", "short-recent"],
    );

    // Unstar removes star cleanly
    const un = unstarSession(vaultDir, deep.entry.id.slice(0, 10));
    assert.equal(un.removed, true);
    assert.equal((await findSessions(vaultDir, { starred: true })).length, 0);
    // Unstarring an unstarred existing session is idempotent (removed=false)
    const un2 = unstarSession(vaultDir, short.entry.id);
    assert.equal(un2.removed, false);

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("auto-merges tombstones.jsonl, stars.jsonl, and delete/modify conflicts across 2-device Git sync", async () => {
    const tmp = makeTempDir("xzctx-sync-meta-");
    const bareRemote = path.join(tmp, "remote.git");
    const vaultA = path.join(tmp, "vault-a");
    const vaultB = path.join(tmp, "vault-b");
    execFileSync("git", ["init", "--bare", "-b", "main", bareRemote]);

    initVault({ vaultDir: vaultA, device: "mac-a", remote: bareRemote });
    configureGitUser(vaultA);

    const makeSession = (nid: string, text: string, updatedAt = "2026-12-23T10:01:00Z") => ({
      ref: {
        agent: "claude-code",
        native_id: nid,
        source_path: `/mock/${nid}.jsonl`,
        mtime_ms: 1000,
        size_bytes: 500,
      },
      raw: {
        agent: "claude-code",
        native_id: nid,
        created_at: "2026-12-23T10:00:00Z",
        updated_at: updatedAt,
        title: `Session ${nid}`,
        events: [
          { type: "user" as const, ts: "2026-12-23T10:00:01Z", native_event_id: `${nid}-u1`, text },
          { type: "assistant" as const, ts: updatedAt, native_event_id: `${nid}-a1`, text: `Reply ${nid}` },
        ],
      },
    });

    const initialAdapter = makeMockAdapter([
      makeSession("s1", "First"),
      makeSession("s2", "Second"),
      makeSession("s3", "Third"),
      makeSession("s4", "Fourth"),
    ]);
    await collectSessions({ vaultDir: vaultA, adapters: [initialAdapter] });
    syncVault({ vaultDir: vaultA });

    // Clone to device B
    execFileSync("git", ["clone", bareRemote, vaultB]);
    initVault({ vaultDir: vaultB, device: "linux-b", initGit: false });
    configureGitUser(vaultB);

    const id1 = resolveSessionById(vaultA, "s1").entry.id;
    const id2 = resolveSessionById(vaultA, "s2").entry.id;
    const id3 = resolveSessionById(vaultA, "s3").entry.id;
    const id4 = resolveSessionById(vaultA, "s4").entry.id;

    // Concurrent AA conflicts on tombstones.jsonl & stars.jsonl, PLUS modify/delete conflict on s1!
    // Device A: deletes s1, stars s3, pushes
    deleteSession(vaultA, id1);
    starSession(vaultA, id3);
    const syncA1 = syncVault({ vaultDir: vaultA });
    assert.equal(syncA1.committed, true);
    assert.equal(syncA1.pushed, true);

    // Device B (before pulling): deletes s2, stars s4, AND modifies s1 locally!
    deleteSession(vaultB, id2);
    starSession(vaultB, id4);
    const modifyS1Adapter = makeMockAdapter([
      {
        ref: {
          agent: "claude-code",
          native_id: "s1",
          source_path: "/mock/s1.jsonl",
          mtime_ms: 2000,
          size_bytes: 800,
        },
        raw: {
          agent: "claude-code",
          native_id: "s1",
          created_at: "2026-12-23T10:00:00Z",
          updated_at: "2026-12-23T10:09:00Z",
          title: "Session s1",
          events: [
            { type: "user", ts: "2026-12-23T10:00:01Z", native_event_id: "s1-u1", text: "First" },
            { type: "assistant", ts: "2026-12-23T10:01:00Z", native_event_id: "s1-a1", text: "Reply s1" },
            { type: "user", ts: "2026-12-23T10:09:00Z", native_event_id: "s1-u2", text: "Concurrent edit on B" },
          ],
        },
      },
    ]);
    await collectSessions({ vaultDir: vaultB, adapters: [modifyS1Adapter] });

    // Device B sync must cleanly auto-merge tombstones.jsonl, stars.jsonl, AND resolve s1 delete/modify (delete wins!)
    const syncB1 = syncVault({ vaultDir: vaultB });
    assert.equal(syncB1.pulled, true);
    assert.equal(syncB1.pushed, true);
    assert.ok(syncB1.conflicts_auto_merged.includes("tombstones.jsonl"));
    assert.ok(syncB1.conflicts_auto_merged.includes("stars.jsonl"));

    assert.deepEqual(
      loadTombstones(vaultB).map((t) => t.id).sort(),
      [id1, id2].sort(),
    );
    assert.deepEqual(
      loadStars(vaultB).map((s) => s.id).sort(),
      [id3, id4].sort(),
    );
    // Only s3 and s4 survive in manifest on B (s1 deletion won over B's edit!)
    const remainingB = await findSessions(vaultB, {});
    assert.deepEqual(
      remainingB.map((h) => h.entry.id).sort(),
      [id3, id4].sort(),
    );

    // Pull merged state to A, then test 3-way UU conflict: A unstars s3, B unstars s4
    syncVault({ vaultDir: vaultA });
    assert.deepEqual(
      loadStars(vaultA).map((s) => s.id).sort(),
      [id3, id4].sort(),
    );

    unstarSession(vaultA, id3);
    syncVault({ vaultDir: vaultA });

    unstarSession(vaultB, id4);
    const syncB2 = syncVault({ vaultDir: vaultB });
    assert.equal(syncB2.pulled, true);
    assert.equal(syncB2.pushed, true);
    assert.equal(loadStars(vaultB).length, 0);

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("does NOT cascade-delete independent forked/continued sessions or their subagents when deleting a parent session", async () => {
    const tmp = makeTempDir("xzctx-fork-del-");
    const vaultDir = path.join(tmp, "vault");
    initVault({ vaultDir, device: "mac-a", initGit: false });

    const adapter = makeMockAdapter([
      {
        ref: {
          agent: "codex",
          native_id: "root-a",
          source_path: "/mock/root-a.jsonl",
          mtime_ms: 1000,
          size_bytes: 500,
        },
        raw: {
          agent: "codex",
          native_id: "root-a",
          created_at: "2026-12-23T10:00:00Z",
          updated_at: "2026-12-23T10:05:00Z",
          title: "Original session",
          events: [
            { type: "user", ts: "2026-12-23T10:00:01Z", text: "Start" },
            { type: "assistant", ts: "2026-12-23T10:05:00Z", text: "Done" },
          ],
        },
      },
      {
        ref: {
          agent: "codex",
          native_id: "root-a-sub",
          source_path: "/mock/root-a-sub.jsonl",
          mtime_ms: 1001,
          size_bytes: 300,
          parent_native_id: "root-a",
          subagent_role: "worker",
        },
        raw: {
          agent: "codex",
          native_id: "root-a-sub",
          created_at: "2026-12-23T10:01:00Z",
          updated_at: "2026-12-23T10:02:00Z",
          lineage: { parent_native_id: "root-a", relation: "spawn", role: "worker" },
          events: [
            { type: "user", ts: "2026-12-23T10:01:00Z", text: "Sub task" },
            { type: "assistant", ts: "2026-12-23T10:02:00Z", text: "Sub done" },
          ],
        },
      },
      {
        ref: {
          agent: "codex",
          native_id: "fork-b",
          source_path: "/mock/fork-b.jsonl",
          mtime_ms: 1002,
          size_bytes: 500,
          parent_native_id: "root-a",
        },
        raw: {
          agent: "codex",
          native_id: "fork-b",
          created_at: "2026-12-23T11:00:00Z",
          updated_at: "2026-12-23T11:05:00Z",
          title: "Independent forked branch",
          lineage: { parent_native_id: "root-a", relation: "fork" },
          events: [
            { type: "user", ts: "2026-12-23T11:00:01Z", text: "Explore fork" },
            { type: "assistant", ts: "2026-12-23T11:05:00Z", text: "Fork answer" },
          ],
        },
      },
      {
        ref: {
          agent: "codex",
          native_id: "fork-b-sub",
          source_path: "/mock/fork-b-sub.jsonl",
          mtime_ms: 1003,
          size_bytes: 300,
          parent_native_id: "fork-b",
          subagent_role: "tester",
        },
        raw: {
          agent: "codex",
          native_id: "fork-b-sub",
          created_at: "2026-12-23T11:01:00Z",
          updated_at: "2026-12-23T11:02:00Z",
          lineage: { parent_native_id: "fork-b", relation: "spawn", role: "tester" },
          events: [
            { type: "user", ts: "2026-12-23T11:01:00Z", text: "Test fork" },
            { type: "assistant", ts: "2026-12-23T11:02:00Z", text: "Tests pass" },
          ],
        },
      },
    ]);

    await collectSessions({ vaultDir, adapters: [adapter] });
    const rootRes = resolveSessionById(vaultDir, "root-a");
    const rootSubRes = resolveSessionById(vaultDir, "root-a-sub");
    const forkRes = resolveSessionById(vaultDir, "fork-b");
    const forkSubRes = resolveSessionById(vaultDir, "fork-b-sub");

    // Delete root-a: must delete ONLY root-a and root-a-sub (spawn), NOT fork-b or fork-b-sub!
    const del = deleteSession(vaultDir, rootRes.entry.id);
    assert.deepEqual(
      del.deleted.map((d) => d.id).sort(),
      [rootRes.entry.id, rootSubRes.entry.id].sort(),
    );
    assert.equal(fs.existsSync(rootRes.abs_path), false);
    assert.equal(fs.existsSync(rootSubRes.abs_path), false);
    assert.equal(fs.existsSync(forkRes.abs_path), true);
    assert.equal(fs.existsSync(forkSubRes.abs_path), true);

    const remaining = await findSessions(vaultDir, { includeSubagents: true });
    assert.deepEqual(
      remaining.map((h) => h.entry.id).sort(),
      [forkRes.entry.id, forkSubRes.entry.id].sort(),
    );

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("reconciles tombstones & dangling stars on clean Git merges and clears stale watermarks after remote delete+restore", async () => {
    const tmp = makeTempDir("xzctx-sync-reconcile-");
    const bareRemote = path.join(tmp, "remote.git");
    const vaultA = path.join(tmp, "vault-a");
    const vaultB = path.join(tmp, "vault-b");
    execFileSync("git", ["init", "--bare", "-b", "main", bareRemote]);

    initVault({ vaultDir: vaultA, device: "mac-a", remote: bareRemote });
    configureGitUser(vaultA);

    const makeSess = (nid: string) => ({
      ref: {
        agent: "claude-code",
        native_id: nid,
        source_path: `/mock/${nid}.jsonl`,
        mtime_ms: 1000,
        size_bytes: 300,
      },
      raw: {
        agent: "claude-code",
        native_id: nid,
        created_at: "2026-12-23T09:00:00Z",
        updated_at: "2026-12-23T09:01:00Z",
        title: `Session ${nid}`,
        events: [
          { type: "user" as const, ts: "2026-12-23T09:00:01Z", text: `Prompt ${nid}` },
          { type: "assistant" as const, ts: "2026-12-23T09:01:00Z", text: `Reply ${nid}` },
        ],
      },
    });

    // Seed initial vault with sess-r (owned & collected on B later)
    await collectSessions({ vaultDir: vaultA, adapters: [makeMockAdapter([makeSess("base")])] });
    syncVault({ vaultDir: vaultA });

    execFileSync("git", ["clone", bareRemote, vaultB]);
    initVault({ vaultDir: vaultB, device: "linux-b", initGit: false });
    configureGitUser(vaultB);

    // Part 1: Clean (non-conflicting) Git merge where A tombstoned `shared-x` and B collected & starred `shared-x`
    await collectSessions({ vaultDir: vaultA, adapters: [makeMockAdapter([makeSess("shared-x")])] });
    const idX = resolveSessionById(vaultA, "shared-x").entry.id;
    deleteSession(vaultA, idX);
    syncVault({ vaultDir: vaultA });

    await collectSessions({ vaultDir: vaultB, adapters: [makeMockAdapter([makeSess("shared-x")])] });
    starSession(vaultB, idX);
    syncVault({ vaultDir: vaultB });

    // Tombstone must win even without a Git conflict: session deleted & dangling star cleaned!
    assert.ok(loadTombstones(vaultB).some((t) => t.id === idX));
    assert.equal((await findSessions(vaultB, {})).some((h) => h.entry.id === idX), false);
    assert.equal(loadStars(vaultB).some((s) => s.id === idX), false);

    // Pull onto A confirms origin is also completely clean
    syncVault({ vaultDir: vaultA });
    assert.equal((await findSessions(vaultA, {})).some((h) => h.entry.id === idX), false);
    assert.equal(loadStars(vaultA).some((s) => s.id === idX), false);

    // Part 2: B collects & pushes `restorable` (owning native file + watermark).
    // A deletes + syncs, then A restores + syncs. B syncs & runs normal collect (NO --force).
    const restorableAdapter = makeMockAdapter([makeSess("restorable")]);
    await collectSessions({ vaultDir: vaultB, adapters: [restorableAdapter] });
    const idR = resolveSessionById(vaultB, "restorable").entry.id;
    syncVault({ vaultDir: vaultB });

    syncVault({ vaultDir: vaultA });
    deleteSession(vaultA, idR);
    syncVault({ vaultDir: vaultA });
    restoreSession(vaultA, idR);
    syncVault({ vaultDir: vaultA });

    // B pulls deletion + restore, then normal incremental collect (NO --force!) must re-collect it!
    syncVault({ vaultDir: vaultB });
    const repB = await collectSessions({ vaultDir: vaultB, adapters: [restorableAdapter] });
    assert.equal(repB.totals.collected, 1);
    assert.ok((await findSessions(vaultB, {})).some((h) => h.entry.id === idR));

    fs.rmSync(tmp, { recursive: true, force: true });
  });
});
