import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  CONTRACT_VERSION,
  parseCanonicalJsonl,
  serializeCanonicalJsonl,
  type CanonicalSession,
} from "@xzctx/contract";
import {
  initVault,
  rebuildManifest,
  saveHealthSnapshot,
  type CollectOptions,
  type CollectReport,
} from "@xzctx/vault";
import {
  startWebServer,
  type AnnotationUpdateResponse,
  type DeleteSessionResponse,
  type HandoffResponse,
  type SessionDetailResponse,
  type SessionListResponse,
  type StarToggleResponse,
  type StatsResponse,
  type WebServerHandle,
} from "./index.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeSession(vaultDir: string, relPath: string, session: CanonicalSession): void {
  const abs = path.join(vaultDir, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, serializeCanonicalJsonl(session), "utf8");
}

function rawHttpRequest(
  port: number,
  rawPath: string,
  method = "GET",
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: rawPath,
        method,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("@xzctx/web server API and static SPA serving", () => {
  let tmpRoot: string;
  let vaultDir: string;
  let clientDir: string;
  let handle: WebServerHandle;

  let collectCalls: CollectOptions[] = [];
  let collectGate: Promise<void> | null = null;
  let releaseCollectGate: (() => void) | null = null;

  before(async () => {
    tmpRoot = makeTempDir("xzctx-web-test-");
    vaultDir = path.join(tmpRoot, "vault");
    clientDir = path.join(tmpRoot, "client");
    fs.mkdirSync(path.join(clientDir, "assets"), { recursive: true });
    fs.writeFileSync(
      path.join(clientDir, "index.html"),
      "<!doctype html><html><body><div id='root'>xzctx-spa</div></body></html>\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(clientDir, "assets", "app-abc123.js"),
      "console.log('xzctx');\n",
      "utf8",
    );
    const outsideSecret = path.join(tmpRoot, "secret.txt");
    fs.writeFileSync(outsideSecret, "TOP_SECRET_DATA\n", "utf8");
    fs.symlinkSync(outsideSecret, path.join(clientDir, "escaped-link.txt"));

    initVault({ vaultDir, device: "test-mac", initGit: false });

    // Main session 1 (2026-12, claude-code, project github.com/acme/alpha) with 2 subagents
    writeSession(
      vaultDir,
      "sessions/claude-code/2026-12/20261223-1000__oauth-refresh-race__aaaa1111.jsonl",
      {
        meta: {
          v: CONTRACT_VERSION,
          type: "meta",
          id: "ses_aaaa11110001",
          native_id: "cc-main-1",
          agent: "claude-code",
          model: "claude-sonnet-4",
          device: "test-mac",
          project_id: "github.com/acme/alpha",
          git_branch: "main",
          title: "Fix OAuth refresh race condition",
          files_touched: ["src/auth/refresh.ts"],
          stats: {
            events: 7,
            turns: 1,
            tool_calls: 2,
            subagents: 2,
            tokens_in: 1200,
            tokens_out: 450,
          },
          profile: "default",
          created_at: "2026-12-23T10:00:00.000Z",
          updated_at: "2026-12-23T10:05:00.000Z",
        },
        events: [
          {
            eid: "e1",
            seq: 1,
            ts: "2026-12-23T10:00:01.000Z",
            type: "user",
            text: "Debug why OAuth refresh tokens fail under concurrent load.",
          },
          {
            eid: "e2",
            seq: 2,
            ts: "2026-12-23T10:00:02.000Z",
            type: "thinking",
            text: "Let me inspect the refresh lock implementation.",
          },
          {
            eid: "e3",
            seq: 3,
            ts: "2026-12-23T10:00:03.000Z",
            type: "tool_call",
            call_id: "tc1",
            name: "Bash",
            category: "exec",
            target: "npm test",
            args: { command: "npm test" },
          },
          {
            eid: "e4",
            seq: 4,
            ts: "2026-12-23T10:00:04.000Z",
            type: "tool_result",
            call_id: "tc1",
            ok: true,
            text: "all ok output",
          },
          {
            eid: "e5",
            seq: 5,
            ts: "2026-12-23T10:00:05.000Z",
            type: "tool_call",
            call_id: "tc2",
            name: "Bash",
            category: "exec",
            target: "npm run lint",
            args: { command: "npm run lint" },
          },
          {
            eid: "e6",
            seq: 6,
            ts: "2026-12-23T10:00:06.000Z",
            type: "tool_result",
            call_id: "tc2",
            ok: false,
            text: "Lint error in refresh.ts",
          },
          {
            eid: "e7",
            seq: 7,
            ts: "2026-12-23T10:00:10.000Z",
            type: "subagent_ref",
            child_id: "ses_sub11110001",
            child_path: "20261223-1000__oauth-refresh-race__aaaa1111.subagents/sub__research__sub11110.jsonl",
            role: "researcher",
            summary: "Found missing mutex in refreshToken()",
            status: "completed",
          },
          {
            eid: "e8",
            seq: 8,
            ts: "2026-12-23T10:04:00.000Z",
            type: "assistant",
            text: "Added a single-flight mutex around refreshToken() to prevent race conditions.",
          },
        ],
      },
    );

    // Subagent 1 (linked via both lineage.parent_id and parent's subagent_ref)
    writeSession(
      vaultDir,
      "sessions/claude-code/2026-12/20261223-1000__oauth-refresh-race__aaaa1111.subagents/sub__research__sub11110.jsonl",
      {
        meta: {
          v: CONTRACT_VERSION,
          type: "meta",
          id: "ses_sub11110001",
          native_id: "cc-sub-1",
          agent: "claude-code",
          device: "test-mac",
          project_id: "github.com/acme/alpha",
          title: "Scan auth files",
          lineage: {
            parent_id: "ses_aaaa11110001",
            root_id: "ses_aaaa11110001",
            relation: "spawn",
            role: "researcher",
          },
          stats: { events: 2, turns: 1, tool_calls: 0, subagents: 0 },
          profile: "default",
          created_at: "2026-12-23T10:00:10.000Z",
          updated_at: "2026-12-23T10:01:00.000Z",
        },
        events: [
          { eid: "s1", seq: 1, type: "user", text: "Scan auth mutex logic" },
          { eid: "s2", seq: 2, type: "assistant", text: "Found missing mutex in refreshToken()." },
        ],
      },
    );

    // Subagent 2 (linked ONLY via lineage.parent_id, no subagent_ref event in parent)
    writeSession(
      vaultDir,
      "sessions/claude-code/2026-12/20261223-1000__oauth-refresh-race__aaaa1111.subagents/sub__verify__sub22220.jsonl",
      {
        meta: {
          v: CONTRACT_VERSION,
          type: "meta",
          id: "ses_sub22220002",
          native_id: "cc-sub-2",
          agent: "claude-code",
          device: "test-mac",
          project_id: "github.com/acme/alpha",
          title: "Verify auth fix",
          lineage: {
            parent_id: "ses_aaaa11110001",
            root_id: "ses_aaaa11110001",
            relation: "spawn",
            role: "verifier",
          },
          stats: { events: 2, turns: 1, tool_calls: 0, subagents: 0 },
          profile: "default",
          created_at: "2026-12-23T10:02:00.000Z",
          updated_at: "2026-12-23T10:03:00.000Z",
        },
        events: [
          { eid: "v1", seq: 1, type: "user", text: "Run auth tests" },
          { eid: "v2", seq: 2, type: "assistant", text: "Tests green." },
        ],
      },
    );

    // Main session 2 (2026-12, codex, project github.com/acme/alpha-ui — shares prefix with alpha!)
    writeSession(
      vaultDir,
      "sessions/codex/2026-12/20261222-0900__sidebar-polish__aaaa2222.jsonl",
      {
        meta: {
          v: CONTRACT_VERSION,
          type: "meta",
          id: "ses_aaaa22220002",
          native_id: "cx-main-2",
          agent: "codex",
          model: "gpt-5",
          device: "test-mac",
          project_id: "github.com/acme/alpha-ui",
          title: "Polish sidebar navigation layout",
          stats: {
            events: 2,
            turns: 1,
            tool_calls: 1,
            subagents: 0,
            tokens_in: 800,
            tokens_out: 200,
          },
          profile: "default",
          created_at: "2026-12-22T09:00:00.000Z",
          updated_at: "2026-12-22T09:30:00.000Z",
        },
        events: [
          { eid: "c1", seq: 1, type: "user", text: "Tighten sidebar spacing and keyboard shortcuts" },
          { eid: "c2", seq: 2, type: "assistant", text: "Updated sidebar padding and added Cmd+K shortcut." },
        ],
      },
    );

    // Main session 3 (2026-11, cursor, project untracked/test-mac/beta)
    writeSession(
      vaultDir,
      "sessions/cursor/2026-11/20261115-0800__sqlite-wal__bbbb3333.jsonl",
      {
        meta: {
          v: CONTRACT_VERSION,
          type: "meta",
          id: "ses_bbbb33330003",
          native_id: "cur-main-3",
          agent: "cursor",
          device: "test-mac",
          project_id: "untracked/test-mac/beta",
          title: "Investigate SQLite WAL checkpoint lag",
          stats: {
            events: 2,
            turns: 2,
            tool_calls: 3,
            subagents: 0,
          },
          profile: "default",
          created_at: "2026-11-15T08:00:00.000Z",
          updated_at: "2026-11-15T08:45:00.000Z",
        },
        events: [
          { eid: "b1", seq: 1, type: "user", text: "Why is SQLite WAL checkpoint stalling?" },
          { eid: "b2", seq: 2, type: "assistant", text: "Long-running read transaction prevented checkpointing." },
        ],
      },
    );

    rebuildManifest(vaultDir);
    saveHealthSnapshot(
      vaultDir,
      [
        {
          agent: "claude-code",
          discovered: 3,
          collected: 3,
          subagents: 2,
          skipped_unchanged: 0,
          skipped_empty: 0,
          errors: 0,
          raw_bytes: 5000,
          vault_bytes: 2000,
        },
        {
          agent: "codex",
          discovered: 1,
          collected: 1,
          subagents: 0,
          skipped_unchanged: 0,
          skipped_empty: 0,
          errors: 0,
          raw_bytes: 2000,
          vault_bytes: 1000,
        },
      ],
      [
        {
          severity: "warn",
          code: "UNKNOWN_SCHEMA_TYPE",
          agent: "codex",
          message: "Detected unknown record type foo(1)",
        },
      ],
    );

    handle = await startWebServer({
      vaultDir,
      host: "127.0.0.1",
      port: 0,
      clientDir,
      collectFn: async (opts?: CollectOptions): Promise<CollectReport> => {
        collectCalls.push(opts ?? {});
        if (collectGate) {
          await collectGate;
        }
        return {
          vault_dir: vaultDir,
          dry_run: false,
          profile: opts?.profile ?? "default",
          by_agent: [],
          alerts: [],
          totals: {
            discovered: 4,
            collected: 1,
            subagents: 0,
            skipped_unchanged: 3,
            skipped_empty: 0,
            errors: 0,
            raw_bytes: 1024,
            vault_bytes: 512,
          },
        };
      },
    });
  });

  after(async () => {
    await handle.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("GET /api/stats returns totals, agent/project/month breakdowns, profiles, and health snapshot", async () => {
    const res = await fetch(`${handle.url}/api/stats`);
    assert.equal(res.status, 200);
    const data = (await res.json()) as StatsResponse;

    assert.equal(data.vault_dir, vaultDir);
    assert.equal(data.totals.sessions, 5);
    assert.equal(data.totals.main_sessions, 3);
    assert.equal(data.totals.subagents, 2);
    assert.equal(data.totals.turns, 6);
    assert.equal(data.totals.tool_calls, 6);
    assert.equal(data.totals.tokens_in, 2000);
    assert.equal(data.totals.tokens_out, 650);
    assert.ok(data.totals.bytes > 0);

    assert.deepEqual(
      data.by_agent.map((a) => [a.agent, a.sessions, a.main_sessions, a.subagents]),
      [
        ["claude-code", 3, 1, 2],
        ["codex", 1, 1, 0],
        ["cursor", 1, 1, 0],
      ],
    );
    assert.equal(data.by_project.length, 3);
    assert.deepEqual(data.months, ["2026-12", "2026-11"]);
    assert.deepEqual(data.profiles, ["default", "slim", "dialogue"]);

    assert.equal(data.health.status, "warn");
    assert.equal(data.health.alerts_count, 1);
    assert.equal(data.health.warn_count, 1);
    assert.equal(data.health.error_count, 0);
    assert.equal(data.health.alerts[0]?.code, "UNKNOWN_SCHEMA_TYPE");
  });

  it("GET /api/sessions filters by agent, exact/substring project, month, includeSubagents, pagination, and search q", async () => {
    // Default excludes spawn subagents and sorts newest updated_at first
    const rDefault = await fetch(`${handle.url}/api/sessions`);
    assert.equal(rDefault.status, 200);
    const dDefault = (await rDefault.json()) as SessionListResponse;
    assert.equal(dDefault.total, 3);
    assert.equal(dDefault.offset, 0);
    assert.equal(dDefault.limit, 50);
    assert.deepEqual(
      dDefault.items.map((x) => x.id),
      ["ses_aaaa11110001", "ses_aaaa22220002", "ses_bbbb33330003"],
    );
    assert.equal(dDefault.items[0]?.subagent_count, 2);
    assert.equal(dDefault.items[1]?.subagent_count, 0);
    assert.equal(dDefault.items[0]?.snippets, undefined);

    // includeSubagents=true returns all 5 sessions
    const rAll = await fetch(`${handle.url}/api/sessions?includeSubagents=true`);
    const dAll = (await rAll.json()) as SessionListResponse;
    assert.equal(dAll.total, 5);

    // Filter by exact project_id (alpha must NOT match alpha-ui)
    const rProjExact = await fetch(
      `${handle.url}/api/sessions?project=${encodeURIComponent("github.com/acme/alpha")}`,
    );
    const dProjExact = (await rProjExact.json()) as SessionListResponse;
    assert.equal(dProjExact.total, 1);
    assert.equal(dProjExact.items[0]?.id, "ses_aaaa11110001");

    // Filter by substring project when no exact match exists
    const rProjSub = await fetch(`${handle.url}/api/sessions?project=beta`);
    const dProjSub = (await rProjSub.json()) as SessionListResponse;
    assert.equal(dProjSub.total, 1);
    assert.equal(dProjSub.items[0]?.id, "ses_bbbb33330003");

    // Filter by agent & month
    const rMonth = await fetch(`${handle.url}/api/sessions?month=2026-11`);
    const dMonth = (await rMonth.json()) as SessionListResponse;
    assert.equal(dMonth.total, 1);
    assert.equal(dMonth.items[0]?.id, "ses_bbbb33330003");

    const rAgent = await fetch(`${handle.url}/api/sessions?agent=codex,cursor`);
    const dAgent = (await rAgent.json()) as SessionListResponse;
    assert.equal(dAgent.total, 2);

    // Pagination + limit cap (max 200)
    const rPage = await fetch(`${handle.url}/api/sessions?limit=2&offset=1`);
    const dPage = (await rPage.json()) as SessionListResponse;
    assert.equal(dPage.total, 3);
    assert.equal(dPage.limit, 2);
    assert.equal(dPage.offset, 1);
    assert.deepEqual(
      dPage.items.map((x) => x.id),
      ["ses_aaaa22220002", "ses_bbbb33330003"],
    );

    const rCap = await fetch(`${handle.url}/api/sessions?limit=999`);
    const dCap = (await rCap.json()) as SessionListResponse;
    assert.equal(dCap.limit, 200);

    // Full-text search q returns snippets and respects filters
    const rSearch = await fetch(`${handle.url}/api/sessions?q=${encodeURIComponent("single-flight mutex")}`);
    const dSearch = (await rSearch.json()) as SessionListResponse;
    assert.equal(dSearch.total, 1);
    assert.equal(dSearch.items[0]?.id, "ses_aaaa11110001");
    assert.equal(dSearch.items[0]?.subagent_count, 2);
    assert.ok(Array.isArray(dSearch.items[0]?.snippets));
    assert.ok((dSearch.items[0]?.snippets?.length ?? 0) >= 1);

    // Search combined with non-matching month yields 0
    const rSearchMonth = await fetch(
      `${handle.url}/api/sessions?q=${encodeURIComponent("single-flight")}&month=2026-11`,
    );
    const dSearchMonth = (await rSearchMonth.json()) as SessionListResponse;
    assert.equal(dSearchMonth.total, 0);
  });

  it("GET /api/sessions/:id resolves session, profiles, parent, children, and error codes", async () => {
    // Full detail by prefix
    const r1 = await fetch(`${handle.url}/api/sessions/aaaa1111`);
    assert.equal(r1.status, 200);
    const d1 = (await r1.json()) as SessionDetailResponse;
    assert.equal(d1.meta.id, "ses_aaaa11110001");
    assert.equal(d1.profile, "default");
    assert.equal(d1.parent, null);
    assert.equal(d1.children.length, 2);
    assert.deepEqual(
      d1.children.map((c) => c.id),
      ["ses_sub11110001", "ses_sub22220002"],
    );
    assert.ok(d1.abs_path.endsWith(d1.rel_path));
    assert.ok(d1.events.some((e) => e.type === "thinking"));

    // Child session resolves parent
    const rChild = await fetch(`${handle.url}/api/sessions/ses_sub11110001`);
    assert.equal(rChild.status, 200);
    const dChild = (await rChild.json()) as SessionDetailResponse;
    assert.equal(dChild.parent?.id, "ses_aaaa11110001");
    assert.equal(dChild.children.length, 0);

    // Profile slim strips thinking and ok tool results, keeps error tool result
    const rSlim = await fetch(`${handle.url}/api/sessions/ses_aaaa11110001?profile=slim`);
    assert.equal(rSlim.status, 200);
    const dSlim = (await rSlim.json()) as SessionDetailResponse;
    assert.equal(dSlim.profile, "slim");
    assert.equal(dSlim.events.some((e) => e.type === "thinking"), false);
    const toolResults = dSlim.events.filter((e) => e.type === "tool_result");
    assert.equal(toolResults.length, 1);
    assert.equal(toolResults[0]?.type === "tool_result" && toolResults[0].ok, false);

    // Profile dialogue keeps only user, assistant, subagent_ref
    const rDlg = await fetch(`${handle.url}/api/sessions/ses_aaaa11110001?profile=dialogue`);
    assert.equal(rDlg.status, 200);
    const dDlg = (await rDlg.json()) as SessionDetailResponse;
    assert.equal(dDlg.profile, "dialogue");
    assert.ok(
      dDlg.events.every(
        (e) => e.type === "user" || e.type === "assistant" || e.type === "subagent_ref",
      ),
    );
    // Children are still resolved even under dialogue profile
    assert.equal(dDlg.children.length, 2);

    // Error statuses: 400 unknown profile, 404 not found, 409 ambiguous prefix
    const rBadProf = await fetch(`${handle.url}/api/sessions/ses_aaaa11110001?profile=nonexistent`);
    assert.equal(rBadProf.status, 400);

    const rMissing = await fetch(`${handle.url}/api/sessions/ses_doesnotexist`);
    assert.equal(rMissing.status, 404);

    const rAmbig = await fetch(`${handle.url}/api/sessions/aaaa`);
    assert.equal(rAmbig.status, 409);
  });

  it("GET /api/sessions/:id/export returns Markdown and JSONL with Content-Type and Content-Disposition", async () => {
    const rMd = await fetch(`${handle.url}/api/sessions/ses_aaaa11110001/export`);
    assert.equal(rMd.status, 200);
    assert.match(rMd.headers.get("content-type") ?? "", /^text\/markdown/);
    assert.equal(
      rMd.headers.get("content-disposition"),
      'inline; filename="ses_aaaa11110001.md"',
    );
    const mdText = await rMd.text();
    assert.ok(mdText.includes("# Fix OAuth refresh race condition"));

    const rJsonl = await fetch(
      `${handle.url}/api/sessions/ses_aaaa11110001/export?format=jsonl&profile=dialogue&download=1`,
    );
    assert.equal(rJsonl.status, 200);
    assert.match(rJsonl.headers.get("content-type") ?? "", /^application\/x-ndjson/);
    assert.equal(
      rJsonl.headers.get("content-disposition"),
      'attachment; filename="ses_aaaa11110001.dialogue.jsonl"',
    );
    const parsed = parseCanonicalJsonl(await rJsonl.text());
    assert.equal(parsed.meta.profile, "dialogue");
    assert.ok(
      parsed.events.every(
        (e) => e.type === "user" || e.type === "assistant" || e.type === "subagent_ref",
      ),
    );

    const rBadFmt = await fetch(`${handle.url}/api/sessions/ses_aaaa11110001/export?format=pdf`);
    assert.equal(rBadFmt.status, 400);
  });

  it("POST /api/collect runs incremental collect and enforces concurrency guard", async () => {
    collectCalls = [];
    collectGate = new Promise<void>((resolve) => {
      releaseCollectGate = resolve;
    });

    const p1 = fetch(`${handle.url}/api/collect`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agent: "codex" }),
    });

    // Yield briefly so p1 enters collectFn
    await new Promise((r) => setTimeout(r, 30));

    const p2 = fetch(`${handle.url}/api/collect`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agent: "codex" }),
    });

    const res2 = await p2;
    assert.equal(res2.status, 409);
    const body2 = (await res2.json()) as { error: string; in_progress?: boolean };
    assert.equal(body2.in_progress, true);

    releaseCollectGate?.();
    collectGate = null;

    const res1 = await p1;
    assert.equal(res1.status, 200);
    const report = (await res1.json()) as CollectReport;
    assert.equal(report.totals.collected, 1);
    assert.equal(collectCalls.length, 1);
    assert.equal(collectCalls[0]?.agent, "codex");

    // Wrong method returns 405
    const rGet = await fetch(`${handle.url}/api/collect`);
    assert.equal(rGet.status, 405);
  });

  it("enforces loopback CORS, serves static SPA files with fallback, and blocks path traversal", async () => {
    // CORS allowed for Vite dev server
    const rCors = await fetch(`${handle.url}/api/stats`, {
      headers: { Origin: "http://localhost:5173" },
    });
    assert.equal(rCors.headers.get("access-control-allow-origin"), "http://localhost:5173");

    // CORS rejected for non-loopback origin
    const rBadOrigin = await fetch(`${handle.url}/api/stats`, {
      headers: { Origin: "https://evil.example.com" },
    });
    assert.equal(rBadOrigin.headers.get("access-control-allow-origin"), null);

    // Preflight OPTIONS
    const rPre = await fetch(`${handle.url}/api/collect`, {
      method: "OPTIONS",
      headers: { Origin: "http://127.0.0.1:5173" },
    });
    assert.equal(rPre.status, 204);
    assert.equal(rPre.headers.get("access-control-allow-origin"), "http://127.0.0.1:5173");

    // Static root, asset, SPA fallback, missing asset 404, unknown API 404
    const rIndex = await fetch(`${handle.url}/`);
    assert.equal(rIndex.status, 200);
    assert.match(rIndex.headers.get("content-type") ?? "", /^text\/html/);
    assert.ok((await rIndex.text()).includes("xzctx-spa"));

    const rAsset = await fetch(`${handle.url}/assets/app-abc123.js`);
    assert.equal(rAsset.status, 200);
    assert.match(rAsset.headers.get("content-type") ?? "", /^application\/javascript/);
    assert.match(rAsset.headers.get("cache-control") ?? "", /immutable/);

    const rSpaRoute = await fetch(`${handle.url}/sessions/ses_aaaa11110001`);
    assert.equal(rSpaRoute.status, 200);
    assert.ok((await rSpaRoute.text()).includes("xzctx-spa"));

    const rMissingAsset = await fetch(`${handle.url}/assets/missing.js`);
    assert.equal(rMissingAsset.status, 404);

    const rUnknownApi = await fetch(`${handle.url}/api/does-not-exist`);
    assert.equal(rUnknownApi.status, 404);
    assert.match(rUnknownApi.headers.get("content-type") ?? "", /^application\/json/);

    // Path traversal protection (using raw HTTP so client doesn't normalize `..`)
    for (const badPath of [
      "/../secret.txt",
      "/%2e%2e/secret.txt",
      "/assets/../../secret.txt",
      "/escaped-link.txt",
    ]) {
      const rBad = await rawHttpRequest(handle.port, badPath);
      assert.equal(rBad.status, 403, `Expected 403 for ${badPath}, got ${rBad.status}`);
      assert.equal(rBad.body.includes("TOP_SECRET_DATA"), false);
    }
  });

  it("returns 503 when client bundle is missing and supports port fallback", async () => {
    const emptyClientDir = path.join(tmpRoot, "missing-client");
    const h2 = await startWebServer({
      vaultDir,
      host: "127.0.0.1",
      port: handle.port,
      portFallback: true,
      clientDir: emptyClientDir,
    });
    try {
      assert.notEqual(h2.port, handle.port);
      const r503 = await fetch(`${h2.url}/`);
      assert.equal(r503.status, 503);
      const html = await r503.text();
      assert.ok(html.includes("not built"));
      assert.ok(html.includes("/api/stats"));

      // API still works even when client bundle isn't built yet
      const rApi = await fetch(`${h2.url}/api/stats`);
      assert.equal(rApi.status, 200);
    } finally {
      await h2.close();
    }
  });

  it("runs non-blocking background incremental sync on startup when syncOnStart is true", async () => {
    let releaseBg!: () => void;
    const bgGate = new Promise<void>((resolve) => {
      releaseBg = resolve;
    });
    let callbackReport: CollectReport | null = null;
    let doneResolve!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      doneResolve = resolve;
    });

    const hBg = await startWebServer({
      vaultDir,
      host: "127.0.0.1",
      port: 0,
      clientDir,
      syncOnStart: true,
      collectFn: async (): Promise<CollectReport> => {
        await bgGate;
        return {
          vault_dir: vaultDir,
          dry_run: false,
          profile: "default",
          by_agent: [],
          alerts: [],
          totals: {
            discovered: 5,
            collected: 2,
            subagents: 0,
            skipped_unchanged: 3,
            skipped_empty: 0,
            errors: 0,
            raw_bytes: 2048,
            vault_bytes: 1024,
          },
        };
      },
      onBackgroundSyncDone: (rep) => {
        callbackReport = rep;
        doneResolve();
      },
    });

    try {
      // Server bound immediately while background sync is still running
      const s1 = (await (await fetch(`${hBg.url}/api/stats`)).json()) as StatsResponse;
      assert.equal(s1.sync.in_progress, true);

      // Concurrent manual POST /api/collect cleanly returns 409 while startup sync runs
      const rConflict = await fetch(`${hBg.url}/api/collect`, { method: "POST" });
      assert.equal(rConflict.status, 409);

      releaseBg();
      await donePromise;

      assert.ok(callbackReport !== null);
      const s2 = (await (await fetch(`${hBg.url}/api/stats`)).json()) as StatsResponse;
      assert.equal(s2.sync.in_progress, false);
      assert.equal(s2.sync.last_collected, 2);
      assert.equal(s2.sync.last_error, null);
      assert.ok(s2.sync.last_run_at);
    } finally {
      await hBg.close();
    }
  });

  it("supports starring, starred=true filter, sort=turns, and DELETE /api/sessions/:id with tombstones", async () => {
    // Test sort=turns on the main fixture server (ses_bbbb33330003 has 2 turns vs 1 turn for the others)
    const rTurns = await fetch(`${handle.url}/api/sessions?sort=turns`);
    assert.equal(rTurns.status, 200);
    const dTurns = (await rTurns.json()) as SessionListResponse;
    assert.deepEqual(
      dTurns.items.map((x) => x.id),
      ["ses_bbbb33330003", "ses_aaaa11110001", "ses_aaaa22220002"],
    );
    assert.equal(dTurns.items[0]?.starred, false);

    // Invalid sort parameter returns 400
    const rBadSort = await fetch(`${handle.url}/api/sessions?sort=bogus`);
    assert.equal(rBadSort.status, 400);

    // CORS preflight allows PUT and DELETE
    const rPre = await fetch(`${handle.url}/api/sessions/ses_bbbb33330003/star`, {
      method: "OPTIONS",
      headers: { Origin: "http://localhost:5173" },
    });
    assert.equal(rPre.status, 204);
    assert.match(rPre.headers.get("access-control-allow-methods") ?? "", /PUT/);
    assert.match(rPre.headers.get("access-control-allow-methods") ?? "", /DELETE/);

    // Star ses_bbbb33330003 (cursor, 2 turns) and ses_aaaa22220002 (codex, 1 turn)
    const rStar1 = await fetch(`${handle.url}/api/sessions/bbbb3333/star`, {
      method: "PUT",
    });
    assert.equal(rStar1.status, 200);
    const star1 = (await rStar1.json()) as StarToggleResponse;
    assert.equal(star1.id, "ses_bbbb33330003");
    assert.equal(star1.starred, true);
    assert.ok(star1.starred_at);

    const rStar2 = await fetch(`${handle.url}/api/sessions/ses_aaaa22220002/star`, {
      method: "PUT",
    });
    assert.equal(rStar2.status, 200);

    // 404 / 409 / 405 on star endpoint
    assert.equal(
      (await fetch(`${handle.url}/api/sessions/nonexistent/star`, { method: "PUT" })).status,
      404,
    );
    assert.equal(
      (await fetch(`${handle.url}/api/sessions/aaaa/star`, { method: "PUT" })).status,
      409,
    );
    assert.equal(
      (await fetch(`${handle.url}/api/sessions/ses_bbbb33330003/star`, { method: "GET" })).status,
      405,
    );

    // Stats reflects starred counts
    const st = (await (await fetch(`${handle.url}/api/stats`)).json()) as StatsResponse;
    assert.equal(st.totals.starred_sessions, 2);
    assert.equal(st.totals.starred_main_sessions, 2);

    // Session detail surfaces starred flag
    const det = (await (
      await fetch(`${handle.url}/api/sessions/ses_bbbb33330003`)
    ).json()) as SessionDetailResponse;
    assert.equal(det.starred, true);
    assert.ok(det.starred_at);

    // starred=true composable with sort=turns, agent, and q
    const rStarredTurns = await fetch(
      `${handle.url}/api/sessions?starred=true&sort=turns`,
    );
    const dStarredTurns = (await rStarredTurns.json()) as SessionListResponse;
    assert.deepEqual(
      dStarredTurns.items.map((x) => x.id),
      ["ses_bbbb33330003", "ses_aaaa22220002"],
    );
    assert.ok(dStarredTurns.items.every((x) => x.starred));

    const rStarredAgent = await fetch(
      `${handle.url}/api/sessions?starred=true&agent=codex`,
    );
    const dStarredAgent = (await rStarredAgent.json()) as SessionListResponse;
    assert.deepEqual(
      dStarredAgent.items.map((x) => x.id),
      ["ses_aaaa22220002"],
    );

    const rStarredSearch = await fetch(
      `${handle.url}/api/sessions?starred=true&q=${encodeURIComponent("SQLite WAL")}`,
    );
    const dStarredSearch = (await rStarredSearch.json()) as SessionListResponse;
    assert.deepEqual(
      dStarredSearch.items.map((x) => x.id),
      ["ses_bbbb33330003"],
    );

    // Unstar ses_aaaa22220002
    const rUnstar = await fetch(`${handle.url}/api/sessions/ses_aaaa22220002/star`, {
      method: "DELETE",
    });
    assert.equal(rUnstar.status, 200);
    const unstarBody = (await rUnstar.json()) as StarToggleResponse;
    assert.equal(unstarBody.starred, false);

    // Delete ses_aaaa11110001 (which has 2 subagents) on an isolated copy vault so earlier tests stay pure
    const delVault = path.join(tmpRoot, "vault-delete-test");
    fs.cpSync(vaultDir, delVault, { recursive: true });
    let releaseDelGate!: () => void;
    let delGate: Promise<void> | null = null;
    const hDel = await startWebServer({
      vaultDir: delVault,
      host: "127.0.0.1",
      port: 0,
      clientDir,
      collectFn: async () => {
        if (delGate) await delGate;
        return {
          vault_dir: delVault,
          dry_run: false,
          profile: "default",
          by_agent: [],
          alerts: [],
          totals: {
            discovered: 0,
            collected: 0,
            subagents: 0,
            skipped_unchanged: 0,
            skipped_empty: 0,
            errors: 0,
            raw_bytes: 0,
            vault_bytes: 0,
          },
        };
      },
    });
    try {
      // Concurrency guard: DELETE returns 409 while collect is active
      delGate = new Promise<void>((resolve) => {
        releaseDelGate = resolve;
      });
      const collectReq = fetch(`${hDel.url}/api/collect`, { method: "POST" });
      await new Promise((r) => setTimeout(r, 25));
      const rDelBusy = await fetch(`${hDel.url}/api/sessions/ses_aaaa11110001`, {
        method: "DELETE",
      });
      assert.equal(rDelBusy.status, 409);
      releaseDelGate();
      await collectReq;
      delGate = null;

      // Ambiguous prefix -> 409, unknown -> 404
      assert.equal(
        (await fetch(`${hDel.url}/api/sessions/aaaa`, { method: "DELETE" })).status,
        409,
      );
      assert.equal(
        (await fetch(`${hDel.url}/api/sessions/ses_nope`, { method: "DELETE" })).status,
        404,
      );

      // Delete main session with 2 subagents -> removes all 3 and records tombstones
      const rDel = await fetch(`${hDel.url}/api/sessions/ses_aaaa11110001`, {
        method: "DELETE",
      });
      assert.equal(rDel.status, 200);
      const delData = (await rDel.json()) as DeleteSessionResponse;
      assert.equal(delData.id, "ses_aaaa11110001");
      assert.equal(delData.deleted_count, 3);
      assert.ok(delData.deleted_ids.includes("ses_aaaa11110001"));
      assert.ok(delData.deleted_ids.includes("ses_sub11110001"));
      assert.ok(delData.deleted_ids.includes("ses_sub22220002"));

      // Subsequent GET returns 404 and stats drop to 2 remaining main sessions
      assert.equal(
        (await fetch(`${hDel.url}/api/sessions/ses_aaaa11110001`)).status,
        404,
      );
      const stAfter = (await (await fetch(`${hDel.url}/api/stats`)).json()) as StatsResponse;
      assert.equal(stAfter.totals.sessions, 2);
      assert.equal(stAfter.totals.subagents, 0);
      assert.ok(fs.existsSync(path.join(delVault, "tombstones.jsonl")));
    } finally {
      await hDel.close();
    }
  });

  it("blocks cross-origin, cross-site, and DNS-rebinding Host headers on mutating endpoints (CSRF protection)", async () => {
    // Untrusted Origin blocked on POST /api/collect, PUT /star, DELETE /star, DELETE /sessions/:id
    for (const [urlPath, method] of [
      ["/api/collect", "POST"],
      ["/api/sessions/ses_bbbb33330003/star", "PUT"],
      ["/api/sessions/ses_bbbb33330003/star", "DELETE"],
      ["/api/sessions/ses_bbbb33330003", "DELETE"],
    ] as const) {
      const rOrigin = await fetch(`${handle.url}${urlPath}`, {
        method,
        headers: { Origin: "https://evil.example.com" },
      });
      assert.equal(rOrigin.status, 403, `Expected 403 for untrusted Origin on ${method} ${urlPath}`);

      const rFetchSite = await fetch(`${handle.url}${urlPath}`, {
        method,
        headers: { "Sec-Fetch-Site": "cross-site" },
      });
      assert.equal(rFetchSite.status, 403, `Expected 403 for cross-site Sec-Fetch-Site on ${method} ${urlPath}`);

      const rReferer = await fetch(`${handle.url}${urlPath}`, {
        method,
        headers: { Referer: "https://evil.example.com/attack.html" },
      });
      assert.equal(rReferer.status, 403, `Expected 403 for untrusted Referer on ${method} ${urlPath}`);

      const rRebind = await rawHttpRequest(handle.port, urlPath, method, {
        Host: "evil.example.com:3456",
      });
      assert.equal(rRebind.status, 403, `Expected 403 for DNS-rebinding Host header on ${method} ${urlPath}`);
    }

    // Loopback Origin is still allowed for local browser / Vite dev server
    const rAllowed = await fetch(`${handle.url}/api/sessions/ses_bbbb33330003/star`, {
      method: "PUT",
      headers: { Origin: "http://localhost:5173", "Sec-Fetch-Site": "same-site" },
    });
    assert.equal(rAllowed.status, 200);

    // CSRF also blocks cross-origin PATCH /annotation and POST /handoff
    for (const [urlPath, method] of [
      ["/api/sessions/ses_bbbb33330003/annotation", "PATCH"],
      ["/api/sessions/ses_bbbb33330003/handoff", "POST"],
    ] as const) {
      const rBad = await fetch(`${handle.url}${urlPath}`, {
        method,
        headers: {
          Origin: "https://evil.example.com",
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      assert.equal(rBad.status, 403);
    }
  });

  it("supports annotations (rename, notes, tags), tag filtering, stats.by_tag, handoff slicing, and export slicing", async () => {
    const annVault = path.join(tmpRoot, "vault-ann-handoff-test");
    fs.cpSync(vaultDir, annVault, { recursive: true });
    const h = await startWebServer({
      vaultDir: annVault,
      host: "127.0.0.1",
      port: 0,
      clientDir,
    });
    try {
      // PATCH /api/sessions/:id/annotation
      const rPatch = await fetch(`${h.url}/api/sessions/ses_aaaa11110001/annotation`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "Renamed OAuth Race Fix",
          note: "Keep mutex per tenant",
          tags: ["OAuth", "Critical Bug"],
        }),
      });
      assert.equal(rPatch.status, 200);
      const patched = (await rPatch.json()) as AnnotationUpdateResponse;
      assert.equal(patched.title, "Renamed OAuth Race Fix");
      assert.equal(patched.note, "Keep mutex per tenant");
      assert.deepEqual(patched.tags, ["critical-bug", "oauth"]);

      // GET /api/stats exposes by_tag
      const statsRes = (await (await fetch(`${h.url}/api/stats`)).json()) as StatsResponse;
      assert.ok(statsRes.by_tag.some((t) => t.tag === "oauth" && t.sessions === 1));

      // GET /api/sessions?tag=oauth filters accurately and overlays title & note
      const listRes = (await (
        await fetch(`${h.url}/api/sessions?tag=oauth`)
      ).json()) as SessionListResponse;
      assert.equal(listRes.total, 1);
      assert.equal(listRes.items[0]?.id, "ses_aaaa11110001");
      assert.equal(listRes.items[0]?.title, "Renamed OAuth Race Fix");
      assert.equal(listRes.items[0]?.note, "Keep mutex per tenant");

      // GET /api/sessions/:id returns overlaid meta + original_title + annotation
      const detRes = (await (
        await fetch(`${h.url}/api/sessions/ses_aaaa11110001`)
      ).json()) as SessionDetailResponse;
      assert.equal(detRes.meta.title, "Renamed OAuth Race Fix");
      assert.equal(detRes.original_title, "Fix OAuth refresh race condition");
      assert.equal(detRes.annotation?.note, "Keep mutex per tenant");

      // POST /api/sessions/:id/handoff slices by eids and respects max_chars
      const firstTwoEids = detRes.events.slice(0, 2).map((e) => e.eid);
      const rHf = await fetch(`${h.url}/api/sessions/ses_aaaa11110001/handoff`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          eids: firstTwoEids,
          format: "md",
          check_git: true,
        }),
      });
      assert.equal(rHf.status, 200);
      const hf = (await rHf.json()) as HandoffResponse;
      assert.equal(hf.selected_events, 2);
      assert.ok(hf.content.includes("Renamed OAuth Race Fix"));
      assert.ok(hf.content.includes("Keep mutex per tenant"));
      assert.ok(hf.git_drift !== undefined);

      // GET /api/sessions/:id/export?turns=1&handoff=1&format=jsonl
      const rExp = await fetch(
        `${h.url}/api/sessions/ses_aaaa11110001/export?turns=1&handoff=1&format=jsonl`,
      );
      assert.equal(rExp.status, 200);
      const parsed = parseCanonicalJsonl(await rExp.text());
      assert.equal(parsed.meta.title, "Renamed OAuth Race Fix");

      // Invalid turns -> 400
      const rBadTurns = await fetch(
        `${h.url}/api/sessions/ses_aaaa11110001/export?turns=99-1`,
      );
      assert.equal(rBadTurns.status, 400);

      // Infeasible JSONL handoff budget -> 400 with clear error message
      const rTinyJsonl = await fetch(
        `${h.url}/api/sessions/ses_aaaa11110001/handoff`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            format: "jsonl",
            max_chars: 120,
            check_git: false,
          }),
        },
      );
      assert.equal(rTinyJsonl.status, 400);
      const tinyErr = (await rTinyJsonl.json()) as { error: string };
      assert.match(tinyErr.error, /Budget too small for valid JSONL/);
    } finally {
      await h.close();
    }
  });
});
