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
  VaultLockError,
  auditVault,
  buildSessionHandoff,
  checkGitDriftForSession,
  collectSessions,
  deleteSession,
  findSessions,
  getAnnotationsPath,
  getManifestPath,
  getVaultLockPath,
  initVault,
  listVaultTags,
  loadAnnotations,
  loadProjectRoots,
  loadStars,
  loadTombstones,
  parseSinceToIso,
  rebuildManifest,
  resolveSessionById,
  restoreSession,
  starSession,
  syncVault,
  unstarSession,
  updateSessionAnnotation,
  withVaultLock,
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

  it("preserves subagent_ref relative paths & summaries when parent updates while subagent is skipped_unchanged", async () => {
    const tmp = makeTempDir("xzctx-sub-keep-");
    const vaultDir = path.join(tmp, "vault");
    initVault({ vaultDir, device: "mac-a", initGit: false });

    let parentVer = 1;
    const adapter: SessionAdapter = {
      agent: "claude-code",
      async *discover() {
        yield {
          agent: "claude-code",
          native_id: "p-main",
          source_path: "/mock/p-main.jsonl",
          mtime_ms: parentVer === 1 ? 1000 : 2000,
          size_bytes: parentVer === 1 ? 500 : 900,
        };
        yield {
          agent: "claude-code",
          native_id: "p-sub",
          source_path: "/mock/p-sub.jsonl",
          mtime_ms: 1001, // UNCHANGED on run 2!
          size_bytes: 300,
          parent_native_id: "p-main",
          subagent_role: "Researcher",
        };
      },
      async extract(ref): Promise<RawExtractedSession | null> {
        if (ref.native_id === "p-main") {
          const events: RawExtractedSession["events"] = [
            { type: "user", ts: "2026-12-23T10:00:01Z", native_event_id: "u1", text: "Start research" },
            {
              type: "subagent_ref",
              ts: "2026-12-23T10:00:05Z",
              native_event_id: "sr1",
              child_native_id: "p-sub",
              status: "completed",
            },
            { type: "assistant", ts: "2026-12-23T10:01:00Z", native_event_id: "a1", text: "Initial reply" },
          ];
          if (parentVer === 2) {
            events.push(
              { type: "user", ts: "2026-12-23T10:05:00Z", native_event_id: "u2", text: "Follow-up turn" },
              { type: "assistant", ts: "2026-12-23T10:05:30Z", native_event_id: "a2", text: "Second reply" },
            );
          }
          return {
            agent: "claude-code",
            native_id: "p-main",
            created_at: "2026-12-23T10:00:00Z",
            updated_at: parentVer === 1 ? "2026-12-23T10:01:00Z" : "2026-12-23T10:05:30Z",
            title: "Parent session with subagent",
            events,
          };
        }
        return {
          agent: "claude-code",
          native_id: "p-sub",
          created_at: "2026-12-23T10:00:05Z",
          updated_at: "2026-12-23T10:00:30Z",
          lineage: { parent_native_id: "p-main", relation: "spawn", role: "Researcher" },
          events: [
            { type: "user", ts: "2026-12-23T10:00:05Z", text: "Inspect lock" },
            { type: "assistant", ts: "2026-12-23T10:00:30Z", text: "Key finding: add atomic lockfile." },
          ],
        };
      },
    };

    const r1 = await collectSessions({ vaultDir, adapters: [adapter] });
    assert.equal(r1.totals.collected, 2);
    const before = resolveSessionById(vaultDir, "p-main");
    const subRefBefore = before.session.events.find((e) => e.type === "subagent_ref");
    assert.ok(subRefBefore && subRefBefore.type === "subagent_ref");
    assert.ok(subRefBefore.child_path.includes(".subagents/sub__Researcher__"));

    // Run 2: ONLY parent changes, child is skipped_unchanged
    parentVer = 2;
    const r2 = await collectSessions({ vaultDir, adapters: [adapter] });
    assert.equal(r2.totals.collected, 1);
    assert.equal(r2.totals.skipped_unchanged, 1);

    const after = resolveSessionById(vaultDir, "p-main");
    const subRefAfter = after.session.events.find((e) => e.type === "subagent_ref");
    assert.ok(subRefAfter && subRefAfter.type === "subagent_ref");
    assert.equal(subRefAfter.child_path, subRefBefore.child_path);
    assert.equal(subRefAfter.role, "Researcher");
    assert.ok(subRefAfter.summary?.includes("Key finding: add atomic lockfile."));

    // Stat-incremental rebuildManifest must skip rewriting when nothing changed
    const mp = getManifestPath(vaultDir);
    const mtimeBefore = fs.statSync(mp).mtimeMs;
    await new Promise((r) => setTimeout(r, 20));
    rebuildManifest(vaultDir);
    assert.equal(fs.statSync(mp).mtimeMs, mtimeBefore);

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("supports Device #2 init --remote bootstrap (unrelated histories, vault.json/.gitignore merge, duplicate meta.id dedup) and fails loudly on bad remote", async () => {
    const tmp = makeTempDir("xzctx-dev2-");
    const bareRemote = path.join(tmp, "remote.git");
    const vaultA = path.join(tmp, "vault-a");
    const vaultB = path.join(tmp, "vault-b");
    execFileSync("git", ["init", "--bare", "-b", "main", bareRemote]);

    // Device A initializes with remote, collects an UNTITLED version of shared-1, and pushes
    initVault({ vaultDir: vaultA, device: "mac-a", remote: bareRemote });
    configureGitUser(vaultA);
    const adapterA = makeMockAdapter([
      {
        ref: { agent: "claude-code", native_id: "shared-1", source_path: "/mock/s1.jsonl", mtime_ms: 1000, size_bytes: 400 },
        raw: {
          agent: "claude-code",
          native_id: "shared-1",
          created_at: "2026-12-23T10:00:00Z",
          updated_at: "2026-12-23T10:01:00Z",
          // No title & punctuation-only first message so filename has no title slug
          events: [
            { type: "user", ts: "2026-12-23T10:00:01Z", native_event_id: "e1", text: "..." },
            { type: "assistant", ts: "2026-12-23T10:01:00Z", native_event_id: "e2", text: "From device A" },
          ],
        },
      },
    ]);
    await collectSessions({ vaultDir: vaultA, adapters: [adapterA] });
    syncVault({ vaultDir: vaultA });

    // Device B uses `initVault --remote` (fresh git init, UNRELATED history!) instead of git clone,
    // AND collects a TITLED version of the exact same `shared-1` session (different filename)!
    initVault({ vaultDir: vaultB, device: "linux-b", remote: bareRemote });
    configureGitUser(vaultB);
    const adapterB = makeMockAdapter([
      {
        ref: { agent: "claude-code", native_id: "shared-1", source_path: "/mock/s1.jsonl", mtime_ms: 2000, size_bytes: 500 },
        raw: {
          agent: "claude-code",
          native_id: "shared-1",
          created_at: "2026-12-23T10:00:00Z",
          updated_at: "2026-12-23T10:05:00Z",
          title: "Titled Session On Device B",
          events: [
            { type: "user", ts: "2026-12-23T10:00:01Z", native_event_id: "e1", text: "..." },
            { type: "assistant", ts: "2026-12-23T10:05:00Z", native_event_id: "e3", text: "From device B" },
          ],
        },
      },
    ]);
    await collectSessions({ vaultDir: vaultB, adapters: [adapterB] });

    // Sync on Device B must cleanly merge unrelated histories, vault.json/.gitignore, and deduplicate `shared-1`!
    const syncB = syncVault({ vaultDir: vaultB });
    assert.equal(syncB.pulled, true);
    assert.equal(syncB.pushed, true);
    assert.equal(syncB.manifest_sessions, 1);
    assert.equal(syncB.deduplicated_sessions?.length, 1);

    const resolved = resolveSessionById(vaultB, "shared-1");
    assert.ok(resolved.entry.rel_path.includes("Titled-Session-On-Device-B"));
    const replyTexts = resolved.session.events
      .filter((e) => e.type === "assistant")
      .map((e) => (e.type === "assistant" ? e.text : ""));
    assert.ok(replyTexts.includes("From device A"));
    assert.ok(replyTexts.includes("From device B"));

    // Broken remote URL must fail loudly instead of silently returning ok
    execFileSync("git", ["remote", "set-url", "origin", path.join(tmp, "nonexistent-remote.git")], { cwd: vaultB });
    assert.throws(() => syncVault({ vaultDir: vaultB, noPush: true }), /Git fetch from origin/);

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("blocks pushing leaked secrets via pre-push audit firewall unless --force-push-secrets is set, and runs semantic search + relative --since", async () => {
    const tmp = makeTempDir("xzctx-audit-search-");
    const bareRemote = path.join(tmp, "remote.git");
    const vaultDir = path.join(tmp, "vault");
    execFileSync("git", ["init", "--bare", "-b", "main", bareRemote]);
    initVault({ vaultDir, device: "mac-a", remote: bareRemote });
    configureGitUser(vaultDir);

    const adapter = makeMockAdapter([
      {
        ref: { agent: "codex", native_id: "search-1", source_path: "/mock/search-1.jsonl", mtime_ms: 1000, size_bytes: 400 },
        raw: {
          agent: "codex",
          native_id: "search-1",
          created_at: new Date(Date.now() - 2 * 24 * 3600 * 1000).toISOString(),
          updated_at: new Date(Date.now() - 2 * 24 * 3600 * 1000).toISOString(),
          title: "Database connection pooling",
          events: [
            { type: "user", text: "How should we size pgBouncer pools?" },
            { type: "assistant", text: "Use transaction pooling with max 50 server connections." },
          ],
        },
      },
    ]);
    await collectSessions({ vaultDir, adapters: [adapter] });

    // Semantic search must NOT false-match raw JSON structural keys like "assistant" or "tool_call"
    const noiseHits = await findSessions(vaultDir, { query: "assistant" });
    assert.equal(noiseHits.length, 0);
    const realHits = await findSessions(vaultDir, { query: "pgBouncer transaction" });
    assert.equal(realHits.length, 1);
    assert.ok((realHits[0]!.matches?.length ?? 0) >= 1);

    // Relative --since 7d matches (2d old); --since 24h excludes it; invalid throws clear error
    assert.equal((await findSessions(vaultDir, { since: "7d" })).length, 1);
    assert.equal((await findSessions(vaultDir, { since: "24h" })).length, 0);
    assert.ok(parseSinceToIso("2w") < new Date().toISOString());
    assert.throws(() => parseSinceToIso("not-a-date"), /Invalid --since value/);

    // Clean vault audits cleanly and pushes
    assert.equal(auditVault({ vaultDir }).clean, true);
    assert.equal(syncVault({ vaultDir }).pushed, true);

    // Manually inject a leaked secret into a vaulted JSONL file -> audit detects & sync blocks push!
    const sessPath = resolveSessionById(vaultDir, "search-1").abs_path;
    const fakeOpenAiKey = ["sk", "proj", "999988887777666655554444"].join("-");
    const leaked = fs
      .readFileSync(sessPath, "utf8")
      .replace("max 50 server connections", `use key ${fakeOpenAiKey}`);
    fs.writeFileSync(sessPath, leaked, "utf8");

    const audit = auditVault({ vaultDir });
    assert.equal(audit.clean, false);
    assert.ok(audit.high_count >= 1);
    assert.equal(audit.findings[0]!.sample.includes("999988887777666655554444"), false);

    assert.throws(
      () => syncVault({ vaultDir }),
      /Pre-push secret audit blocked push/,
    );

    // Explicit override allows push when user insists
    const forced = syncVault({ vaultDir, forcePushSecrets: true });
    assert.equal(forced.pushed, true);

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("recovers stale dead-PID vault.lock files and enforces cross-process lock contention", async () => {
    const tmp = makeTempDir("xzctx-lock-");
    const vaultDir = path.join(tmp, "vault");
    initVault({ vaultDir, device: "mac-a", initGit: false });
    const lockPath = getVaultLockPath(vaultDir);

    // Write a stale lock owned by a non-existent PID
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: 99999999, acquired_at: new Date().toISOString(), label: "crashed" }),
    );
    const val = await withVaultLock(vaultDir, "test", async () => 42);
    assert.equal(val, 42);
    assert.equal(fs.existsSync(lockPath), false);

    // Write a lock held by an alive PID (parent/init PID 1 or current process via external file without in-process ref)
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, acquired_at: new Date().toISOString(), label: "external" }),
    );
    await assert.rejects(
      () => withVaultLock(vaultDir, "contender", async () => 1, { timeoutMs: 120 }),
      (err: unknown) => err instanceof VaultLockError,
    );
    fs.unlinkSync(lockPath);

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("persists custom titles, notes, and tags in annotations.jsonl (surviving collect --force), supports tag filter & search, and 3-way merges across 2-device Git sync", async () => {
    const tmp = makeTempDir("xzctx-ann-sync-");
    const bareRemote = path.join(tmp, "remote.git");
    const vaultA = path.join(tmp, "vault-a");
    const vaultB = path.join(tmp, "vault-b");
    execFileSync("git", ["init", "--bare", "-b", "main", bareRemote]);
    initVault({ vaultDir: vaultA, device: "mac-a", remote: bareRemote });
    configureGitUser(vaultA);

    const adapter = makeMockAdapter([
      {
        ref: { agent: "claude-code", native_id: "ann-1", source_path: "/mock/ann-1.jsonl", mtime_ms: 1000, size_bytes: 500 },
        raw: {
          agent: "claude-code",
          native_id: "ann-1",
          created_at: "2026-12-23T10:00:00Z",
          updated_at: "2026-12-23T10:01:00Z",
          title: "Original Native Title",
          events: [
            { type: "user", text: "Fix token refresh deadlock" },
            { type: "assistant", text: "Added single-flight mutex." },
          ],
        },
      },
      {
        ref: { agent: "codex", native_id: "ann-2", source_path: "/mock/ann-2.jsonl", mtime_ms: 2000, size_bytes: 500 },
        raw: {
          agent: "codex",
          native_id: "ann-2",
          created_at: "2026-12-23T11:00:00Z",
          updated_at: "2026-12-23T11:01:00Z",
          title: "Unrelated UI tweak",
          events: [
            { type: "user", text: "Adjust button spacing" },
            { type: "assistant", text: "Adjusted." },
          ],
        },
      },
    ]);

    await collectSessions({ vaultDir: vaultA, adapters: [adapter] });
    const s1 = resolveSessionById(vaultA, "ann-1");
    const s2 = resolveSessionById(vaultA, "ann-2");

    // Set base annotation on Device A & push
    const annRes = updateSessionAnnotation(vaultA, s1.entry.id, {
      title: "Base Custom Title",
      note: "Initial investigation",
      tags: ["auth", "wip"],
    });
    assert.equal(annRes.effective_title, "Base Custom Title");
    assert.deepEqual(annRes.effective_tags, ["auth", "wip"]);
    assert.ok(fs.existsSync(getAnnotationsPath(vaultA)));

    // Verify collect --force NEVER overwrites annotations.jsonl
    const rawFileBefore = fs.readFileSync(s1.abs_path, "utf8");
    await collectSessions({ vaultDir: vaultA, adapters: [adapter], force: true });
    assert.equal(fs.readFileSync(s1.abs_path, "utf8"), rawFileBefore);
    assert.equal(loadAnnotations(vaultA).length, 1);

    // Search finds by custom title, note, and filters by tag
    const byTag = await findSessions(vaultA, { tag: "auth" });
    assert.equal(byTag.length, 1);
    assert.equal(byTag[0]!.entry.id, s1.entry.id);
    assert.equal(byTag[0]!.entry.title, "Base Custom Title");
    assert.equal(byTag[0]!.note, "Initial investigation");

    const byNote = await findSessions(vaultA, { query: "investigation" });
    assert.equal(byNote.length, 1);
    assert.equal(byNote[0]!.entry.id, s1.entry.id);
    assert.ok(byNote[0]!.snippets.some((sn) => sn.includes("[note]")));

    const tagStats = listVaultTags(vaultA);
    assert.deepEqual(
      tagStats.map((t) => [t.tag, t.sessions]),
      [
        ["auth", 1],
        ["wip", 1],
      ],
    );

    syncVault({ vaultDir: vaultA });

    // Clone Device B
    execFileSync("git", ["clone", bareRemote, vaultB]);
    initVault({ vaultDir: vaultB, device: "linux-b", initGit: false });
    configureGitUser(vaultB);
    rebuildManifest(vaultB);

    // Concurrent divergent edits on the SAME session:
    // Device A renames title & removes `wip` & adds `v2`
    updateSessionAnnotation(vaultA, s1.entry.id, {
      title: "OAuth Single-Flight Mutex",
      addTags: ["v2"],
      removeTags: ["wip"],
    });
    syncVault({ vaultDir: vaultA });

    // Device B (offline) edits note & adds `reviewed` + annotates s2
    updateSessionAnnotation(vaultB, s1.entry.id, {
      note: "Shipped in v0.2, zero deadlocks",
      addTags: ["reviewed"],
    });
    updateSessionAnnotation(vaultB, s2.entry.id, { tags: ["ui"] });

    // Device B syncs -> auto-resolves annotations.jsonl via field-level 3-way merge!
    const syncB = syncVault({ vaultDir: vaultB });
    assert.equal(syncB.pulled, true);
    assert.equal(syncB.pushed, true);
    assert.ok(syncB.conflicts_auto_merged.includes("annotations.jsonl"));

    const mergedS1 = loadAnnotations(vaultB).find((a) => a.id === s1.entry.id);
    assert.ok(mergedS1);
    assert.equal(mergedS1.title, "OAuth Single-Flight Mutex");
    assert.equal(mergedS1.note, "Shipped in v0.2, zero deadlocks");
    assert.deepEqual(mergedS1.tags, ["auth", "reviewed", "v2"]);

    // Deleting s2 on Device B cleans up its annotation too!
    deleteSession(vaultB, s2.entry.id);
    assert.equal(
      loadAnnotations(vaultB).some((a) => a.id === s2.entry.id),
      false,
    );

    // Clearing title while note/tags remain must preserve title_updated_at so later note edits
    // don't overwrite a newer concurrent remote title edit during 3-way merge
    const cleared = updateSessionAnnotation(vaultB, s1.entry.id, { title: null });
    assert.ok(cleared.annotation);
    assert.equal(cleared.annotation.title, undefined);
    assert.ok(
      cleared.annotation.title_updated_at,
      "clearing title while record remains must preserve title_updated_at",
    );

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("checks Git drift for touched repo files and builds sliced, budget-trimmed agent handoffs", async () => {
    const tmp = makeTempDir("xzctx-handoff-");
    const repoDir = path.join(tmp, "repo");
    const vaultDir = path.join(tmp, "vault");
    fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
    execFileSync("git", ["init", "-b", "main", repoDir]);
    configureGitUser(repoDir);

    fs.writeFileSync(path.join(repoDir, "src", "clean.ts"), "export const a = 1;\n");
    fs.writeFileSync(path.join(repoDir, "src", "committed.ts"), "export const b = 1;\n");
    fs.writeFileSync(path.join(repoDir, "src", "dirty.ts"), "export const c = 1;\n");
    fs.writeFileSync(path.join(repoDir, "src", "gone.ts"), "export const d = 1;\n");
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: repoDir });
    const baseSha = execFileSync("git", ["rev-parse", "--short=8", "HEAD"], {
      cwd: repoDir,
      encoding: "utf8",
    }).trim();

    initVault({ vaultDir, device: "mac-a", initGit: false });

    const adapter = makeMockAdapter([
      {
        ref: { agent: "codex", native_id: "hf-1", source_path: "/mock/hf-1.jsonl", mtime_ms: 1000, size_bytes: 1200 },
        raw: {
          agent: "codex",
          native_id: "hf-1",
          model: "gpt-5",
          cwd_abs: repoDir,
          git_branch: "main",
          git_commit: baseSha,
          created_at: "2026-12-23T10:00:00Z",
          updated_at: "2026-12-23T10:10:00Z",
          title: "Refactor auth modules",
          events: [
            { type: "user", ts: "2026-12-23T10:00:01Z", text: "Turn 1: check clean.ts" },
            { type: "tool_call", ts: "2026-12-23T10:00:02Z", call_id: "c1", name: "read_file", args: { path: path.join(repoDir, "src", "clean.ts") } },
            { type: "tool_result", ts: "2026-12-23T10:00:03Z", call_id: "c1", ok: true, text: "export const a = 1;" },
            { type: "assistant", ts: "2026-12-23T10:00:05Z", text: "clean.ts looks good." },
            { type: "user", ts: "2026-12-23T10:02:00Z", text: "Turn 2: inspect committed, dirty, and gone files" },
            { type: "thinking", ts: "2026-12-23T10:02:01Z", text: "Deep thinking " + "detail ".repeat(150) },
            { type: "tool_call", ts: "2026-12-23T10:02:02Z", call_id: "c2", name: "edit_file", args: { path: path.join(repoDir, "src", "committed.ts"), old_string: "1", new_string: "2" } },
            { type: "tool_call", ts: "2026-12-23T10:02:03Z", call_id: "c3", name: "edit_file", args: { path: path.join(repoDir, "src", "dirty.ts"), old_string: "1", new_string: "2" } },
            { type: "tool_call", ts: "2026-12-23T10:02:04Z", call_id: "c4", name: "edit_file", args: { path: path.join(repoDir, "src", "gone.ts"), old_string: "1", new_string: "2" } },
            { type: "assistant", ts: "2026-12-23T10:02:10Z", text: "Updated all three files cleanly." },
            { type: "user", ts: "2026-12-23T10:05:00Z", text: "Turn 3: verify everything" },
            { type: "assistant", ts: "2026-12-23T10:05:10Z", text: "Verified!" },
          ],
        },
      },
    ]);

    await collectSessions({ vaultDir, adapters: [adapter] });
    const s = resolveSessionById(vaultDir, "hf-1");

    // Collector must have recorded repoRoot in .local/project-roots.json automatically!
    const roots = loadProjectRoots(vaultDir);
    assert.equal(
      fs.realpathSync(roots[s.entry.project_id]!),
      fs.realpathSync(repoDir),
    );

    // Now mutate repo AFTER session: commit change to committed.ts, dirty edit to dirty.ts, delete gone.ts
    fs.writeFileSync(path.join(repoDir, "src", "committed.ts"), "export const b = 99;\n");
    execFileSync("git", ["add", "src/committed.ts"], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "later commit touching committed.ts"], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, "src", "dirty.ts"), "export const c = 42;\n");
    fs.unlinkSync(path.join(repoDir, "src", "gone.ts"));

    // Direct git drift check finds all 4 states without needing explicit repoDir!
    const drift = checkGitDriftForSession(vaultDir, s.session);
    assert.equal(drift.checked, true);
    assert.equal(drift.unchanged_count, 1);
    assert.equal(drift.stale_count, 3);
    const byPath = new Map(drift.files.map((f) => [f.path, f.status]));
    assert.equal(byPath.get("src/clean.ts"), "unchanged");
    assert.equal(byPath.get("src/committed.ts"), "modified_committed");
    assert.equal(byPath.get("src/dirty.ts"), "modified_uncommitted");
    assert.equal(byPath.get("src/gone.ts"), "deleted");

    // Add annotation and build sliced handoff (turns 2-3) with git check + budget trim
    updateSessionAnnotation(vaultDir, s.entry.id, {
      title: "Auth Refactor Handoff",
      note: "Check dirty.ts before continuing",
      tags: ["handoff", "auth"],
    });

    const handoffMd = buildSessionHandoff(vaultDir, s.entry.id, {
      turns: "2-3",
      format: "md",
      checkGit: true,
      maxChars: 1400,
    });
    assert.equal(handoffMd.total_turns, 3);
    assert.deepEqual(handoffMd.selected_turns, [2, 3]);
    assert.equal(handoffMd.trimmed, true);
    assert.ok(
      handoffMd.chars <= 1400,
      `Expected <= 1400 chars, got ${handoffMd.chars}`,
    );
    assert.ok(handoffMd.content.includes("Auth Refactor Handoff"));
    assert.ok(handoffMd.content.includes("Turns 2-3 (2/3 turns"));
    assert.ok(handoffMd.content.includes("### Turn 2 · User"));
    assert.ok(handoffMd.content.includes("Check dirty.ts before continuing"));
    assert.ok(handoffMd.content.includes("src/committed.ts"));
    assert.ok(!handoffMd.content.includes("src/clean.ts")); // turn 1 excluded!

    // Very tight budget (maxChars: 450) must still be respected cleanly!
    const tinyHandoff = buildSessionHandoff(vaultDir, s.entry.id, {
      turns: "2-3",
      format: "md",
      checkGit: true,
      maxChars: 450,
    });
    assert.equal(tinyHandoff.trimmed, true);
    assert.ok(
      tinyHandoff.chars <= 450,
      `Expected <= 450 chars, got ${tinyHandoff.chars}`,
    );

    // Branch switch / rollback drift detection: switching back to an earlier commit where file differs
    // MUST report modified_committed (NOT unchanged)!
    execFileSync("git", ["checkout", "--", "src/dirty.ts", "src/gone.ts"], { cwd: repoDir });
    const laterSha = execFileSync("git", ["rev-parse", "--short=8", "HEAD"], {
      cwd: repoDir,
      encoding: "utf8",
    }).trim();
    execFileSync("git", ["checkout", "-q", baseSha], { cwd: repoDir });
    const rolledBackSession = {
      ...s.session,
      meta: { ...s.session.meta, git_commit: laterSha, files_touched: ["src/committed.ts", "src/clean.ts"] },
    };
    const rollbackDrift = checkGitDriftForSession(vaultDir, rolledBackSession);
    assert.equal(rollbackDrift.checked, true);
    const rbByPath = new Map(rollbackDrift.files.map((f) => [f.path, f.status]));
    assert.equal(rbByPath.get("src/committed.ts"), "modified_committed");
    assert.equal(rbByPath.get("src/clean.ts"), "unchanged");

    // Pre-push / vault audit must also catch secrets pasted into annotations.jsonl!
    updateSessionAnnotation(vaultDir, s.entry.id, {
      note: "Leaked key sk-ant-api03-1234567890ABCDEFGHIJKLMNOPQRSTUVWX",
    });
    const annAudit = auditVault({ vaultDir });
    assert.ok(
      annAudit.findings.some((f) => f.rel_path === "annotations.jsonl" && f.severity === "high"),
      "auditVault must scan annotations.jsonl for leaked secrets",
    );
    updateSessionAnnotation(vaultDir, s.entry.id, {
      note: "Check dirty.ts before continuing",
    });

    // JSONL handoff produces valid Canonical JSONL v1
    const handoffJsonl = buildSessionHandoff(vaultDir, s.entry.id, {
      turns: "1,3",
      format: "jsonl",
    });
    assert.equal(handoffJsonl.selected_turns.length, 2);
    assert.ok(handoffJsonl.content.includes(`"title":"Auth Refactor Handoff"`));

    fs.rmSync(tmp, { recursive: true, force: true });
  });
});
