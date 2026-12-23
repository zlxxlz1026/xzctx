import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  BUILTIN_PROFILES,
  buildSessionRelPath,
  computeRelativeChildPath,
  computeSessionId,
  exportToMarkdown,
  mergeCanonicalJsonl,
  mergeStarsJsonl,
  mergeTombstonesJsonl,
  normalizeGitRemoteUrl,
  parseCanonicalJsonl,
  parseStarsJsonl,
  parseTombstonesJsonl,
  projectSession,
  redactSecrets,
  sanitizeSession,
  serializeCanonicalJsonl,
  serializeStarsJsonl,
  serializeTombstonesJsonl,
  type RawExtractedSession,
  type StarRecord,
  type TombstoneRecord,
} from "./index.js";

describe("@xzctx/contract identity & paths", () => {
  it("normalizes SSH and HTTPS git remotes identically", () => {
    assert.equal(
      normalizeGitRemoteUrl("git@github.com:You/xzcode.git"),
      "github.com/you/xzcode",
    );
    assert.equal(
      normalizeGitRemoteUrl("https://github.com/You/xzcode.git/"),
      "github.com/you/xzcode",
    );
    assert.equal(
      normalizeGitRemoteUrl("ssh://git@gitlab.com:22/Team/Sub/App.git"),
      "gitlab.com/team/sub/app",
    );
  });

  it("places main sessions under sessions/<agent>/<YYYY-MM>/ with readable title slug + id8 and clusters subagents beside parent", () => {
    const mainId = computeSessionId("claude-code", "uuid-main-1");
    const subId = computeSessionId("claude-code", "agent-sub-1");
    const mainPath = buildSessionRelPath({
      id: mainId,
      agent: "claude-code",
      created_at: "2026-12-23T14:30:00Z",
      title: "重构 OAuth 鉴权/中间件: fix #42",
    });
    assert.match(
      mainPath,
      /^sessions\/claude-code\/2026-12\/20261223-1430__重构-OAuth-鉴权-中间件-fix-42__[a-f0-9]{8}\.jsonl$/,
    );

    const subPath = buildSessionRelPath(
      {
        id: subId,
        agent: "claude-code",
        created_at: "2026-12-23T14:35:00Z",
        lineage: {
          parent_id: mainId,
          root_id: mainId,
          relation: "spawn",
          role: "Codebase Researcher",
        },
      },
      mainPath,
    );
    assert.ok(subPath.includes(".subagents/sub__Codebase-Researcher__"));

    const rel = computeRelativeChildPath(mainPath, subPath);
    assert.ok(rel.startsWith("./20261223-1430__"));
  });
});

describe("@xzctx/contract sanitization & retention", () => {
  it("redacts secrets, strips home paths, omits read file bodies and write file content args", () => {
    const bigFile = "export const line = 1;\n".repeat(500);
    const raw: RawExtractedSession = {
      agent: "xzcode",
      native_id: "ses_abc123",
      model: "gpt-6.3-astra",
      cwd_abs: "/Users/alice/work/xzcode",
      created_at: "2026-12-23T10:00:00Z",
      events: [
        {
          type: "user",
          ts: "2026-12-23T10:00:01Z",
          text: "Check /Users/alice/work/xzcode/src/auth.ts with key sk-proj-1234567890abcdefghijklmnop",
        },
        {
          type: "thinking",
          ts: "2026-12-23T10:00:02Z",
          text: "Let me read auth.ts first.",
        },
        {
          type: "tool_call",
          ts: "2026-12-23T10:00:03Z",
          call_id: "c1",
          name: "read",
          args: { path: "/Users/alice/work/xzcode/src/auth.ts", limit: 200 },
        },
        {
          type: "tool_result",
          ts: "2026-12-23T10:00:04Z",
          call_id: "c1",
          ok: true,
          text: bigFile,
        },
        {
          type: "tool_call",
          ts: "2026-12-23T10:00:05Z",
          call_id: "c2",
          name: "write_file",
          args: {
            path: "/Users/alice/work/xzcode/src/auth.ts",
            content: bigFile,
          },
        },
        {
          type: "tool_result",
          ts: "2026-12-23T10:00:06Z",
          call_id: "c2",
          ok: false,
          text: "SyntaxError: unexpected token\n" + "trace\n".repeat(300),
        },
        {
          type: "assistant",
          ts: "2026-12-23T10:00:07Z",
          text: "Fixed the auth issue.",
        },
      ],
    };

    const session = sanitizeSession(raw, {
      device: "mbp",
      project_id: "github.com/alice/xzcode",
      repo_root: "/Users/alice/work/xzcode",
      homeDir: "/Users/alice",
    });

    assert.ok(session);
    assert.equal(session.meta.v, 1);
    assert.deepEqual(session.meta.files_touched, ["src/auth.ts"]);

    const userEv = session.events.find((e) => e.type === "user");
    assert.ok(userEv && userEv.type === "user");
    assert.ok(!userEv.text.includes("sk-proj-"));
    assert.ok(userEv.text.includes("[REDACTED_API_KEY]"));
    assert.ok(userEv.text.includes("~/work/xzcode"));

    // Read result must have raw file content omitted
    const readRes = session.events.find(
      (e) => e.type === "tool_result" && e.call_id === "c1",
    );
    assert.ok(readRes && readRes.type === "tool_result");
    assert.equal(readRes.text, undefined);
    assert.equal(readRes.truncated?.strategy, "omitted");
    assert.ok((readRes.truncated?.original_bytes ?? 0) > 10_000);

    // Write tool args must strip large file body
    const writeCall = session.events.find(
      (e) => e.type === "tool_call" && e.call_id === "c2",
    );
    assert.ok(writeCall && writeCall.type === "tool_call");
    assert.equal(writeCall.category, "write");
    assert.equal((writeCall.args?.content as { omitted?: boolean })?.omitted, true);

    // Error tool_result keeps head+tail up to error limit
    const errRes = session.events.find(
      (e) => e.type === "tool_result" && e.call_id === "c2",
    );
    assert.ok(errRes && errRes.type === "tool_result");
    assert.equal(errRes.ok, false);
    assert.ok(errRes.text?.includes("SyntaxError"));

    // Slim projection drops thinking & ok tool results
    const slim = projectSession(session, BUILTIN_PROFILES.slim!);
    assert.equal(slim.events.some((e) => e.type === "thinking"), false);
    assert.equal(
      slim.events.some((e) => e.type === "tool_result" && e.ok),
      false,
    );
    assert.equal(
      slim.events.some((e) => e.type === "tool_result" && !e.ok),
      true,
    );

    // Markdown export succeeds
    const md = exportToMarkdown(slim);
    assert.ok(md.includes("Fixed the auth issue."));
  });

  it("skips empty error shells when skip_empty_sessions is enabled", () => {
    const empty: RawExtractedSession = {
      agent: "cursor",
      native_id: "empty-1",
      events: [{ type: "checkpoint", kind: "note", text: "turn_ended error" }],
    };
    assert.equal(
      sanitizeSession(empty, { device: "mbp", project_id: "untracked/mbp/x" }),
      null,
    );
  });

  it("round-trips and semantically merges conflicting JSONL versions", () => {
    const base: RawExtractedSession = {
      agent: "codex",
      native_id: "codex-1",
      created_at: "2026-12-23T10:00:00Z",
      events: [
        { type: "user", ts: "2026-12-23T10:00:01Z", native_event_id: "m1", text: "Hi" },
        { type: "assistant", ts: "2026-12-23T10:00:02Z", native_event_id: "m2", text: "Hello" },
      ],
    };
    const s1 = sanitizeSession(
      {
        ...base,
        events: [
          ...base.events,
          { type: "user", ts: "2026-12-23T10:01:00Z", native_event_id: "m3", text: "From device A" },
        ],
      },
      { device: "mac-a", project_id: "github.com/you/app" },
    )!;
    const s2 = sanitizeSession(
      {
        ...base,
        events: [
          ...base.events,
          { type: "user", ts: "2026-12-23T10:02:00Z", native_event_id: "m4", text: "From device B" },
        ],
      },
      { device: "linux-b", project_id: "github.com/you/app" },
    )!;

    const text1 = serializeCanonicalJsonl(s1);
    const parsed1 = parseCanonicalJsonl(text1);
    assert.equal(parsed1.events.length, 3);

    const merged = mergeCanonicalJsonl(text1, serializeCanonicalJsonl(s2));
    assert.equal(merged.events.length, 4);
    assert.deepEqual(
      merged.events.map((e) => e.seq),
      [1, 2, 3, 4],
    );
    assert.equal(redactSecrets("Bearer abcdefghijklmnopqrstuvwxyz123456"), "Bearer [REDACTED_TOKEN]");
    assert.equal(redactSecrets("Authorization: Bearer 9999000011112222333"), "Authorization: Bearer [REDACTED_TOKEN]");
    assert.equal(redactSecrets(`token='9999000011112222333'`), `token='[REDACTED]'`);
    assert.equal(redactSecrets(`url='x'\\ntoken='9999000011112222333'`), `url='x'\\ntoken='[REDACTED]'`);
    assert.equal(redactSecrets(`token = "short_tok"`), `token = "short_tok"`);
    assert.equal(
      redactSecrets(`"ANTHROPIC\\_AUTH\\_TOKEN": "9999000011112222333"`),
      `"ANTHROPIC\\_AUTH\\_TOKEN": "[REDACTED]"`,
    );
    assert.equal(
      redactSecrets(`"OPENAI_API_KEY": "custom_provider_secret_987654"`),
      `"OPENAI_API_KEY": "[REDACTED]"`,
    );
    assert.equal(
      redactSecrets(`\\"auth_token\\": \\"secret_value_123456\\"`),
      `\\"auth_token\\": \\"[REDACTED]\\"`,
    );
    // Preserve env refs, URLs, and stay idempotent on [REDACTED]
    assert.equal(
      redactSecrets(`auth_token: process.env.AUTH_TOKEN`),
      `auth_token: process.env.AUTH_TOKEN`,
    );
    assert.equal(
      redactSecrets(`"auth_token": "[REDACTED]"`),
      `"auth_token": "[REDACTED]"`,
    );
  });

  it("preserves small write diffs (<=1.5KB), high-value plan/subagent results (<=8KB), 24KB checkpoints, and classifies write_stdin as exec", () => {
    const planText = "## Architecture Plan\n" + "- step detail line\n".repeat(250); // ~4.7KB
    const compactSummary = "Compaction summary:\n" + "decision point\n".repeat(900); // ~13.5KB
    const raw: RawExtractedSession = {
      agent: "claude-code",
      native_id: "fidelity-1",
      created_at: "2026-12-23T12:00:00Z",
      events: [
        { type: "user", text: "Refine auth and write a plan" },
        {
          type: "tool_call",
          call_id: "e1",
          name: "edit_file",
          args: {
            path: "/Users/alice/app/src/auth.ts",
            old_string: "const ttl = 60;",
            new_string: "const ttl = 300; // 5m",
          },
        },
        {
          type: "tool_call",
          call_id: "stdin1",
          name: "write_stdin",
          args: { chars: "y\n" },
        },
        {
          type: "tool_call",
          call_id: "plan1",
          name: "ExitPlanMode",
        },
        {
          type: "tool_result",
          call_id: "plan1",
          ok: true,
          text: planText,
        },
        {
          type: "checkpoint",
          kind: "compaction",
          text: compactSummary,
        },
        { type: "assistant", text: "Done." },
      ],
    };

    const session = sanitizeSession(raw, {
      device: "mbp",
      project_id: "github.com/alice/app",
      repo_root: "/Users/alice/app",
      homeDir: "/Users/alice",
    });
    assert.ok(session);

    // Small surgical edit kept inline!
    const editCall = session.events.find(
      (e) => e.type === "tool_call" && e.call_id === "e1",
    );
    assert.ok(editCall && editCall.type === "tool_call");
    assert.equal(editCall.args?.old_string, "const ttl = 60;");
    assert.equal(editCall.args?.new_string, "const ttl = 300; // 5m");

    // write_stdin classified as exec, not write
    const stdinCall = session.events.find(
      (e) => e.type === "tool_call" && e.call_id === "stdin1",
    );
    assert.ok(stdinCall && stdinCall.type === "tool_call");
    assert.equal(stdinCall.category, "exec");

    // ExitPlanMode ~4.7KB result preserved without 2KB truncation
    const planRes = session.events.find(
      (e) => e.type === "tool_result" && e.call_id === "plan1",
    );
    assert.ok(planRes && planRes.type === "tool_result");
    assert.equal(planRes.truncated, undefined);
    assert.equal(planRes.text, planText);

    // 13.5KB compaction checkpoint preserved without 8KB truncation
    const cp = session.events.find((e) => e.type === "checkpoint");
    assert.ok(cp && cp.type === "checkpoint");
    assert.equal(cp.text, compactSummary);
  });

  it("round-trips and merges tombstones.jsonl and stars.jsonl (2-way union and 3-way conflict resolution)", () => {
    const tA: TombstoneRecord = {
      id: "ses_111111111111",
      agent: "claude-code",
      native_id: "n1",
      deleted_at: "2026-12-23T10:00:00.000Z",
      device: "mac-a",
      title: "Session 1",
    };
    const tB: TombstoneRecord = {
      id: "ses_222222222222",
      agent: "codex",
      native_id: "n2",
      deleted_at: "2026-12-23T10:05:00.000Z",
      device: "linux-b",
    };
    const tC: TombstoneRecord = {
      id: "ses_333333333333",
      agent: "cursor",
      native_id: "n3",
      deleted_at: "2026-12-23T10:10:00.000Z",
      device: "mac-a",
      parent_id: "ses_111111111111",
    };

    // Malformed lines ignored, deduplicated & deterministically sorted by id
    const rawTomb = `${JSON.stringify(tB)}\nnot-json\n${JSON.stringify(tA)}\n${JSON.stringify({ ...tA, deleted_at: "2026-12-23T11:00:00.000Z" })}\n`;
    const parsedTomb = parseTombstonesJsonl(rawTomb);
    assert.equal(parsedTomb.length, 2);
    assert.equal(parsedTomb[0]!.id, tA.id);
    assert.equal(parsedTomb[0]!.deleted_at, "2026-12-23T11:00:00.000Z");
    assert.equal(parsedTomb[1]!.id, tB.id);

    // 2-way union (add/add)
    const merged2 = mergeTombstonesJsonl(
      serializeTombstonesJsonl([tA]),
      serializeTombstonesJsonl([tB]),
    );
    assert.deepEqual(
      merged2.map((r) => r.id),
      [tA.id, tB.id],
    );

    // 3-way merge: base has [tA], local restored tA ([]), remote added tC ([tA, tC]) -> keeps [tC]
    const merged3 = mergeTombstonesJsonl(
      serializeTombstonesJsonl([]),
      serializeTombstonesJsonl([tA, tC]),
      serializeTombstonesJsonl([tA]),
    );
    assert.deepEqual(
      merged3.map((r) => r.id),
      [tC.id],
    );

    // 3-way merge: base has [tA], local restored tA ([]), remote re-deleted tA later -> keeps newer re-delete
    const tANewer: TombstoneRecord = { ...tA, deleted_at: "2026-12-23T12:00:00.000Z" };
    const merged3Redelete = mergeTombstonesJsonl(
      serializeTombstonesJsonl([]),
      serializeTombstonesJsonl([tANewer]),
      serializeTombstonesJsonl([tA]),
    );
    assert.deepEqual(
      merged3Redelete.map((r) => [r.id, r.deleted_at]),
      [[tA.id, tANewer.deleted_at]],
    );

    // Stars round-trip & 2-way / 3-way merge
    const s1: StarRecord = { id: "ses_aaaa00000001", starred_at: "2026-12-23T10:00:00.000Z" };
    const s2: StarRecord = { id: "ses_bbbb00000002", starred_at: "2026-12-23T10:05:00.000Z" };
    const s3: StarRecord = { id: "ses_cccc00000003", starred_at: "2026-12-23T10:10:00.000Z" };

    const parsedStars = parseStarsJsonl(`${JSON.stringify(s2)}\nbad-line\n${JSON.stringify(s1)}\n`);
    assert.deepEqual(
      parsedStars.map((r) => r.id),
      [s1.id, s2.id],
    );

    // 2-way union
    const starsUnion = mergeStarsJsonl(
      serializeStarsJsonl([s1]),
      serializeStarsJsonl([s2]),
    );
    assert.deepEqual(
      starsUnion.map((r) => r.id),
      [s1.id, s2.id],
    );

    // 3-way merge: base=[s1], local unstarred s1 and starred s3 ([s3]), remote kept s1 and starred s2 ([s1, s2]) -> [s2, s3]
    const stars3 = mergeStarsJsonl(
      serializeStarsJsonl([s3]),
      serializeStarsJsonl([s1, s2]),
      serializeStarsJsonl([s1]),
    );
    assert.deepEqual(
      stars3.map((r) => r.id),
      [s2.id, s3.id],
    );

    // 3-way merge: base=[s1], local unstarred s1 ([]), remote re-starred s1 later -> keeps newer re-star
    const s1Newer: StarRecord = { ...s1, starred_at: "2026-12-23T12:00:00.000Z" };
    const stars3Restar = mergeStarsJsonl(
      serializeStarsJsonl([]),
      serializeStarsJsonl([s1Newer]),
      serializeStarsJsonl([s1]),
    );
    assert.deepEqual(
      stars3Restar.map((r) => [r.id, r.starred_at]),
      [[s1.id, s1Newer.starred_at]],
    );
  });
});
