import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  estimateTokens,
  parseCanonicalJsonl,
  serializeCanonicalJsonl,
  type NativeSessionRef,
  type RawExtractedSession,
  type SessionAdapter,
} from "@xzctx/contract";
import { ClaudeCodeAdapter } from "@xzctx/adapters";
import { readGitBlobStreaming } from "./git-utils.js";
import {
  VaultLockError,
  auditVault,
  buildSessionHandoff,
  checkGitDriftForSession,
  collectSessions,
  deleteSession,
  findSessions,
  getAnnotationsPath,
  getLocalRedactionPath,
  getManifestPath,
  getVaultConfigPath,
  getVaultLockPath,
  initVault,
  listVaultTags,
  loadAnnotations,
  loadProjectRoots,
  loadStars,
  loadTombstones,
  loadWatermarks,
  parseSinceToIso,
  readManifest,
  rebuildManifest,
  resolveSessionById,
  restoreSession,
  saveLocalRedactionConfig,
  saveTombstones,
  saveWatermarks,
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

  // =========================================================================
  // Regression tests for all 12 audit/sync/collector/tombstone/handoff issues
  // =========================================================================

  it("Issue 1: auto-merges >1 MiB conflicting session JSONL and annotations.jsonl without deletion, and aborts merge on Git read failure", async () => {
    const tmp = makeTempDir("xzctx-large-conflict-");
    const bareRemote = path.join(tmp, "remote.git");
    const vaultA = path.join(tmp, "vault-a");
    const vaultB = path.join(tmp, "vault-b");
    execFileSync("git", ["init", "--bare", "-b", "main", bareRemote]);

    initVault({ vaultDir: vaultA, device: "mac-a", remote: bareRemote });
    configureGitUser(vaultA);

    // Build a >1.2 MiB session using ~150 assistant events of 9KB each
    const baseEvents: RawExtractedSession["events"] = [];
    for (let i = 0; i < 150; i++) {
      baseEvents.push({
        type: "user",
        ts: `2026-12-23T10:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z`,
        native_event_id: `base-u-${i}`,
        text: `Prompt ${i}: ${"a".repeat(200)}`,
      });
      baseEvents.push({
        type: "assistant",
        ts: `2026-12-23T10:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.500Z`,
        native_event_id: `base-a-${i}`,
        text: `Payload ${i}: ${"x".repeat(8500)}`,
      });
    }

    await collectSessions({
      vaultDir: vaultA,
      adapters: [
        makeMockAdapter([
          {
            ref: { agent: "claude-code", native_id: "big-sess-1", source_path: "/mock/big.jsonl", mtime_ms: 1000, size_bytes: 1_500_000 },
            raw: {
              agent: "claude-code",
              native_id: "big-sess-1",
              created_at: "2026-12-23T10:00:00Z",
              updated_at: "2026-12-23T10:05:00Z",
              title: "Large session conflict",
              events: baseEvents,
            },
          },
        ]),
      ],
    });

    const bigEntryA = resolveSessionById(vaultA, "big-sess-1");
    assert.ok(
      fs.statSync(bigEntryA.abs_path).size > 1_100_000,
      "Fixture session must exceed Node default 1 MiB execFileSync maxBuffer",
    );

    // Also create a >1.1 MiB annotations.jsonl conflict by adding bulky notes on many synthetic IDs
    const bigNoteBase = "B".repeat(20_000);
    const annLinesBase: string[] = [];
    for (let i = 0; i < 60; i++) {
      annLinesBase.push(
        JSON.stringify({
          id: `ses_pad${String(i).padStart(8, "0")}`,
          note: `${bigNoteBase}-${i}`,
          updated_at: "2026-12-23T10:00:00.000Z",
          note_updated_at: "2026-12-23T10:00:00.000Z",
        }),
      );
    }
    fs.writeFileSync(getAnnotationsPath(vaultA), `${annLinesBase.join("\n")}\n`, "utf8");
    assert.ok(fs.statSync(getAnnotationsPath(vaultA)).size > 1_100_000);

    syncVault({ vaultDir: vaultA });

    // Clone to Device B
    execFileSync("git", ["clone", bareRemote, vaultB], { stdio: "ignore" });
    initVault({ vaultDir: vaultB, device: "mac-b" });
    configureGitUser(vaultB);
    rebuildManifest(vaultB);

    // Device A appends event A + edits annotations.jsonl & pushes
    await collectSessions({
      vaultDir: vaultA,
      adapters: [
        makeMockAdapter([
          {
            ref: { agent: "claude-code", native_id: "big-sess-1", source_path: "/mock/big.jsonl", mtime_ms: 2000, size_bytes: 1_510_000 },
            raw: {
              agent: "claude-code",
              native_id: "big-sess-1",
              created_at: "2026-12-23T10:00:00Z",
              updated_at: "2026-12-23T10:10:00Z",
              title: "Large session conflict",
              events: [
                ...baseEvents,
                { type: "assistant", ts: "2026-12-23T10:10:00Z", native_event_id: "dev-a-end", text: "Tail event from Device A" },
              ],
            },
          },
        ]),
      ],
    });
    updateSessionAnnotation(vaultA, bigEntryA.entry.id, { title: "Title From Device A" });
    syncVault({ vaultDir: vaultA });

    // Device B concurrently appends event B + adds note on annotations.jsonl (both >1 MiB!)
    await collectSessions({
      vaultDir: vaultB,
      adapters: [
        makeMockAdapter([
          {
            ref: { agent: "claude-code", native_id: "big-sess-1", source_path: "/mock/big.jsonl", mtime_ms: 3000, size_bytes: 1_510_000 },
            raw: {
              agent: "claude-code",
              native_id: "big-sess-1",
              created_at: "2026-12-23T10:00:00Z",
              updated_at: "2026-12-23T10:11:00Z",
              title: "Large session conflict",
              events: [
                ...baseEvents,
                { type: "assistant", ts: "2026-12-23T10:11:00Z", native_event_id: "dev-b-end", text: "Tail event from Device B" },
              ],
            },
          },
        ]),
      ],
    });
    updateSessionAnnotation(vaultB, bigEntryA.entry.id, { note: "Note From Device B" });

    const syncB = syncVault({ vaultDir: vaultB });
    assert.ok(syncB.conflicts_auto_merged.some((p) => p.endsWith(".jsonl") && p.startsWith("sessions/")));
    assert.ok(syncB.conflicts_auto_merged.includes("annotations.jsonl"));
    assert.equal(syncB.pushed, true);
    assert.equal(syncB.manifest_sessions, 1, "Large session must NEVER disappear on >1 MiB conflict");

    const mergedB = resolveSessionById(vaultB, "big-sess-1");
    assert.ok(fs.existsSync(mergedB.abs_path));
    const texts = mergedB.session.events
      .filter((e) => e.type === "assistant")
      .map((e) => (e.type === "assistant" ? e.text : ""));
    assert.ok(texts.includes("Tail event from Device A"));
    assert.ok(texts.includes("Tail event from Device B"));

    const mergedAnn = loadAnnotations(vaultB).find((a) => a.id === bigEntryA.entry.id);
    assert.equal(mergedAnn?.title, "Title From Device A");
    assert.equal(mergedAnn?.note, "Note From Device B");

    // Verify read failure during conflict resolution aborts merge cleanly instead of deleting session
    const vaultC = path.join(tmp, "vault-c");
    execFileSync("git", ["clone", bareRemote, vaultC], { stdio: "ignore" });
    initVault({ vaultDir: vaultC, device: "mac-c" });
    configureGitUser(vaultC);
    rebuildManifest(vaultC);

    // Create a conflict between vaultA and vaultC
    const cPath = resolveSessionById(vaultC, "big-sess-1").abs_path;
    const aPath = resolveSessionById(vaultA, "big-sess-1").abs_path;
    fs.appendFileSync(aPath, `${JSON.stringify({ eid: "e_corrupt_a", seq: 999, type: "assistant", text: "Side A" })}\n`);
    syncVault({ vaultDir: vaultA });
    fs.appendFileSync(cPath, `${JSON.stringify({ eid: "e_corrupt_c", seq: 999, type: "assistant", text: "Side C" })}\n`);
    // Commit locally on vaultC, fetch origin/main, then corrupt one loose blob to simulate a git object read failure
    syncVault({ vaultDir: vaultC, noPush: true });
    // Create a clean conflict test with a non-JSONL tracked file? Instead directly corrupt stage blob of a newly created loose object:
    const cRel = path.relative(vaultC, cPath).split(path.sep).join("/");
    // Point vaultC back 1 commit and re-create a tiny fresh conflict so we know its exact loose blob SHA
    const vaultErr = path.join(tmp, "vault-err");
    const bareErr = path.join(tmp, "remote-err.git");
    execFileSync("git", ["init", "--bare", "-b", "main", bareErr]);
    initVault({ vaultDir: vaultErr, device: "mac-err", remote: bareErr });
    configureGitUser(vaultErr);
    await collectSessions({
      vaultDir: vaultErr,
      adapters: [
        makeMockAdapter([
          {
            ref: { agent: "codex", native_id: "err-s1", source_path: "/mock/err.jsonl", mtime_ms: 1000, size_bytes: 200 },
            raw: {
              agent: "codex",
              native_id: "err-s1",
              created_at: "2026-12-23T10:00:00Z",
              updated_at: "2026-12-23T10:01:00Z",
              title: "Read error test",
              events: [
                { type: "user", ts: "2026-12-23T10:00:01Z", native_event_id: "u1", text: "Hello" },
                { type: "assistant", ts: "2026-12-23T10:00:02Z", native_event_id: "a1", text: "World" },
              ],
            },
          },
        ]),
      ],
    });
    syncVault({ vaultDir: vaultErr });
    const vaultErr2 = path.join(tmp, "vault-err-2");
    execFileSync("git", ["clone", bareErr, vaultErr2], { stdio: "ignore" });
    initVault({ vaultDir: vaultErr2, device: "mac-err-2" });
    configureGitUser(vaultErr2);
    rebuildManifest(vaultErr2);
    const errPath1 = resolveSessionById(vaultErr, "err-s1").abs_path;
    const errPath2 = resolveSessionById(vaultErr2, "err-s1").abs_path;
    const errRel = path.relative(vaultErr2, errPath2).split(path.sep).join("/");
    fs.appendFileSync(errPath1, `${JSON.stringify({ eid: "e_err_1", seq: 3, type: "assistant", text: "From err1" })}\n`);
    syncVault({ vaultDir: vaultErr });
    fs.appendFileSync(errPath2, `${JSON.stringify({ eid: "e_err_2", seq: 3, type: "assistant", text: "From err2" })}\n`);
    execFileSync("git", ["add", "--", errRel], { cwd: vaultErr2 });
    execFileSync("git", ["commit", "-m", "local edit"], { cwd: vaultErr2 });
    // Corrupt the local loose blob object on disk -> readGitBlobStreaming AND syncVault MUST throw (never delete session!)
    const localBlobSha = execFileSync("git", ["rev-parse", `HEAD:${errRel}`], { cwd: vaultErr2, encoding: "utf8" }).trim();
    const looseObjPath = path.join(vaultErr2, ".git", "objects", localBlobSha.slice(0, 2), localBlobSha.slice(2));
    assert.equal(fs.existsSync(looseObjPath), true, "Expected loose object for newly committed test blob");
    fs.chmodSync(looseObjPath, 0o644);
    fs.writeFileSync(looseObjPath, "corrupted-git-blob");
    assert.throws(
      () => readGitBlobStreaming(vaultErr2, localBlobSha),
      /Failed to read Git object/,
    );
    assert.throws(
      () => syncVault({ vaultDir: vaultErr2 }),
      /Git merge with origin\/main failed/,
    );
    assert.equal(fs.existsSync(path.join(vaultErr2, ".git", "MERGE_HEAD")), false, "Merge must not remain wedged");
    assert.equal(fs.existsSync(errPath2), true, "Session file must NOT be deleted on Git read failure");
    void cRel;

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("Issue 4 (E2E): redacts structured tool_call args.env.API_KEY during collect so vaulted JSONL passes auditVault cleanly", async () => {
    const tmp = makeTempDir("xzctx-structured-args-e2e-");
    const vaultDir = path.join(tmp, "vault");
    initVault({ vaultDir, device: "mac-a", initGit: false });

    const opaqueApiKey = ["opaque", "env", "secret", "value", "1234567890"].join("_");
    await collectSessions({
      vaultDir,
      adapters: [
        makeMockAdapter([
          {
            ref: { agent: "claude-code", native_id: "struct-e2e-1", source_path: "/mock/struct.jsonl", mtime_ms: 1000, size_bytes: 500 },
            raw: {
              agent: "claude-code",
              native_id: "struct-e2e-1",
              created_at: "2026-12-23T10:00:00Z",
              updated_at: "2026-12-23T10:01:00Z",
              title: "Structured Env Secret Test",
              events: [
                { type: "user", ts: "2026-12-23T10:00:01Z", text: "Run migration with API_KEY" },
                {
                  type: "tool_call",
                  ts: "2026-12-23T10:00:02Z",
                  call_id: "c1",
                  name: "run_command",
                  args: {
                    command: "npm run migrate",
                    env: { API_KEY: opaqueApiKey },
                  },
                },
                { type: "assistant", ts: "2026-12-23T10:00:05Z", text: "Migration succeeded." },
              ],
            },
          },
        ]),
      ],
    });

    const sessPath = resolveSessionById(vaultDir, "struct-e2e-1").abs_path;
    const rawJsonl = fs.readFileSync(sessPath, "utf8");
    assert.equal(rawJsonl.includes(opaqueApiKey), false);
    assert.ok(rawJsonl.includes(`"API_KEY":"[REDACTED]"`));
    assert.equal(auditVault({ vaultDir }).clean, true);

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("Issue 2: audits staged Chinese filenames and auto-merges Chinese filename conflicts under default Git core.quotepath=true", async () => {
    const tmp = makeTempDir("xzctx-cjk-git-");
    const bareRemote = path.join(tmp, "remote.git");
    const vaultA = path.join(tmp, "vault-a");
    const vaultB = path.join(tmp, "vault-b");
    execFileSync("git", ["init", "--bare", "-b", "main", bareRemote]);
    initVault({ vaultDir: vaultA, device: "mac-a", remote: bareRemote });
    configureGitUser(vaultA);
    // Explicitly enforce Git's default path quoting behavior
    execFileSync("git", ["config", "core.quotepath", "true"], { cwd: vaultA });

    await collectSessions({
      vaultDir: vaultA,
      adapters: [
        makeMockAdapter([
          {
            ref: { agent: "claude-code", native_id: "cjk-1", source_path: "/mock/cjk.jsonl", mtime_ms: 1000, size_bytes: 400 },
            raw: {
              agent: "claude-code",
              native_id: "cjk-1",
              created_at: "2026-12-23T10:00:00Z",
              updated_at: "2026-12-23T10:01:00Z",
              title: "中文安全审计与同步测试",
              events: [
                { type: "user", ts: "2026-12-23T10:00:01Z", native_event_id: "u1", text: "请检查密钥脱敏逻辑" },
                { type: "assistant", ts: "2026-12-23T10:00:05Z", native_event_id: "a1", text: "已完成初始排查。" },
              ],
            },
          },
        ]),
      ],
    });

    const entryA = resolveSessionById(vaultA, "cjk-1");
    assert.ok(entryA.entry.rel_path.includes("中文安全审计与同步测试"));

    // Inject a synthetic secret into the Chinese-named session file and stage it
    const fakeSecret = ["ghp", "99887766554433221100aabbcc"].join("_");
    const cleanTextBefore = fs.readFileSync(entryA.abs_path, "utf8");
    fs.writeFileSync(
      entryA.abs_path,
      cleanTextBefore.replace("已完成初始排查。", `泄漏测试 ${fakeSecret}`),
      "utf8",
    );
    execFileSync("git", ["add", "--", entryA.entry.rel_path], { cwd: vaultA });

    // Staged audit MUST scan the Chinese-named file and catch the secret
    const stagedAudit = auditVault({ vaultDir: vaultA, stagedOnly: true });
    assert.equal(stagedAudit.files_scanned, 1);
    assert.equal(stagedAudit.clean, false);
    assert.ok(stagedAudit.high_count >= 1);

    // Sync MUST block pushing the Chinese-named leaked file
    assert.throws(() => syncVault({ vaultDir: vaultA }), /Pre-push secret audit blocked push/);

    // Restore clean content and sync cleanly
    fs.writeFileSync(entryA.abs_path, cleanTextBefore, "utf8");
    assert.equal(syncVault({ vaultDir: vaultA }).pushed, true);

    // Clone to Device B with core.quotepath=true and create a concurrent conflict on the Chinese filename
    execFileSync("git", ["clone", bareRemote, vaultB], { stdio: "ignore" });
    initVault({ vaultDir: vaultB, device: "mac-b" });
    configureGitUser(vaultB);
    execFileSync("git", ["config", "core.quotepath", "true"], { cwd: vaultB });
    rebuildManifest(vaultB);

    await collectSessions({
      vaultDir: vaultA,
      adapters: [
        makeMockAdapter([
          {
            ref: { agent: "claude-code", native_id: "cjk-1", source_path: "/mock/cjk.jsonl", mtime_ms: 2000, size_bytes: 500 },
            raw: {
              agent: "claude-code",
              native_id: "cjk-1",
              created_at: "2026-12-23T10:00:00Z",
              updated_at: "2026-12-23T10:02:00Z",
              title: "中文安全审计与同步测试",
              events: [
                { type: "user", ts: "2026-12-23T10:00:01Z", native_event_id: "u1", text: "请检查密钥脱敏逻辑" },
                { type: "assistant", ts: "2026-12-23T10:00:05Z", native_event_id: "a1", text: "已完成初始排查。" },
                { type: "assistant", ts: "2026-12-23T10:02:00Z", native_event_id: "a2", text: "设备A续写内容" },
              ],
            },
          },
        ]),
      ],
    });
    syncVault({ vaultDir: vaultA });

    await collectSessions({
      vaultDir: vaultB,
      adapters: [
        makeMockAdapter([
          {
            ref: { agent: "claude-code", native_id: "cjk-1", source_path: "/mock/cjk.jsonl", mtime_ms: 3000, size_bytes: 500 },
            raw: {
              agent: "claude-code",
              native_id: "cjk-1",
              created_at: "2026-12-23T10:00:00Z",
              updated_at: "2026-12-23T10:03:00Z",
              title: "中文安全审计与同步测试",
              events: [
                { type: "user", ts: "2026-12-23T10:00:01Z", native_event_id: "u1", text: "请检查密钥脱敏逻辑" },
                { type: "assistant", ts: "2026-12-23T10:00:05Z", native_event_id: "a1", text: "已完成初始排查。" },
                { type: "assistant", ts: "2026-12-23T10:03:00Z", native_event_id: "b2", text: "设备B续写内容" },
              ],
            },
          },
        ]),
      ],
    });

    const syncB = syncVault({ vaultDir: vaultB });
    assert.equal(syncB.pushed, true);
    assert.ok(syncB.conflicts_auto_merged.some((p) => p.includes("中文安全审计与同步测试")));
    const mergedTexts = resolveSessionById(vaultB, "cjk-1").session.events
      .filter((e) => e.type === "assistant")
      .map((e) => (e.type === "assistant" ? e.text : ""));
    assert.ok(mergedTexts.includes("设备A续写内容"));
    assert.ok(mergedTexts.includes("设备B续写内容"));

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("Issue 3: audits before commit so failed sync leaves no poisoned commit, and pre-push scans all pending commits including main^", async () => {
    const tmp = makeTempDir("xzctx-history-audit-");
    const bareRemote = path.join(tmp, "remote.git");
    const vaultDir = path.join(tmp, "vault");
    execFileSync("git", ["init", "--bare", "-b", "main", bareRemote]);
    initVault({ vaultDir, device: "mac-a", remote: bareRemote });
    configureGitUser(vaultDir);

    await collectSessions({
      vaultDir,
      adapters: [
        makeMockAdapter([
          {
            ref: { agent: "codex", native_id: "hist-1", source_path: "/mock/hist.jsonl", mtime_ms: 1000, size_bytes: 300 },
            raw: {
              agent: "codex",
              native_id: "hist-1",
              created_at: "2026-12-23T10:00:00Z",
              updated_at: "2026-12-23T10:01:00Z",
              title: "History Secret Guard",
              events: [
                { type: "user", ts: "2026-12-23T10:00:01Z", text: "Check history guard" },
                { type: "assistant", ts: "2026-12-23T10:00:02Z", text: "Initial safe reply" },
              ],
            },
          },
        ]),
      ],
    });
    assert.equal(syncVault({ vaultDir }).pushed, true);
    const headBefore = execFileSync("git", ["rev-parse", "HEAD"], { cwd: vaultDir, encoding: "utf8" }).trim();

    // Part A: Inject secret on disk -> sync MUST fail BEFORE committing (HEAD unchanged!)
    const sessPath = resolveSessionById(vaultDir, "hist-1").abs_path;
    const cleanSnapshot = fs.readFileSync(sessPath, "utf8");
    const fakeSecretA = ["sk", "proj", "AAAABBBBCCCCDDDDEEEE1111"].join("-");
    fs.writeFileSync(sessPath, cleanSnapshot.replace("Initial safe reply", `Key ${fakeSecretA}`), "utf8");

    assert.throws(() => syncVault({ vaultDir }), /Pre-push secret audit blocked push/);
    const headAfterBlocked = execFileSync("git", ["rev-parse", "HEAD"], { cwd: vaultDir, encoding: "utf8" }).trim();
    assert.equal(headAfterBlocked, headBefore, "Blocked sync must NOT create a poisoned local commit");

    // Fix working tree -> next sync succeeds and remote history has ZERO trace of fakeSecretA
    fs.writeFileSync(sessPath, cleanSnapshot.replace("Initial safe reply", "Fixed sanitized reply"), "utf8");
    assert.equal(syncVault({ vaultDir }).pushed, true);
    const allRemoteCommits = execFileSync("git", ["log", "--all", "-p"], { cwd: bareRemote, encoding: "utf8" });
    assert.equal(allRemoteCommits.includes(fakeSecretA), false);

    // Part B: Even if a secret was manually committed earlier (main^), fixing it in HEAD (main) MUST STILL block push!
    const fakeSecretB = ["sk", "proj", "FFFFGGGGHHHHIIIIJJJJ2222"].join("-");
    fs.writeFileSync(sessPath, cleanSnapshot.replace("Initial safe reply", `HistLeak ${fakeSecretB}`), "utf8");
    execFileSync("git", ["add", "-A"], { cwd: vaultDir });
    execFileSync("git", ["commit", "-m", "poisoned historical commit"], { cwd: vaultDir });

    fs.writeFileSync(sessPath, cleanSnapshot.replace("Initial safe reply", "Clean HEAD commit"), "utf8");
    execFileSync("git", ["add", "-A"], { cwd: vaultDir });
    execFileSync("git", ["commit", "-m", "clean followup commit"], { cwd: vaultDir });

    assert.equal(auditVault({ vaultDir }).clean, true, "Working tree at HEAD is clean");
    assert.throws(
      () => syncVault({ vaultDir }),
      /Pre-push secret audit blocked push.*across pending commits/,
    );
    const remoteLogAfter = execFileSync("git", ["log", "--all", "-p"], { cwd: bareRemote, encoding: "utf8" });
    assert.equal(remoteLogAfter.includes(fakeSecretB), false, "Remote must NOT receive leaked main^ commit");

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("Issue 5: keeps custom redact_literals in local-only .local/redaction.json (never synced) and blocks tracked vault.json redact_literals", async () => {
    const tmp = makeTempDir("xzctx-local-redact-");
    const bareRemote = path.join(tmp, "remote.git");
    const vaultDir = path.join(tmp, "vault");
    execFileSync("git", ["init", "--bare", "-b", "main", bareRemote]);
    initVault({ vaultDir, device: "mac-a", remote: bareRemote });
    configureGitUser(vaultDir);

    // Newly initialized vault.json must not include redact_literals; .local/redaction.json must exist
    const rawVaultJson = JSON.parse(fs.readFileSync(getVaultConfigPath(vaultDir), "utf8")) as Record<string, unknown>;
    assert.equal("redact_literals" in rawVaultJson, false);
    assert.equal(fs.existsSync(getLocalRedactionPath(vaultDir)), true);

    const internalHost = ["secret-gateway", "corp-internal", "example"].join(".");
    const internalWord = ["org-private-token", "77665544"].join("-");
    saveLocalRedactionConfig(vaultDir, {
      redact_patterns: [],
      redact_literals: [internalHost, internalWord],
    });

    await collectSessions({
      vaultDir,
      adapters: [
        makeMockAdapter([
          {
            ref: { agent: "claude-code", native_id: "loc-red-1", source_path: "/mock/loc.jsonl", mtime_ms: 1000, size_bytes: 400 },
            raw: {
              agent: "claude-code",
              native_id: "loc-red-1",
              created_at: "2026-12-23T10:00:00Z",
              updated_at: "2026-12-23T10:01:00Z",
              title: "Local Redaction Test",
              events: [
                { type: "user", ts: "2026-12-23T10:00:01Z", text: `Connect to ${internalHost}` },
                { type: "assistant", ts: "2026-12-23T10:00:02Z", text: `Used ${internalWord} successfully.` },
              ],
            },
          },
        ]),
      ],
    });

    const sessContent = fs.readFileSync(resolveSessionById(vaultDir, "loc-red-1").abs_path, "utf8");
    assert.equal(sessContent.includes(internalHost), false);
    assert.equal(sessContent.includes(internalWord), false);
    assert.ok(sessContent.includes("[REDACTED_CUSTOM]"));
    assert.equal(auditVault({ vaultDir }).clean, true);

    // Sync pushes cleanly and NEVER syncs .local/redaction.json or the custom literals
    assert.equal(syncVault({ vaultDir }).pushed, true);
    const remoteFiles = execFileSync("git", ["ls-tree", "-r", "--name-only", "main"], {
      cwd: bareRemote,
      encoding: "utf8",
    });
    assert.equal(remoteFiles.includes("redaction.json"), false);
    const remoteDump = execFileSync("git", ["log", "--all", "-p"], { cwd: bareRemote, encoding: "utf8" });
    assert.equal(remoteDump.includes(internalHost), false);
    assert.equal(remoteDump.includes(internalWord), false);

    // Legacy: if a user puts redact_literals into tracked vault.json, audit MUST flag it (without leaking plaintext) and sync MUST block!
    const badVaultCfg = { ...rawVaultJson, redact_literals: [internalHost] };
    fs.writeFileSync(getVaultConfigPath(vaultDir), `${JSON.stringify(badVaultCfg, null, 2)}\n`, "utf8");
    const badAudit = auditVault({ vaultDir });
    assert.equal(badAudit.clean, false);
    assert.ok(badAudit.high_count >= 1);
    const vaultJsonFinding = badAudit.findings.find(
      (f) => f.rel_path === "vault.json" && f.rule === "tracked_vault_redact_literals",
    );
    assert.ok(vaultJsonFinding, "auditVault must report tracked_vault_redact_literals on vault.json");
    assert.equal(vaultJsonFinding!.sample.includes(internalHost), false, "Audit sample must not expose literal plaintext");
    assert.throws(() => syncVault({ vaultDir }), /Pre-push secret audit blocked push/);

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("Issue 6: preserves merged cross-device events when local device re-collects, while still allowing local re-redaction", async () => {
    const tmp = makeTempDir("xzctx-crossdev-preserve-");
    const bareRemote = path.join(tmp, "remote.git");
    const vaultA = path.join(tmp, "vault-a");
    const vaultB = path.join(tmp, "vault-b");
    execFileSync("git", ["init", "--bare", "-b", "main", bareRemote]);
    initVault({ vaultDir: vaultA, device: "mac-a", remote: bareRemote });
    configureGitUser(vaultA);

    const firstEvent: RawExtractedSession["events"][number] = {
      type: "user",
      ts: "2026-12-23T10:00:01Z",
      text: "Shared initial prompt",
    };

    // Device A collects [first] and pushes
    await collectSessions({
      vaultDir: vaultA,
      adapters: [
        makeMockAdapter([
          {
            ref: { agent: "claude-code", native_id: "xdev-1", source_path: "/mock/xdev.jsonl", mtime_ms: 1000, size_bytes: 200 },
            raw: {
              agent: "claude-code",
              native_id: "xdev-1",
              created_at: "2026-12-23T10:00:00Z",
              updated_at: "2026-12-23T10:00:05Z",
              title: "Cross Device Session",
              events: [firstEvent],
            },
          },
        ]),
      ],
    });
    syncVault({ vaultDir: vaultA });

    // Clone to Device B
    execFileSync("git", ["clone", bareRemote, vaultB], { stdio: "ignore" });
    initVault({ vaultDir: vaultB, device: "mac-b" });
    configureGitUser(vaultB);
    rebuildManifest(vaultB);

    const customSecretWord = ["corp-merge-secret", "55667788"].join("-");

    // Device A continues with [first, A] (note: NO native_event_id!) and pushes
    await collectSessions({
      vaultDir: vaultA,
      adapters: [
        makeMockAdapter([
          {
            ref: { agent: "claude-code", native_id: "xdev-1", source_path: "/mock/xdev.jsonl", mtime_ms: 2000, size_bytes: 350 },
            raw: {
              agent: "claude-code",
              native_id: "xdev-1",
              created_at: "2026-12-23T10:00:00Z",
              updated_at: "2026-12-23T10:02:00Z",
              title: "Cross Device Session",
              events: [
                firstEvent,
                { type: "assistant", ts: "2026-12-23T10:02:00Z", text: `Event from A mentioning ${customSecretWord}` },
              ],
            },
          },
        ]),
      ],
    });
    syncVault({ vaultDir: vaultA });

    // Device B locally collects [first, B] then syncs -> merged [first, B, A]
    await collectSessions({
      vaultDir: vaultB,
      adapters: [
        makeMockAdapter([
          {
            ref: { agent: "claude-code", native_id: "xdev-1", source_path: "/mock/xdev.jsonl", mtime_ms: 2500, size_bytes: 350 },
            raw: {
              agent: "claude-code",
              native_id: "xdev-1",
              created_at: "2026-12-23T10:00:00Z",
              updated_at: "2026-12-23T10:01:00Z",
              title: "Cross Device Session",
              events: [
                firstEvent,
                { type: "assistant", ts: "2026-12-23T10:01:00Z", text: `Event from B mentioning ${customSecretWord}` },
              ],
            },
          },
        ]),
      ],
    });
    syncVault({ vaultDir: vaultB });

    // Device B continues locally with [first, B, new] and re-collects
    await collectSessions({
      vaultDir: vaultB,
      adapters: [
        makeMockAdapter([
          {
            ref: { agent: "claude-code", native_id: "xdev-1", source_path: "/mock/xdev.jsonl", mtime_ms: 3500, size_bytes: 500 },
            raw: {
              agent: "claude-code",
              native_id: "xdev-1",
              created_at: "2026-12-23T10:00:00Z",
              updated_at: "2026-12-23T10:03:00Z",
              title: "Cross Device Session",
              events: [
                firstEvent,
                { type: "assistant", ts: "2026-12-23T10:01:00Z", text: `Event from B mentioning ${customSecretWord}` },
                { type: "assistant", ts: "2026-12-23T10:03:00Z", text: "New local event on B" },
              ],
            },
          },
        ]),
      ],
    });

    const afterLocalRecollect = resolveSessionById(vaultB, "xdev-1").session;
    const textsAfterRecollect = afterLocalRecollect.events.map((e) =>
      "text" in e ? e.text : "",
    );
    assert.deepEqual(textsAfterRecollect, [
      "Shared initial prompt",
      `Event from B mentioning ${customSecretWord}`,
      `Event from A mentioning ${customSecretWord}`,
      "New local event on B",
    ]);

    // Now add customSecretWord to .local/redaction.json and run collect --force:
    // Both local B (whose no-ID eid shifts!) and foreign A must be redacted cleanly with ZERO duplicates!
    saveLocalRedactionConfig(vaultB, {
      redact_patterns: [],
      redact_literals: [customSecretWord],
    });
    await collectSessions({
      vaultDir: vaultB,
      force: true,
      adapters: [
        makeMockAdapter([
          {
            ref: { agent: "claude-code", native_id: "xdev-1", source_path: "/mock/xdev.jsonl", mtime_ms: 3500, size_bytes: 500 },
            raw: {
              agent: "claude-code",
              native_id: "xdev-1",
              created_at: "2026-12-23T10:00:00Z",
              updated_at: "2026-12-23T10:03:00Z",
              title: "Cross Device Session",
              events: [
                firstEvent,
                { type: "assistant", ts: "2026-12-23T10:01:00Z", text: `Event from B mentioning ${customSecretWord}` },
                { type: "assistant", ts: "2026-12-23T10:03:00Z", text: "New local event on B" },
              ],
            },
          },
        ]),
      ],
    });

    const afterForceRedact = resolveSessionById(vaultB, "xdev-1").session;
    const redactedTexts = afterForceRedact.events.map((e) =>
      "text" in e ? e.text : "",
    );
    assert.deepEqual(redactedTexts, [
      "Shared initial prompt",
      "Event from B mentioning [REDACTED_CUSTOM]",
      "Event from A mentioning [REDACTED_CUSTOM]",
      "New local event on B",
    ]);
    assert.equal(auditVault({ vaultDir: vaultB }).clean, true);

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("Issue 7: preserves last valid session snapshot and does not advance watermark when upstream format drifts", async () => {
    const tmp = makeTempDir("xzctx-drift-preserve-");
    const vaultDir = path.join(tmp, "vault");
    const claudeRoot = path.join(tmp, "claude-projects", "proj-a");
    fs.mkdirSync(claudeRoot, { recursive: true });
    initVault({ vaultDir, device: "mac-a", initGit: false });

    const nativeFile = path.join(claudeRoot, "11111111-2222-3333-4444-555555555555.jsonl");
    const validLines = [
      JSON.stringify({
        type: "user",
        uuid: "u1",
        timestamp: "2026-12-23T10:00:01.000Z",
        cwd: tmp,
        message: { role: "user", content: "Original valid question" },
      }),
      JSON.stringify({
        type: "assistant",
        uuid: "a1",
        timestamp: "2026-12-23T10:00:05.000Z",
        message: { role: "assistant", model: "claude-sonnet-4", content: [{ type: "text", text: "Original valid answer" }] },
      }),
    ].join("\n") + "\n";
    fs.writeFileSync(nativeFile, validLines, "utf8");

    const adapter = new ClaudeCodeAdapter();
    // Point adapter roots to our isolated temp directory via device.json
    const devPath = path.join(vaultDir, ".local", "device.json");
    const devCfg = JSON.parse(fs.readFileSync(devPath, "utf8")) as Record<string, unknown>;
    devCfg.agent_roots = { "claude-code": [path.join(tmp, "claude-projects")] };
    fs.writeFileSync(devPath, `${JSON.stringify(devCfg, null, 2)}\n`, "utf8");

    const rep1 = await collectSessions({ vaultDir, adapters: [adapter] });
    assert.equal(rep1.totals.collected, 1);
    const snap1 = resolveSessionById(vaultDir, "11111111-2222-3333-4444-555555555555");
    const wmBeforeDrift = loadWatermarks(vaultDir)[nativeFile];
    assert.ok(wmBeforeDrift && !wmBeforeDrift.skipped_empty);

    // Simulate upstream protocol drift: rewrite file with >2KB of unrecognized v2 schema records
    const driftedLines = Array.from({ length: 30 }, (_, i) =>
      JSON.stringify({
        type: "v2_envelope_turn",
        id: `t-${i}`,
        payload: "x".repeat(120),
      }),
    ).join("\n") + "\n";
    fs.writeFileSync(nativeFile, driftedLines, "utf8");
    const futureTime = new Date(Date.now() + 5000);
    fs.utimesSync(nativeFile, futureTime, futureTime);

    const rep2 = await collectSessions({ vaultDir, adapters: [adapter] });
    assert.ok(rep2.alerts.some((a) => a.code === "EMPTY_ON_NON_TRIVIAL_FILE"));
    assert.ok(rep2.alerts.some((a) => a.code === "UNKNOWN_SCHEMA_TYPE"));
    // Existing valid vaulted session MUST survive intact!
    assert.equal(fs.existsSync(snap1.abs_path), true, "Last valid snapshot must NOT be deleted on schema drift");
    const afterDrift = resolveSessionById(vaultDir, "11111111-2222-3333-4444-555555555555");
    assert.equal(afterDrift.session.events.length, 2);
    // Watermark must NOT have advanced to skipped_empty!
    const wmAfterDrift = loadWatermarks(vaultDir)[nativeFile];
    assert.equal(wmAfterDrift?.skipped_empty, undefined);
    assert.equal(wmAfterDrift?.mtime_ms, wmBeforeDrift.mtime_ms);

    // Subsequent normal collect MUST NOT silently skip the drifted file!
    const rep3 = await collectSessions({ vaultDir, adapters: [adapter] });
    assert.equal(rep3.totals.skipped_unchanged, 0);
    assert.ok(rep3.alerts.some((a) => a.code === "EMPTY_ON_NON_TRIVIAL_FILE"));

    // Once native file returns to valid format, normal collect recovers cleanly without --force
    const recoveredLines =
      validLines +
      JSON.stringify({
        type: "user",
        uuid: "u2",
        timestamp: "2026-12-23T10:05:01.000Z",
        cwd: tmp,
        message: { role: "user", content: "Recovered turn" },
      }) +
      "\n";
    fs.writeFileSync(nativeFile, recoveredLines, "utf8");
    const laterTime = new Date(Date.now() + 10_000);
    fs.utimesSync(nativeFile, laterTime, laterTime);

    const rep4 = await collectSessions({ vaultDir, adapters: [adapter] });
    assert.equal(rep4.totals.collected, 1);
    assert.equal(rep4.alerts.length, 0);
    assert.equal(resolveSessionById(vaultDir, "11111111-2222-3333-4444-555555555555").session.events.length, 3);

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("Issue 8: audit --staged reads Git staging index content instead of working tree content", async () => {
    const tmp = makeTempDir("xzctx-staged-index-");
    const vaultDir = path.join(tmp, "vault");
    initVault({ vaultDir, device: "mac-a" });
    configureGitUser(vaultDir);

    await collectSessions({
      vaultDir,
      adapters: [
        makeMockAdapter([
          {
            ref: { agent: "codex", native_id: "stg-1", source_path: "/mock/stg.jsonl", mtime_ms: 1000, size_bytes: 300 },
            raw: {
              agent: "codex",
              native_id: "stg-1",
              created_at: "2026-12-23T10:00:00Z",
              updated_at: "2026-12-23T10:01:00Z",
              title: "Staged Index Audit",
              events: [
                { type: "user", ts: "2026-12-23T10:00:01Z", text: "Check staged index" },
                { type: "assistant", ts: "2026-12-23T10:00:02Z", text: "Clean text" },
              ],
            },
          },
        ]),
      ],
    });

    const sess = resolveSessionById(vaultDir, "stg-1");
    const cleanContent = fs.readFileSync(sess.abs_path, "utf8");
    const fakeStagedKey = ["ghp", "11223344556677889900zzyyxx"].join("_");

    // Stage the secret version, then clean ONLY the working tree without re-staging
    fs.writeFileSync(sess.abs_path, cleanContent.replace("Clean text", `Staged ${fakeStagedKey}`), "utf8");
    execFileSync("git", ["add", "--", sess.entry.rel_path], { cwd: vaultDir });
    fs.writeFileSync(sess.abs_path, cleanContent, "utf8");

    // Working-tree audit is clean, BUT staged audit MUST catch the secret in the index!
    assert.equal(auditVault({ vaultDir }).clean, true);
    const stagedReport = auditVault({ vaultDir, stagedOnly: true });
    assert.equal(stagedReport.files_scanned, 1);
    assert.equal(stagedReport.clean, false);
    assert.ok(stagedReport.high_count >= 1);

    // Reverse: stage clean content, write secret ONLY in working tree -> staged audit is clean!
    execFileSync("git", ["add", "--", sess.entry.rel_path], { cwd: vaultDir });
    fs.writeFileSync(sess.abs_path, cleanContent.replace("Clean text", `Unstaged ${fakeStagedKey}`), "utf8");
    assert.equal(auditVault({ vaultDir, stagedOnly: true }).clean, true);
    assert.equal(auditVault({ vaultDir }).clean, false);

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("Issue 9: restoring a parent session does NOT restore independently deleted fork branches or their subagents", async () => {
    const tmp = makeTempDir("xzctx-restore-fork-");
    const vaultDir = path.join(tmp, "vault");
    initVault({ vaultDir, device: "mac-a", initGit: false });

    const adapter = makeMockAdapter([
      {
        ref: { agent: "codex", native_id: "orig-main", source_path: "/mock/orig.jsonl", mtime_ms: 1000, size_bytes: 400 },
        raw: {
          agent: "codex",
          native_id: "orig-main",
          created_at: "2026-12-23T10:00:00Z",
          updated_at: "2026-12-23T10:05:00Z",
          title: "Original Session",
          events: [
            { type: "user", ts: "2026-12-23T10:00:01Z", text: "Root task" },
            { type: "assistant", ts: "2026-12-23T10:05:00Z", text: "Root done" },
          ],
        },
      },
      {
        ref: { agent: "codex", native_id: "orig-spawn", source_path: "/mock/orig-spawn.jsonl", mtime_ms: 1001, size_bytes: 300, parent_native_id: "orig-main", subagent_role: "worker" },
        raw: {
          agent: "codex",
          native_id: "orig-spawn",
          created_at: "2026-12-23T10:01:00Z",
          updated_at: "2026-12-23T10:02:00Z",
          lineage: { parent_native_id: "orig-main", relation: "spawn", role: "worker" },
          events: [
            { type: "user", ts: "2026-12-23T10:01:00Z", text: "Orig sub" },
            { type: "assistant", ts: "2026-12-23T10:02:00Z", text: "Orig sub done" },
          ],
        },
      },
      {
        ref: { agent: "codex", native_id: "fork-branch", source_path: "/mock/fork.jsonl", mtime_ms: 1002, size_bytes: 400, parent_native_id: "orig-main" },
        raw: {
          agent: "codex",
          native_id: "fork-branch",
          created_at: "2026-12-23T11:00:00Z",
          updated_at: "2026-12-23T11:05:00Z",
          title: "Independent Fork",
          lineage: { parent_native_id: "orig-main", relation: "fork" },
          events: [
            { type: "user", ts: "2026-12-23T11:00:01Z", text: "Fork exploration" },
            { type: "assistant", ts: "2026-12-23T11:05:00Z", text: "Fork answer" },
          ],
        },
      },
      {
        ref: { agent: "codex", native_id: "fork-spawn", source_path: "/mock/fork-spawn.jsonl", mtime_ms: 1003, size_bytes: 300, parent_native_id: "fork-branch", subagent_role: "reviewer" },
        raw: {
          agent: "codex",
          native_id: "fork-spawn",
          created_at: "2026-12-23T11:01:00Z",
          updated_at: "2026-12-23T11:02:00Z",
          lineage: { parent_native_id: "fork-branch", relation: "spawn", role: "reviewer" },
          events: [
            { type: "user", ts: "2026-12-23T11:01:00Z", text: "Fork sub" },
            { type: "assistant", ts: "2026-12-23T11:02:00Z", text: "Fork sub done" },
          ],
        },
      },
    ]);

    await collectSessions({ vaultDir, adapters: [adapter] });
    const origId = resolveSessionById(vaultDir, "orig-main").entry.id;
    const origSpawnId = resolveSessionById(vaultDir, "orig-spawn").entry.id;
    const forkId = resolveSessionById(vaultDir, "fork-branch").entry.id;
    const forkSpawnId = resolveSessionById(vaultDir, "fork-spawn").entry.id;

    // 1. Delete independent fork first -> tombstones fork + fork-spawn
    deleteSession(vaultDir, forkId);
    // 2. Delete original session -> tombstones orig + orig-spawn
    deleteSession(vaultDir, origId);
    assert.equal(loadTombstones(vaultDir).length, 4);

    // 3. Restore ONLY original session -> must restore ONLY orig + orig-spawn, NOT fork or fork-spawn!
    const restOrig = restoreSession(vaultDir, origId);
    assert.deepEqual(
      restOrig.restored.map((t) => t.id).sort(),
      [origId, origSpawnId].sort(),
    );
    assert.deepEqual(
      loadTombstones(vaultDir).map((t) => t.id).sort(),
      [forkId, forkSpawnId].sort(),
    );

    // 4. Re-collect -> fork & fork-spawn must stay tombstoned and NOT resurrect
    await collectSessions({ vaultDir, adapters: [adapter] });
    const manifestIds = readManifest(vaultDir, true).map((m) => m.id).sort();
    assert.deepEqual(manifestIds, [origId, origSpawnId].sort());

    // 5. Explicitly restoring fork restores fork + fork-spawn cleanly
    const restFork = restoreSession(vaultDir, forkId);
    assert.deepEqual(
      restFork.restored.map((t) => t.id).sort(),
      [forkId, forkSpawnId].sort(),
    );
    assert.equal(loadTombstones(vaultDir).length, 0);

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("Issue 10: resolves multi-level subagent lineage (main -> child -> grandchild), nested paths, root_id, and intermediate subagent_ref", async () => {
    const tmp = makeTempDir("xzctx-multilevel-sub-");
    const vaultDir = path.join(tmp, "vault");
    initVault({ vaultDir, device: "mac-a", initGit: false });

    // Intentionally give grandchild the newest mtime_ms so discovery order puts grandchild first
    const makeTreeAdapter = (grandchildReply: string, grandchildMtime: number) =>
      makeMockAdapter([
        {
          ref: { agent: "claude-code", native_id: "lvl0-main", source_path: "/mock/m.jsonl", mtime_ms: 1000, size_bytes: 500 },
          raw: {
            agent: "claude-code",
            native_id: "lvl0-main",
            created_at: "2026-12-23T10:00:00Z",
            updated_at: "2026-12-23T10:10:00Z",
            title: "Multi Level Orchestrator",
            events: [
              { type: "user", ts: "2026-12-23T10:00:01Z", text: "Coordinate research and verification" },
              { type: "assistant", ts: "2026-12-23T10:10:00Z", text: "Orchestration done." },
            ],
          },
        },
        {
          ref: { agent: "claude-code", native_id: "lvl1-child", source_path: "/mock/c.jsonl", mtime_ms: 2000, size_bytes: 400, parent_native_id: "lvl0-main", subagent_role: "researcher" },
          raw: {
            agent: "claude-code",
            native_id: "lvl1-child",
            created_at: "2026-12-23T10:01:00Z",
            updated_at: "2026-12-23T10:08:00Z",
            lineage: { parent_native_id: "lvl0-main", relation: "spawn", role: "researcher" },
            events: [
              { type: "user", ts: "2026-12-23T10:01:01Z", text: "Delegate verification to grandchild" },
              { type: "assistant", ts: "2026-12-23T10:08:00Z", text: "Research summary complete." },
            ],
          },
        },
        {
          ref: { agent: "claude-code", native_id: "lvl2-grandchild", source_path: "/mock/g.jsonl", mtime_ms: grandchildMtime, size_bytes: 350, parent_native_id: "lvl1-child", subagent_role: "verifier" },
          raw: {
            agent: "claude-code",
            native_id: "lvl2-grandchild",
            created_at: "2026-12-23T10:02:00Z",
            updated_at: "2026-12-23T10:06:00Z",
            lineage: { parent_native_id: "lvl1-child", relation: "spawn", role: "verifier" },
            events: [
              { type: "user", ts: "2026-12-23T10:02:01Z", text: "Run deep check" },
              { type: "assistant", ts: "2026-12-23T10:06:00Z", text: grandchildReply },
            ],
          },
        },
      ]);

    const rep1 = await collectSessions({
      vaultDir,
      adapters: [makeTreeAdapter("Grandchild verification v1 passed.", 3000)],
    });
    assert.equal(rep1.totals.collected, 3);
    assert.equal(rep1.totals.subagents, 2);

    const main = resolveSessionById(vaultDir, "lvl0-main");
    const child = resolveSessionById(vaultDir, "lvl1-child");
    const grandchild = resolveSessionById(vaultDir, "lvl2-grandchild");

    // Verify full lineage chain: root_id must point to top-level main for BOTH child and grandchild
    assert.equal(child.session.meta.lineage?.parent_id, main.entry.id);
    assert.equal(child.session.meta.lineage?.root_id, main.entry.id);
    assert.equal(grandchild.session.meta.lineage?.parent_id, child.entry.id);
    assert.equal(grandchild.session.meta.lineage?.root_id, main.entry.id);

    // Verify grandchild is clustered inside child.subagents/, NOT an orphan path
    const expectedChildSubDir = `${child.entry.rel_path.slice(0, -".jsonl".length)}.subagents/`;
    assert.ok(
      grandchild.entry.rel_path.startsWith(expectedChildSubDir),
      `Expected grandchild under "${expectedChildSubDir}", got "${grandchild.entry.rel_path}"`,
    );

    // Verify BOTH main -> child AND child -> grandchild have valid, resolvable subagent_ref links
    const mainRef = main.session.events.find(
      (e) => e.type === "subagent_ref" && e.child_id === child.entry.id,
    );
    assert.ok(mainRef && mainRef.type === "subagent_ref");
    assert.equal(
      path.resolve(path.dirname(main.abs_path), mainRef.child_path),
      child.abs_path,
    );

    const childRef = child.session.events.find(
      (e) => e.type === "subagent_ref" && e.child_id === grandchild.entry.id,
    );
    assert.ok(childRef && childRef.type === "subagent_ref", "Intermediate subagent must have subagent_ref to grandchild");
    assert.equal(
      path.resolve(path.dirname(child.abs_path), childRef.child_path),
      grandchild.abs_path,
    );
    assert.ok(childRef.summary?.includes("Grandchild verification v1 passed."));

    // Incremental update to grandchild alone must refresh intermediate child's subagent_ref summary
    await collectSessions({
      vaultDir,
      adapters: [makeTreeAdapter("Grandchild verification v2 updated.", 4000)],
    });
    const childUpdated = resolveSessionById(vaultDir, "lvl1-child");
    const childRefUpdated = childUpdated.session.events.find(
      (e) => e.type === "subagent_ref" && e.child_id === grandchild.entry.id,
    );
    assert.ok(childRefUpdated && childRefUpdated.type === "subagent_ref");
    assert.ok(childRefUpdated.summary?.includes("Grandchild verification v2 updated."));

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("Issues 11 & 12: enforces CJK maxTokens and JSONL budget errors, and detects Git drift under dialogue + --turns", async () => {
    const tmp = makeTempDir("xzctx-handoff-fixes-");
    const vaultDir = path.join(tmp, "vault");
    const repoDir = path.join(tmp, "repo");
    initVault({ vaultDir, device: "mac-a", initGit: false });

    fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
    configureGitUser(repoDir);
    fs.writeFileSync(path.join(repoDir, "README.md"), "# Initial README\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "src", "other.ts"), "export const x = 1;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });
    const baseSha = execFileSync("git", ["rev-parse", "--short=8", "HEAD"], {
      cwd: repoDir,
      encoding: "utf8",
    }).trim();

    const longChineseText = "请仔细检查中文长会话的预算裁剪与漂移检测表现。".repeat(300); // ~6600 CJK chars (~19.8KB UTF-8, ~4950 tokens)
    await collectSessions({
      vaultDir,
      adapters: [
        makeMockAdapter([
          {
            ref: { agent: "claude-code", native_id: "hf-fix-1", source_path: "/mock/hffix.jsonl", mtime_ms: 1000, size_bytes: 22_000 },
            raw: {
              agent: "claude-code",
              native_id: "hf-fix-1",
              cwd_abs: repoDir,
              git_branch: "main",
              git_commit: baseSha,
              created_at: "2026-12-23T10:00:00Z",
              updated_at: "2026-12-23T10:10:00Z",
              title: "中文交接与漂移测试",
              events: [
                { type: "user", ts: "2026-12-23T10:00:01Z", text: "第一轮：请阅读 README.md 并总结。" },
                { type: "tool_call", ts: "2026-12-23T10:00:02Z", call_id: "c1", name: "read_file", args: { path: path.join(repoDir, "README.md") } },
                { type: "tool_result", ts: "2026-12-23T10:00:03Z", call_id: "c1", ok: true, text: "# Initial README\n" },
                { type: "assistant", ts: "2026-12-23T10:00:05Z", text: longChineseText },
                { type: "user", ts: "2026-12-23T10:05:01Z", text: "第二轮：检查 src/other.ts。" },
                { type: "tool_call", ts: "2026-12-23T10:05:02Z", call_id: "c2", name: "read_file", args: { path: path.join(repoDir, "src", "other.ts") } },
                { type: "tool_result", ts: "2026-12-23T10:05:03Z", call_id: "c2", ok: true, text: "export const x = 1;\n" },
                { type: "assistant", ts: "2026-12-23T10:05:05Z", text: "已检查 other.ts。" },
              ],
            },
          },
        ]),
      ],
    });

    // Mutate README.md in the repo after collection
    fs.writeFileSync(path.join(repoDir, "README.md"), "# Updated README with drift\n", "utf8");
    const sess = resolveSessionById(vaultDir, "hf-fix-1");

    // Issue 12: --profile dialogue + --turns 1 + checkGit MUST detect README.md drift (and exclude Turn 2's src/other.ts)
    const dialogueDrift = buildSessionHandoff(vaultDir, sess.entry.id, {
      profile: "dialogue",
      turns: "1",
      checkGit: true,
      repoDir,
    });
    assert.equal(dialogueDrift.git_drift?.checked, true);
    assert.deepEqual(
      dialogueDrift.git_drift?.files.map((f) => ({ path: f.path, status: f.status })),
      [{ path: "README.md", status: "modified_uncommitted" }],
    );
    assert.equal(
      dialogueDrift.session.events.some((e) => e.type === "tool_call" || e.type === "tool_result"),
      false,
      "Dialogue projection must still omit tool events from the body",
    );

    // Issue 11A: 6000+ CJK chars with maxTokens: 2000 MUST trim and stay <= 2000 tokens
    const cjkBudget = buildSessionHandoff(vaultDir, sess.entry.id, {
      format: "md",
      maxTokens: 2000,
      checkGit: false,
    });
    assert.equal(cjkBudget.trimmed, true);
    assert.ok(
      cjkBudget.approx_tokens <= 2000,
      `Expected approx_tokens <= 2000, got ${cjkBudget.approx_tokens}`,
    );
    assert.ok(estimateTokens(cjkBudget.content) <= 2000);

    // Issue 11B: Infeasible JSONL budget (200 chars or 50 tokens) MUST throw explicit error instead of silently exceeding
    assert.throws(
      () =>
        buildSessionHandoff(vaultDir, sess.entry.id, {
          format: "jsonl",
          maxChars: 200,
          checkGit: false,
        }),
      /Budget too small for valid JSONL output/,
    );
    assert.throws(
      () =>
        buildSessionHandoff(vaultDir, sess.entry.id, {
          format: "jsonl",
          maxTokens: 50,
          checkGit: false,
        }),
      /Budget too small for valid JSONL output/,
    );

    // Issue 11C: Feasible tight JSONL budget trims cleanly to valid Canonical JSONL within budget
    const tightJsonl = buildSessionHandoff(vaultDir, sess.entry.id, {
      format: "jsonl",
      maxChars: 900,
      checkGit: false,
    });
    assert.equal(tightJsonl.trimmed, true);
    assert.ok(
      tightJsonl.chars <= 900,
      `Expected JSONL chars <= 900, got ${tightJsonl.chars}`,
    );
    const parsedJsonl = parseCanonicalJsonl(tightJsonl.content);
    assert.equal(parsedJsonl.meta.id, sess.entry.id);
    assert.ok(parsedJsonl.events.length >= 1);

    // Issue 11D: Extreme tiny CJK/emoji budget (maxTokens=10) & dual budget remain strictly valid
    const extremeCjk = buildSessionHandoff(vaultDir, sess.entry.id, {
      format: "md",
      maxTokens: 10,
      checkGit: false,
    });
    assert.equal(extremeCjk.trimmed, true);
    assert.ok(extremeCjk.approx_tokens <= 10);
    assert.ok(estimateTokens(extremeCjk.content) <= 10);

    const dualBudget = buildSessionHandoff(vaultDir, sess.entry.id, {
      format: "md",
      maxChars: 700,
      maxTokens: 250,
      checkGit: false,
    });
    assert.equal(dualBudget.trimmed, true);
    assert.ok(dualBudget.chars <= 700);
    assert.ok(dualBudget.approx_tokens <= 250);

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("Issue 1 (mid-conflict MERGE_HEAD): aborts merge and preserves session file if Git blob read fails during autoResolveConflicts", async () => {
    if (process.platform === "win32") return;
    const tmp = makeTempDir("xzctx-issue1-mergehead-");
    const bareRemote = path.join(tmp, "remote.git");
    const vaultA = path.join(tmp, "vault-a");
    const vaultB = path.join(tmp, "vault-b");
    const shimDir = path.join(tmp, "git-shim");

    execFileSync("git", ["init", "--bare", "-b", "main", bareRemote], { stdio: "ignore" });
    initVault({ vaultDir: vaultA, device: "dev-a", remote: bareRemote });
    configureGitUser(vaultA);

    await collectSessions({
      vaultDir: vaultA,
      adapters: [
        makeMockAdapter([
          {
            ref: {
              agent: "claude-code",
              native_id: "mergehead-fail-1",
              source_path: "/fake/mergehead.jsonl",
              mtime_ms: 1700000000000,
              size_bytes: 200,
            },
            raw: {
              agent: "claude-code",
              native_id: "mergehead-fail-1",
              title: "Merge Head Failure Test",
              created_at: "2026-12-24T10:00:00.000Z",
              updated_at: "2026-12-24T10:01:00.000Z",
              events: [
                { type: "user", native_event_id: "u1", ts: "2026-12-24T10:00:00.000Z", text: "base turn" },
                { type: "assistant", native_event_id: "a1", ts: "2026-12-24T10:01:00.000Z", text: "base reply" },
              ],
            },
          },
        ]),
      ],
    });
    syncVault({ vaultDir: vaultA });

    execFileSync("git", ["clone", bareRemote, vaultB], { stdio: "ignore" });
    initVault({ vaultDir: vaultB, device: "dev-b" });
    configureGitUser(vaultB);

    const relPath = readManifest(vaultA, true)[0]!.rel_path;
    const pathA = path.join(vaultA, relPath);
    const pathB = path.join(vaultB, relPath);

    // Diverge A and B on the same session and commit B locally first (so pre-commit audit doesn't run under the shim)
    const parsedA = parseCanonicalJsonl(fs.readFileSync(pathA, "utf8"));
    parsedA.events.push({ eid: "e_from_a_only", seq: 3, ts: "2026-12-24T10:02:00.000Z", type: "user", text: "remote edit A" });
    parsedA.meta.updated_at = "2026-12-24T10:02:00.000Z";
    fs.writeFileSync(pathA, serializeCanonicalJsonl(parsedA), "utf8");
    syncVault({ vaultDir: vaultA });

    const parsedB = parseCanonicalJsonl(fs.readFileSync(pathB, "utf8"));
    parsedB.events.push({ eid: "e_from_b_only", seq: 3, ts: "2026-12-24T10:03:00.000Z", type: "user", text: "local edit B" });
    parsedB.meta.updated_at = "2026-12-24T10:03:00.000Z";
    const expectedLocalContent = serializeCanonicalJsonl(parsedB);
    fs.writeFileSync(pathB, expectedLocalContent, "utf8");
    execFileSync("git", ["add", "--", relPath], { cwd: vaultB });
    execFileSync("git", ["commit", "-m", "dev-b-local"], { cwd: vaultB, stdio: "ignore" });

    // Create a git shim that lets `git merge` enter MERGE_HEAD conflict state and ONLY fails `cat-file blob <sha>` inside autoResolveConflicts
    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    fs.mkdirSync(shimDir, { recursive: true });
    const shimMarker = path.join(tmp, "catfile-hit.flag");
    fs.writeFileSync(
      path.join(shimDir, "git"),
      `#!/bin/sh
if [ "$1" = "cat-file" ] && [ "$2" = "blob" ]; then
  echo "$3" >> "${shimMarker}"
  echo "fatal: simulated mid-conflict blob read failure" >&2
  exit 128
fi
exec "${realGit}" "$@"
`,
      { mode: 0o755 },
    );

    const origPath = process.env.PATH ?? "";
    try {
      process.env.PATH = `${shimDir}:${origPath}`;
      assert.throws(
        () => syncVault({ vaultDir: vaultB }),
        /simulated mid-conflict blob read failure/,
      );
    } finally {
      process.env.PATH = origPath;
    }

    // Confirm cat-file blob was actually reached on a 40-hex stage blob SHA during active conflict resolution
    assert.ok(fs.existsSync(shimMarker), "cat-file blob must have been invoked during autoResolveConflicts");
    assert.match(fs.readFileSync(shimMarker, "utf8").trim(), /^[0-9a-f]{40}$/i);

    // MERGE_HEAD must have been aborted cleanly and Device B's session file must remain intact
    assert.equal(fs.existsSync(path.join(vaultB, ".git", "MERGE_HEAD")), false);
    assert.equal(fs.existsSync(pathB), true);
    assert.equal(fs.readFileSync(pathB, "utf8"), expectedLocalContent);

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("Issues 3 & 5 (hardening): blocks deleted historical secrets, evil merge commits, force-staged .local/redaction.json, and 3-way merges vault.json removals", () => {
    const tmp = makeTempDir("xzctx-issue35-hardening-");
    const fakeGhp = ["ghp", "11223344556677889900aabbccddeeff1122"].join("_");
    const secretLit = ["ultra", "secret", "corp", "literal", "9988"].join("-");

    // A. C1 adds secret -> C2 deletes session -> first-push syncVault must still block C1
    const bareA = path.join(tmp, "bare-a.git");
    const vaultA = path.join(tmp, "vault-a");
    execFileSync("git", ["init", "--bare", "-b", "main", bareA], { stdio: "ignore" });
    initVault({ vaultDir: vaultA, device: "dev-a", remote: bareA });
    configureGitUser(vaultA);
    fs.mkdirSync(path.join(vaultA, "sessions/claude-code/2026-12"), { recursive: true });
    const leakFile = path.join(vaultA, "sessions/claude-code/2026-12/deleted-leak.jsonl");
    fs.writeFileSync(leakFile, `{"text":"${fakeGhp}"}\n`, "utf8");
    execFileSync("git", ["add", "."], { cwd: vaultA });
    execFileSync("git", ["commit", "-m", "c1-leak"], { cwd: vaultA, stdio: "ignore" });
    fs.unlinkSync(leakFile);
    execFileSync("git", ["add", "-A"], { cwd: vaultA });
    execFileSync("git", ["commit", "-m", "c2-delete"], { cwd: vaultA, stdio: "ignore" });
    assert.throws(
      () => syncVault({ vaultDir: vaultA }),
      /Pre-push secret audit blocked push/,
    );

    // B. Evil merge commit M introducing a secret only during conflict resolution (--cc)
    const bareB = path.join(tmp, "bare-b.git");
    const vaultB = path.join(tmp, "vault-b");
    execFileSync("git", ["init", "--bare", "-b", "main", bareB], { stdio: "ignore" });
    initVault({ vaultDir: vaultB, device: "dev-b", remote: bareB });
    configureGitUser(vaultB);
    fs.mkdirSync(path.join(vaultB, "sessions/claude-code/2026-12"), { recursive: true });
    const mf = path.join(vaultB, "sessions/claude-code/2026-12/merge-test.jsonl");
    fs.writeFileSync(mf, "line1\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: vaultB });
    execFileSync("git", ["commit", "-m", "base"], { cwd: vaultB, stdio: "ignore" });
    syncVault({ vaultDir: vaultB });
    execFileSync("git", ["checkout", "-b", "side"], { cwd: vaultB, stdio: "ignore" });
    fs.writeFileSync(mf, "line1\nside\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: vaultB });
    execFileSync("git", ["commit", "-m", "side"], { cwd: vaultB, stdio: "ignore" });
    execFileSync("git", ["checkout", "main"], { cwd: vaultB, stdio: "ignore" });
    fs.writeFileSync(mf, "line1\nmain\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: vaultB });
    execFileSync("git", ["commit", "-m", "main"], { cwd: vaultB, stdio: "ignore" });
    try {
      execFileSync("git", ["merge", "side"], { cwd: vaultB, stdio: "ignore" });
    } catch {
      // expected conflict
    }
    fs.writeFileSync(mf, `line1\nmain\nside\n{"leak":"${fakeGhp}"}\n`, "utf8");
    execFileSync("git", ["add", "."], { cwd: vaultB });
    execFileSync("git", ["commit", "-m", "evil-merge"], { cwd: vaultB, stdio: "ignore" });
    assert.throws(
      () => syncVault({ vaultDir: vaultB }),
      /Pre-push secret audit blocked push[\s\S]*github_token/,
    );

    // C. Force-staged `.local/redaction.json` must be flagged by staged & full audit without leaking raw literals
    const vaultC = path.join(tmp, "vault-c");
    initVault({ vaultDir: vaultC, device: "dev-c" });
    configureGitUser(vaultC);
    saveLocalRedactionConfig(vaultC, { redact_patterns: [], redact_literals: [secretLit] });
    execFileSync("git", ["add", "-f", ".local/redaction.json"], { cwd: vaultC });
    const stagedLocal = auditVault({ vaultDir: vaultC, stagedOnly: true });
    assert.equal(stagedLocal.high_count, 1);
    assert.equal(stagedLocal.findings[0]?.rule, "tracked_local_redaction");
    assert.equal(JSON.stringify(stagedLocal).includes(secretLit), false);

    const fullLocal = auditVault({ vaultDir: vaultC });
    assert.ok(fullLocal.findings.some((f) => f.rule === "tracked_local_redaction"));
    assert.equal(JSON.stringify(fullLocal).includes(secretLit), false);

    // D. 3-way vault.json conflict merge honors removal of deprecated redact_literals on one device
    const bareD = path.join(tmp, "bare-d.git");
    const vD1 = path.join(tmp, "vault-d1");
    const vD2 = path.join(tmp, "vault-d2");
    execFileSync("git", ["init", "--bare", "-b", "main", bareD], { stdio: "ignore" });
    initVault({ vaultDir: vD1, device: "dev-1", remote: bareD });
    configureGitUser(vD1);
    const vjson1 = getVaultConfigPath(vD1);
    const baseCfg = JSON.parse(fs.readFileSync(vjson1, "utf8")) as Record<string, unknown>;
    fs.writeFileSync(vjson1, `${JSON.stringify({ ...baseCfg, redact_literals: [secretLit] }, null, 2)}\n`, "utf8");
    syncVault({ vaultDir: vD1, forcePushSecrets: true });

    execFileSync("git", ["clone", bareD, vD2], { stdio: "ignore" });
    initVault({ vaultDir: vD2, device: "dev-2" });
    configureGitUser(vD2);

    // Device 1 migrates redact_literals out of vault.json and adds a pattern (conflicting hunk with Device 2)
    fs.writeFileSync(
      vjson1,
      `${JSON.stringify({ ...baseCfg, default_profile: "default", redact_patterns: ["^CORP_A_[0-9]+$"] }, null, 2)}\n`,
      "utf8",
    );
    syncVault({ vaultDir: vD1 });

    // Device 2 modifies default_profile and adds another pattern on the legacy vault.json (still carrying redact_literals)
    const vjson2 = getVaultConfigPath(vD2);
    fs.writeFileSync(
      vjson2,
      `${JSON.stringify({ ...baseCfg, default_profile: "slim", redact_patterns: ["^CORP_B_[0-9]+$"], redact_literals: [secretLit] }, null, 2)}\n`,
      "utf8",
    );
    execFileSync("git", ["add", "vault.json"], { cwd: vD2 });
    execFileSync("git", ["commit", "-m", "dev2-edit-profile"], { cwd: vD2, stdio: "ignore" });

    // Merge must auto-resolve vault.json WITHOUT resurrecting the deleted redact_literals
    const resD2 = syncVault({ vaultDir: vD2, forcePushSecrets: true });
    assert.ok(resD2.conflicts_auto_merged.includes("vault.json"));
    const mergedCfg = JSON.parse(fs.readFileSync(vjson2, "utf8")) as {
      default_profile: string;
      redact_patterns: string[];
      redact_literals?: string[];
    };
    assert.equal(mergedCfg.default_profile, "slim");
    assert.deepEqual([...mergedCfg.redact_patterns].sort(), ["^CORP_A_[0-9]+$", "^CORP_B_[0-9]+$"]);
    assert.equal("redact_literals" in mergedCfg, false);

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("Issue 6 (hardening): merges cleanly on freshly cloned vault without manifest, preserves identical no-ts foreign text, and handles v0.2.0 upgrade without local_eids", async () => {
    const tmp = makeTempDir("xzctx-issue6-hardening-");

    // A. Freshly cloned vault (no .local/manifest.jsonl) where Device B has a different title
    const bare = path.join(tmp, "bare.git");
    const vaultA = path.join(tmp, "vault-a");
    const vaultB = path.join(tmp, "vault-b");
    execFileSync("git", ["init", "--bare", "-b", "main", bare], { stdio: "ignore" });
    initVault({ vaultDir: vaultA, device: "dev-a", remote: bare });
    configureGitUser(vaultA);

    await collectSessions({
      vaultDir: vaultA,
      adapters: [
        makeMockAdapter([
          {
            ref: { agent: "claude-code", native_id: "cloned-shared", source_path: "/fake/a.jsonl", mtime_ms: 1000, size_bytes: 200 },
            raw: {
              agent: "claude-code",
              native_id: "cloned-shared",
              title: "Title From Device A",
              created_at: "2026-12-24T10:00:00.000Z",
              updated_at: "2026-12-24T10:05:00.000Z",
              events: [
                { type: "user", native_event_id: "u1", ts: "2026-12-24T10:00:00.000Z", text: "shared start" },
                { type: "assistant", native_event_id: "a1", ts: "2026-12-24T10:01:00.000Z", text: "shared reply" },
                { type: "user", native_event_id: "uA", ts: "2026-12-24T10:05:00.000Z", text: "exclusive from device A" },
              ],
            },
          },
        ]),
      ],
    });
    syncVault({ vaultDir: vaultA });

    execFileSync("git", ["clone", bare, vaultB], { stdio: "ignore" });
    assert.equal(fs.existsSync(getManifestPath(vaultB)), false);
    await collectSessions({
      vaultDir: vaultB,
      adapters: [
        makeMockAdapter([
          {
            ref: { agent: "claude-code", native_id: "cloned-shared", source_path: "/fake/b.jsonl", mtime_ms: 2000, size_bytes: 200 },
            raw: {
              agent: "claude-code",
              native_id: "cloned-shared",
              title: "Title From Device B",
              created_at: "2026-12-24T10:00:00.000Z",
              updated_at: "2026-12-24T10:06:00.000Z",
              events: [
                { type: "user", native_event_id: "u1", ts: "2026-12-24T10:00:00.000Z", text: "shared start" },
                { type: "assistant", native_event_id: "a1", ts: "2026-12-24T10:01:00.000Z", text: "shared reply" },
                { type: "user", native_event_id: "uB", ts: "2026-12-24T10:06:00.000Z", text: "exclusive from device B" },
              ],
            },
          },
        ]),
      ],
    });
    const monthDirB = path.join(vaultB, "sessions/claude-code/2026-12");
    const filesB = fs.readdirSync(monthDirB).filter((f) => f.endsWith(".jsonl"));
    assert.equal(filesB.length, 1, `Expected 1 merged session file, got: ${filesB.join(", ")}`);
    const mergedB = parseCanonicalJsonl(fs.readFileSync(path.join(monthDirB, filesB[0]!), "utf8"));
    const mergedTexts = mergedB.events.map((e) => ("text" in e ? e.text : ""));
    assert.ok(mergedTexts.includes("exclusive from device A"));
    assert.ok(mergedTexts.includes("exclusive from device B"));

    // B. Identical short text ("continue") without timestamps on Device A and Device B
    const vaultC = path.join(tmp, "vault-c");
    initVault({ vaultDir: vaultC, device: "dev-b" });
    await collectSessions({
      vaultDir: vaultC,
      adapters: [
        makeMockAdapter([
          {
            ref: { agent: "claude-code", native_id: "nots-shared", source_path: "/fake/c.jsonl", mtime_ms: 1000, size_bytes: 200 },
            raw: {
              agent: "claude-code",
              native_id: "nots-shared",
              created_at: "2026-12-24T10:00:00.000Z",
              events: [
                { type: "user", native_event_id: "u1", text: "start" },
                { type: "assistant", native_event_id: "a1", text: "ok" },
                { type: "user", native_event_id: "uB", text: "continue" },
              ],
            },
          },
        ]),
      ],
    });
    const fpC = path.join(vaultC, readManifest(vaultC, false)[0]!.rel_path);
    const diskC = parseCanonicalJsonl(fs.readFileSync(fpC, "utf8"));
    diskC.events.push({ eid: "e_foreign_dup1", seq: 4, type: "user", text: "continue" });
    diskC.events.push({ eid: "e_foreign_dup2", seq: 5, type: "assistant", text: "foreign reply from A" });
    fs.writeFileSync(fpC, serializeCanonicalJsonl(diskC), "utf8");

    await collectSessions({
      vaultDir: vaultC,
      adapters: [
        makeMockAdapter([
          {
            ref: { agent: "claude-code", native_id: "nots-shared", source_path: "/fake/c.jsonl", mtime_ms: 2000, size_bytes: 300 },
            raw: {
              agent: "claude-code",
              native_id: "nots-shared",
              created_at: "2026-12-24T10:00:00.000Z",
              events: [
                { type: "user", native_event_id: "u1", text: "start" },
                { type: "assistant", native_event_id: "a1", text: "ok" },
                { type: "user", native_event_id: "uB", text: "continue" },
                { type: "user", native_event_id: "uB2", text: "new local turn" },
              ],
            },
          },
        ]),
      ],
    });
    const afterC = parseCanonicalJsonl(fs.readFileSync(fpC, "utf8"));
    assert.ok(afterC.events.some((e) => e.eid === "e_foreign_dup1"));
    assert.ok(afterC.events.some((e) => e.eid === "e_foreign_dup2"));

    // C. v0.2.0 upgrade path (watermark lacks local_eids) + no-ID local re-redaction + foreign event scrubbing
    const vaultD = path.join(tmp, "vault-d");
    initVault({ vaultDir: vaultD, device: "dev-b" });
    const corpHost = ["internal", "upgrade", "host", "corp"].join(".");
    const upgradeAdapter = makeMockAdapter([
      {
        ref: { agent: "claude-code", native_id: "upgrade-v020", source_path: "/fake/u.jsonl", mtime_ms: 1000, size_bytes: 200 },
        raw: {
          agent: "claude-code",
          native_id: "upgrade-v020",
          title: "Upgrade Path",
          created_at: "2026-12-24T10:00:00.000Z",
          updated_at: "2026-12-24T10:02:00.000Z",
          events: [
            { type: "user", ts: "2026-12-24T10:00:00.000Z", text: `call ${corpHost}` },
            { type: "assistant", ts: "2026-12-24T10:01:00.000Z", text: `done ${corpHost}` },
          ],
        },
      },
    ]);
    await collectSessions({ vaultDir: vaultD, adapters: [upgradeAdapter] });
    const wms = loadWatermarks(vaultD);
    delete wms["/fake/u.jsonl"]!.local_eids;
    saveWatermarks(vaultD, wms);

    const fpD = path.join(vaultD, readManifest(vaultD, false)[0]!.rel_path);
    const diskD = parseCanonicalJsonl(fs.readFileSync(fpD, "utf8"));
    diskD.events.push({
      eid: "e_foreign_u_a",
      seq: 3,
      ts: "2026-12-24T10:03:00.000Z",
      type: "user",
      text: `device A hit ${corpHost}`,
    });
    fs.writeFileSync(fpD, serializeCanonicalJsonl(diskD), "utf8");

    saveLocalRedactionConfig(vaultD, { redact_patterns: [], redact_literals: [corpHost] });
    await collectSessions({ vaultDir: vaultD, adapters: [upgradeAdapter], force: true });
    const rawAfterD = fs.readFileSync(fpD, "utf8");
    const parsedAfterD = parseCanonicalJsonl(rawAfterD);
    assert.equal(rawAfterD.includes(corpHost), false);
    assert.equal(parsedAfterD.events.length, 3, "No duplicate shifted-eid local events; foreign event preserved");
    assert.ok(parsedAfterD.events.some((e) => e.eid === "e_foreign_u_a"));

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("Issues 7, 9 & 10 (hardening): keeps drifted untitled parent path stable for new children, resolves 4-level & cyclic subagents, and isolates legacy v0.2.0 fork tombstones", async () => {
    const tmp = makeTempDir("xzctx-issue7910-hardening-");

    // A. Untitled existing parent drifts in a later month while a brand-new child arrives
    const vaultA = path.join(tmp, "vault-a");
    initVault({ vaultDir: vaultA, device: "dev-a" });
    let drifted = false;
    const driftTreeAdapter: SessionAdapter = {
      agent: "claude-code",
      async *discover() {
        yield {
          agent: "claude-code",
          native_id: "main-untitled",
          source_path: "/fake/main.jsonl",
          mtime_ms: drifted ? Date.parse("2026-12-15T10:00:00Z") : Date.parse("2026-04-01T10:00:00Z"),
          size_bytes: 500,
        };
        if (drifted) {
          yield {
            agent: "claude-code",
            native_id: "child-new",
            source_path: "/fake/child-new.jsonl",
            mtime_ms: Date.parse("2026-12-15T10:01:00Z"),
            size_bytes: 500,
            parent_native_id: "main-untitled",
          };
        }
      },
      async extract(ref) {
        if (ref.native_id === "main-untitled") {
          if (drifted) {
            return {
              agent: "claude-code",
              native_id: "main-untitled",
              events: [],
              diagnostics: {
                total_lines: 10,
                parse_errors: 0,
                unknown_record_types: { v2_msg: 10 },
                unknown_block_types: {},
              },
            };
          }
          return {
            agent: "claude-code",
            native_id: "main-untitled",
            created_at: "2026-04-01T10:00:00Z",
            events: [
              { type: "user", text: "---" },
              { type: "assistant", text: "ok" },
            ],
          };
        }
        return {
          agent: "claude-code",
          native_id: "child-new",
          created_at: "2026-12-15T10:01:00Z",
          lineage: { parent_native_id: "main-untitled", relation: "spawn", role: "worker2" },
          events: [
            { type: "user", text: "child task" },
            { type: "assistant", text: "child done" },
          ],
        };
      },
    };
    await collectSessions({ vaultDir: vaultA, adapters: [driftTreeAdapter] });
    drifted = true;
    await collectSessions({ vaultDir: vaultA, adapters: [driftTreeAdapter] });
    const manifestA = readManifest(vaultA, false);
    const mainA = manifestA.find((m) => m.native_id === "main-untitled")!;
    const childA = manifestA.find((m) => m.native_id === "child-new")!;
    assert.ok(mainA.rel_path.includes("/2026-04/"));
    assert.ok(
      childA.rel_path.startsWith(`${mainA.rel_path.slice(0, -".jsonl".length)}.subagents/`),
      `Expected child under real parent .subagents dir, got ${childA.rel_path}`,
    );

    // B. 4-level incremental subagent tree + cyclic parent_native_id termination
    const vaultB = path.join(tmp, "vault-b");
    initVault({ vaultDir: vaultB, device: "dev-b" });
    let phase = 1;
    const deepAdapter: SessionAdapter = {
      agent: "claude-code",
      async *discover() {
        yield { agent: "claude-code", native_id: "lvl0", source_path: "/fake/0.jsonl", mtime_ms: 1000, size_bytes: 200 };
        yield { agent: "claude-code", native_id: "lvl1", source_path: "/fake/1.jsonl", mtime_ms: 1001, size_bytes: 200, parent_native_id: "lvl0" };
        if (phase >= 2) {
          yield { agent: "claude-code", native_id: "lvl2", source_path: "/fake/2.jsonl", mtime_ms: 2000, size_bytes: 200, parent_native_id: "lvl1" };
          yield { agent: "claude-code", native_id: "lvl3", source_path: "/fake/3.jsonl", mtime_ms: 2001, size_bytes: 200, parent_native_id: "lvl2" };
        }
        yield { agent: "claude-code", native_id: "cycA", source_path: "/fake/ca.jsonl", mtime_ms: 1002, size_bytes: 200, parent_native_id: "cycB" };
        yield { agent: "claude-code", native_id: "cycB", source_path: "/fake/cb.jsonl", mtime_ms: 1003, size_bytes: 200, parent_native_id: "cycA" };
      },
      async extract(ref) {
        const parentMap: Record<string, string> = {
          lvl1: "lvl0",
          lvl2: "lvl1",
          lvl3: "lvl2",
          cycA: "cycB",
          cycB: "cycA",
        };
        const p = parentMap[ref.native_id];
        return {
          agent: "claude-code",
          native_id: ref.native_id,
          title: `Node ${ref.native_id}`,
          created_at: "2026-12-24T10:00:00Z",
          updated_at: "2026-12-24T10:05:00Z",
          ...(p ? { lineage: { parent_native_id: p, relation: "spawn", role: ref.native_id } } : {}),
          events: [
            { type: "user", text: `Work ${ref.native_id}` },
            { type: "assistant", text: `Finished ${ref.native_id}` },
          ],
        };
      },
    };
    await collectSessions({ vaultDir: vaultB, adapters: [deepAdapter] });
    phase = 2;
    await collectSessions({ vaultDir: vaultB, adapters: [deepAdapter] });
    const manifestB = readManifest(vaultB, false);
    const byNat = new Map(manifestB.map((m) => [m.native_id, m]));
    const lvl0 = byNat.get("lvl0")!;
    const lvl1 = byNat.get("lvl1")!;
    const lvl2 = byNat.get("lvl2")!;
    const lvl3 = byNat.get("lvl3")!;
    assert.equal(lvl1.lineage?.root_id, lvl0.id);
    assert.equal(lvl2.lineage?.root_id, lvl0.id);
    assert.equal(lvl3.lineage?.root_id, lvl0.id);
    assert.equal(lvl3.lineage?.parent_id, lvl2.id);
    for (const [parentEntry, childEntry] of [
      [lvl0, lvl1],
      [lvl1, lvl2],
      [lvl2, lvl3],
    ] as const) {
      const parsed = parseCanonicalJsonl(fs.readFileSync(path.join(vaultB, parentEntry.rel_path), "utf8"));
      const refEv = parsed.events.find(
        (e) => e.type === "subagent_ref" && e.child_id === childEntry.id,
      );
      assert.ok(refEv && refEv.type === "subagent_ref");
      const resolved = path.resolve(path.dirname(path.join(vaultB, parentEntry.rel_path)), refEv.child_path);
      assert.equal(resolved, path.join(vaultB, childEntry.rel_path));
    }
    assert.ok(byNat.has("cycA") && byNat.has("cycB"));

    // C. Legacy v0.2.0 tombstones (no relation field) only cascade restore to matching-timestamp descendants
    const vaultC = path.join(tmp, "vault-c");
    initVault({ vaultDir: vaultC, device: "dev-c" });
    saveTombstones(vaultC, [
      { id: "ses_parent000001", agent: "claude-code", native_id: "p1", deleted_at: "2026-12-24T12:00:00Z", device: "dev-c" },
      { id: "ses_spawn0000001", agent: "claude-code", native_id: "s1", deleted_at: "2026-12-24T12:00:00Z", device: "dev-c", parent_id: "ses_parent000001" },
      { id: "ses_grand0000001", agent: "claude-code", native_id: "g1", deleted_at: "2026-12-24T12:00:00Z", device: "dev-c", parent_id: "ses_spawn0000001" },
      { id: "ses_fork00000001", agent: "claude-code", native_id: "f1", deleted_at: "2026-12-24T10:00:00Z", device: "dev-c", parent_id: "ses_parent000001" },
      { id: "ses_forksub00001", agent: "claude-code", native_id: "fs1", deleted_at: "2026-12-24T10:00:00Z", device: "dev-c", parent_id: "ses_fork00000001" },
    ]);
    const restoredLegacy = restoreSession(vaultC, "ses_parent000001");
    assert.deepEqual(
      restoredLegacy.restored.map((t) => t.id).sort(),
      ["ses_grand0000001", "ses_parent000001", "ses_spawn0000001"],
    );
    assert.deepEqual(
      loadTombstones(vaultC).map((t) => t.id).sort(),
      ["ses_fork00000001", "ses_forksub00001"],
    );

    fs.rmSync(tmp, { recursive: true, force: true });
  });
});
