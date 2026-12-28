import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  BUILTIN_PROFILES,
  buildSessionRelPath,
  cleanSessionTitle,
  computeRelativeChildPath,
  computeSessionId,
  estimateTokens,
  exportToHandoffMarkdown,
  exportToMarkdown,
  formatTurnRanges,
  mergeAnnotationsJsonl,
  mergeCanonicalJsonl,
  mergeStarsJsonl,
  mergeTombstonesJsonl,
  normalizeGitRemoteUrl,
  normalizeTag,
  normalizeTags,
  parseAnnotationsJsonl,
  parseCanonicalJsonl,
  parseStarsJsonl,
  parseTombstonesJsonl,
  parseTurnSelector,
  projectSession,
  redactSecrets,
  sanitizeSession,
  scanSecrets,
  serializeAnnotationsJsonl,
  serializeCanonicalJsonl,
  serializeStarsJsonl,
  serializeTombstonesJsonl,
  sliceCanonicalSession,
  stripLocalHomePath,
  trimSessionToBudget,
  type RawExtractedSession,
  type SessionAnnotationRecord,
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

  it("redacts expanded secrets (JWT, DSN, Basic Auth, Cookie, npm/hf/glpat/Stripe, Fernet), custom rules, Windows paths, checkpoint.data, and attachments", () => {
    const fakeJwt =
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
    const fakeFernet = "gAAAAABqbGtA" + "A1B2C3D4E5F6G7H8I9J0".repeat(3);

    assert.equal(redactSecrets(`token=${fakeJwt}`), "token=[REDACTED_JWT]");
    assert.equal(
      redactSecrets("postgres://admin:super_secret_pw@db.internal:5432/app"),
      "postgres://admin:[REDACTED]@db.internal:5432/app",
    );
    assert.equal(
      redactSecrets("Authorization: Basic dXNlcjpzZWNyZXRwYXNzMTIz"),
      "Authorization: Basic [REDACTED_BASIC_AUTH]",
    );
    // Must not falsely redact ordinary English prose after "Basic"
    assert.equal(
      redactSecrets("Basic authentication flow for users"),
      "Basic authentication flow for users",
    );
    assert.equal(
      redactSecrets("Cookie: session_id=abc1234567890xyz; theme=dark"),
      "Cookie: [REDACTED_COOKIE]",
    );
    const fakeNpm = ["npm", "1234567890abcdefghijklmno"].join("_");
    const fakeHf = ["hf", "1234567890abcdefghijklmno"].join("_");
    const fakeGlpat = ["glpat", "1234567890abcdefghij"].join("-");
    const fakeWhsec = ["whsec", "1234567890abcdefghijklmn"].join("_");
    const fakeStripe = ["sk", "live", "1234567890abcdefghijklmn"].join("_");
    const fakeGhp = ["ghp", "1234567890abcdefghijklmno"].join("_");

    assert.equal(
      redactSecrets(`${fakeNpm} ${fakeHf} ${fakeGlpat}`),
      "[REDACTED_NPM_TOKEN] [REDACTED_HF_TOKEN] [REDACTED_GITLAB_TOKEN]",
    );
    assert.equal(
      redactSecrets(`${fakeWhsec} ${fakeStripe}`),
      "[REDACTED_STRIPE_KEY] [REDACTED_STRIPE_KEY]",
    );
    assert.equal(redactSecrets(fakeFernet), "[encrypted_payload_omitted]");

    // Custom patterns and literals
    const custom = {
      literals: ["corp-secret-host.internal"],
      patterns: ["INTERNAL_TOK_[A-Z0-9]{8}"],
    };
    assert.equal(
      redactSecrets("call https://corp-secret-host.internal with INTERNAL_TOK_ABCD1234", custom),
      "call https://[REDACTED_CUSTOM] with [REDACTED_CUSTOM]",
    );
    assert.ok(scanSecrets("INTERNAL_TOK_ABCD1234", custom).length === 1);

    // Windows home path variants (raw backslash, JSON-escaped double backslash, forward slash)
    assert.equal(
      stripLocalHomePath(
        String.raw`C:\Users\Alice\proj and C:\\Users\\Alice\\proj and C:/Users/Alice/proj`,
        "C:\\Users\\Alice",
      ),
      "~\\proj and ~\\\\proj and ~/proj",
    );

    // Malformed git remote URL still strips embedded credentials
    assert.equal(
      normalizeGitRemoteUrl("https://alice:mysecretpass@bad host:99999/org/repo.git"),
      "bad-host-99999/org/repo",
    );

    // checkpoint.data & user.attachments are redacted and home-stripped
    const session = sanitizeSession(
      {
        agent: "codex",
        native_id: "leak-check-1",
        events: [
          {
            type: "user",
            text: "Check attachment",
            attachments: [
              {
                kind: "file",
                name: `leak_${fakeJwt}.txt`,
                path: "/Users/alice/private/secret.env",
              },
            ],
          },
          {
            type: "checkpoint",
            kind: "note",
            text: "checkpoint text",
            data: {
              dsn: "postgres://u:pw123456@localhost/db",
              nested: { token: fakeGhp, home: "/Users/alice/work" },
            },
          },
          { type: "assistant", text: "Checked." },
        ],
      },
      {
        device: "mbp",
        project_id: "github.com/alice/app",
        homeDir: "/Users/alice",
        customRedaction: custom,
      },
    );
    assert.ok(session);
    const jsonText = serializeCanonicalJsonl(session);
    assert.equal(jsonText.includes(fakeJwt), false);
    assert.equal(jsonText.includes("pw123456"), false);
    assert.equal(jsonText.includes("ghp_1234567890"), false);
    assert.equal(jsonText.includes("/Users/alice"), false);
  });

  it("produces insertion-invariant eids (both native_event_id and no-ID) without cross-type collisions, and cleans noisy titles", () => {
    // Clean noisy titles
    assert.equal(
      cleanSessionTitle("<ide_opened_file>foo.ts</ide_opened_file>\n## Fix OAuth refresh\n> details"),
      "Fix OAuth refresh",
    );
    assert.equal(
      cleanSessionTitle("```ts\nconst x = 1;\n```\nActual prompt line"),
      "const x = 1;",
    );

    // Single native_event_id emitting thinking + assistant + tool_call must get distinct eids
    const sA = sanitizeSession(
      {
        agent: "antigravity",
        native_id: "eid-stab-1",
        events: [
          { type: "user", native_event_id: "step_1", ts: "2026-12-23T10:00:01Z", text: "Hello" },
          { type: "thinking", native_event_id: "step_2", ts: "2026-12-23T10:00:02Z", text: "Thinking..." },
          { type: "assistant", native_event_id: "step_2", ts: "2026-12-23T10:00:02Z", text: "Answer" },
          { type: "user", ts: "2026-12-23T10:01:00Z", text: "No-ID follow up" },
        ],
      },
      { device: "mbp", project_id: "github.com/a/b" },
    )!;
    const eidsA = sA.events.map((e) => e.eid);
    assert.equal(new Set(eidsA).size, 4, "All eids must be unique even when sharing native_event_id");

    // Prepending an extra event at index 0 must NOT shift eids of the existing events!
    const sB = sanitizeSession(
      {
        agent: "antigravity",
        native_id: "eid-stab-1",
        events: [
          { type: "user", native_event_id: "step_0", ts: "2026-12-23T09:59:00Z", text: "Earlier inserted turn" },
          { type: "user", native_event_id: "step_1", ts: "2026-12-23T10:00:01Z", text: "Hello" },
          { type: "thinking", native_event_id: "step_2", ts: "2026-12-23T10:00:02Z", text: "Thinking..." },
          { type: "assistant", native_event_id: "step_2", ts: "2026-12-23T10:00:02Z", text: "Answer" },
          { type: "user", ts: "2026-12-23T10:01:00Z", text: "No-ID follow up" },
        ],
      },
      { device: "mbp", project_id: "github.com/a/b" },
    )!;

    assert.deepEqual(
      sB.events.slice(1).map((e) => e.eid),
      eidsA,
    );

    // Merging sA and sB produces 5 events (zero duplicates!)
    const merged = mergeCanonicalJsonl(
      serializeCanonicalJsonl(sA),
      serializeCanonicalJsonl(sB),
    );
    assert.equal(merged.events.length, 5);
  });

  it("normalizes tags and performs field-level 3-way conflict-free merges for annotations.jsonl", () => {
    assert.equal(normalizeTag("  #Auth Flow  "), "auth-flow");
    assert.deepEqual(normalizeTags(["#Bug", "bug", "API v2", "  "]), ["api-v2", "bug"]);

    const base: SessionAnnotationRecord = {
      id: "ses_111111111111",
      title: "Original Custom Title",
      note: "Initial note",
      tags: ["auth", "wip"],
      updated_at: "2026-12-23T10:00:00.000Z",
      title_updated_at: "2026-12-23T10:00:00.000Z",
      note_updated_at: "2026-12-23T10:00:00.000Z",
      tags_updated_at: "2026-12-23T10:00:00.000Z",
    };

    // Device A renames title & removes `wip` & adds `v2`
    const local: SessionAnnotationRecord = {
      ...base,
      title: "OAuth Mutex Fix",
      tags: ["auth", "v2"],
      updated_at: "2026-12-23T10:05:00.000Z",
      title_updated_at: "2026-12-23T10:05:00.000Z",
      tags_updated_at: "2026-12-23T10:05:00.000Z",
    };

    // Device B edits note & adds `reviewed` (still has old title and `wip`)
    const remote: SessionAnnotationRecord = {
      ...base,
      note: "Verified in production",
      tags: ["auth", "wip", "reviewed"],
      updated_at: "2026-12-23T10:06:00.000Z",
      note_updated_at: "2026-12-23T10:06:00.000Z",
      tags_updated_at: "2026-12-23T10:06:00.000Z",
    };

    const parsed = parseAnnotationsJsonl(
      `${serializeAnnotationsJsonl([local])}bad-json\n`,
    );
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0]!.title, "OAuth Mutex Fix");

    const merged = mergeAnnotationsJsonl(
      serializeAnnotationsJsonl([local]),
      serializeAnnotationsJsonl([remote]),
      serializeAnnotationsJsonl([base]),
    );
    assert.equal(merged.length, 1);
    assert.equal(merged[0]!.title, "OAuth Mutex Fix");
    assert.equal(merged[0]!.note, "Verified in production");
    assert.deepEqual(merged[0]!.tags, ["auth", "reviewed", "v2"]);

    // Concurrent edit on same scalar field resolves by per-field LWW timestamp
    const localTitleLater: SessionAnnotationRecord = {
      ...base,
      title: "Later Title",
      updated_at: "2026-12-23T10:10:00.000Z",
      title_updated_at: "2026-12-23T10:10:00.000Z",
    };
    const remoteTitleEarlier: SessionAnnotationRecord = {
      ...base,
      title: "Earlier Title",
      updated_at: "2026-12-23T10:02:00.000Z",
      title_updated_at: "2026-12-23T10:02:00.000Z",
    };
    const mergedLww = mergeAnnotationsJsonl(
      serializeAnnotationsJsonl([localTitleLater]),
      serializeAnnotationsJsonl([remoteTitleEarlier]),
      serializeAnnotationsJsonl([base]),
    );
    assert.equal(mergedLww[0]!.title, "Later Title");

    // Local cleared entire annotation while remote did not change -> dropped cleanly
    const mergedClear = mergeAnnotationsJsonl(
      "",
      serializeAnnotationsJsonl([base]),
      serializeAnnotationsJsonl([base]),
    );
    assert.equal(mergedClear.length, 0);

    // Clear title at T1 then edit note at T3 vs remote editing title at T2:
    // Because title_updated_at preserves T1, remote's newer T2 title MUST survive!
    const localClearedTitleThenEditedNote: SessionAnnotationRecord = {
      id: base.id,
      note: "Updated note at T3",
      tags: base.tags,
      updated_at: "2026-12-23T10:03:00.000Z",
      title_updated_at: "2026-12-23T10:01:00.000Z",
      note_updated_at: "2026-12-23T10:03:00.000Z",
      tags_updated_at: "2026-12-23T10:00:00.000Z",
    };
    const remoteEditedTitleAtT2: SessionAnnotationRecord = {
      ...base,
      title: "Newer Remote Title T2",
      updated_at: "2026-12-23T10:02:00.000Z",
      title_updated_at: "2026-12-23T10:02:00.000Z",
    };
    const mergedClearVsEdit = mergeAnnotationsJsonl(
      serializeAnnotationsJsonl([localClearedTitleThenEditedNote]),
      serializeAnnotationsJsonl([remoteEditedTitleAtT2]),
      serializeAnnotationsJsonl([base]),
    );
    assert.equal(mergedClearVsEdit[0]!.title, "Newer Remote Title T2");
    assert.equal(mergedClearVsEdit[0]!.note, "Updated note at T3");
  });

  it("parses turn selectors, slices sessions, trims to budget, and renders handoff Markdown", () => {
    assert.equal(formatTurnRanges([1, 2, 3, 5, 7, 8, 9]), "1-3, 5, 7-9");
    assert.equal(formatTurnRanges(Array.from({ length: 72 }, (_, i) => i + 1)), "1-72");
    assert.equal(formatTurnRanges([]), "");
    assert.deepEqual(Array.from(parseTurnSelector("2-4,6", 7)).sort((a, b) => a - b), [2, 3, 4, 6]);
    assert.deepEqual(Array.from(parseTurnSelector("last:2", 5)).sort((a, b) => a - b), [4, 5]);
    assert.deepEqual(Array.from(parseTurnSelector("3-", 5)).sort((a, b) => a - b), [3, 4, 5]);
    assert.deepEqual(Array.from(parseTurnSelector("-2", 5)).sort((a, b) => a - b), [1, 2]);
    assert.throws(() => parseTurnSelector("5-2", 5));
    assert.throws(() => parseTurnSelector("bad", 5));

    const session = sanitizeSession(
      {
        agent: "codex",
        native_id: "handoff-1",
        model: "gpt-5",
        cwd_abs: "/Users/alice/app",
        created_at: "2026-12-23T10:00:00Z",
        events: [
          { type: "user", ts: "2026-12-23T10:00:01Z", text: "Turn 1: inspect auth.ts" },
          { type: "thinking", ts: "2026-12-23T10:00:02Z", text: "Long reasoning " + "thought ".repeat(120) },
          { type: "tool_call", ts: "2026-12-23T10:00:03Z", call_id: "c1", name: "read_file", args: { path: "/Users/alice/app/src/auth.ts" } },
          { type: "tool_result", ts: "2026-12-23T10:00:04Z", call_id: "c1", ok: true, text: "file body" },
          { type: "assistant", ts: "2026-12-23T10:00:05Z", text: "Turn 1 answer." },
          { type: "user", ts: "2026-12-23T10:01:01Z", text: "Turn 2: update login.ts" },
          { type: "tool_call", ts: "2026-12-23T10:01:02Z", call_id: "c2", name: "edit_file", args: { path: "/Users/alice/app/src/login.ts", old_string: "a", new_string: "b" } },
          { type: "tool_result", ts: "2026-12-23T10:01:03Z", call_id: "c2", ok: true, text: "ok ".repeat(300) },
          { type: "assistant", ts: "2026-12-23T10:01:04Z", text: "Turn 2 updated login.ts successfully." },
          { type: "user", ts: "2026-12-23T10:02:01Z", text: "Turn 3: run tests" },
          { type: "assistant", ts: "2026-12-23T10:02:05Z", text: "All tests pass." },
        ],
      },
      {
        device: "mbp",
        project_id: "github.com/alice/app",
        repo_root: "/Users/alice/app",
        homeDir: "/Users/alice",
      },
    )!;

    // Slice to turns 2-3
    const sliced = sliceCanonicalSession(session, { turns: "2-3" });
    assert.equal(sliced.total_turns, 3);
    assert.deepEqual(sliced.selected_turns, [2, 3]);
    assert.equal(sliced.session.meta.stats.turns, 2);
    assert.deepEqual(sliced.session.meta.files_touched, ["src/login.ts"]);
    // Sliced session must round-trip as valid Canonical JSONL v1
    const roundTripped = parseCanonicalJsonl(serializeCanonicalJsonl(sliced.session));
    assert.equal(roundTripped.events.length, sliced.session.events.length);

    // Budget trimming drops thinking & verbose tool outputs to stay within maxChars
    const trimmed = trimSessionToBudget(session, { maxChars: 900 });
    assert.equal(trimmed.trimmed, true);
    assert.ok(trimmed.final_chars <= 900, `Expected <= 900 chars, got ${trimmed.final_chars}`);
    assert.equal(
      trimmed.session.events.some((e) => e.type === "thinking"),
      false,
    );

    // Handoff Markdown includes note, tags, compact turn range, original turn headings, and git drift section
    const turnMap = new Map<string, number>();
    let tNum = 0;
    for (const ev of session.events) {
      if (ev.type === "user" && ev.branch !== "alt") {
        tNum += 1;
        turnMap.set(ev.eid, tNum);
      }
    }
    const md = exportToHandoffMarkdown(sliced.session, {
      title: "Custom Handoff Title",
      note: "Continue from Turn 3",
      tags: ["auth", "handoff"],
      totalTurns: sliced.total_turns,
      selectedTurns: sliced.selected_turns,
      turnNumberByEid: turnMap,
      gitDrift: {
        checked: true,
        current_branch: "main",
        current_commit: "deadbeef",
        stale_count: 1,
        unchanged_count: 0,
        files: [{ path: "src/login.ts", status: "modified_uncommitted" }],
      },
    });
    assert.ok(md.includes("# Handoff Context: Custom Handoff Title"));
    assert.ok(md.includes("Turns 2-3 (2/3 turns"));
    assert.ok(md.includes("### Turn 2 · User"));
    assert.ok(md.includes("### Turn 3 · User"));
    assert.ok(!md.includes("### Turn 1 · User"));
    assert.ok(md.includes("Continue from Turn 3"));
    assert.ok(md.includes("`#auth`"));
    assert.ok(md.includes("uncommitted local edits"));
    assert.ok(md.includes("Turn 2 updated login.ts successfully."));
  });

  it("redacts opaque secrets in structured tool args and checkpoint.data using key+value context before truncation", () => {
    const opaqueApiKey = ["plain", "opaque", "apikey", "9876543210"].join("_");
    const longOpaqueApiKey = ["opaque", "long", "secret", "x".repeat(1600)].join("_");
    const opaqueAwsSecret = ["AbCdEf0123456789", "XyZwVu9876543210", "PqRs"].join("");
    const opaqueBasic = ["dXNlcjpwYXNz", "d29yZDEyMzQ1Ng=="].join("");
    const opaqueCookie = ["session_id=", "abcdef1234567890abcdef"].join("");
    const opaqueKvSecret = ["nested", "client", "secret", "value99"].join("_");
    const opaquePassword = ["my", "db", "pass", "99887766"].join("_");
    const opaqueToken = ["opaque", "runtime", "token", "44556677"].join("_");

    const session = sanitizeSession(
      {
        agent: "claude-code",
        native_id: "structured-secrets-1",
        cwd_abs: "/Users/alice/app",
        events: [
          { type: "user", text: "Deploy service with env vars" },
          {
            type: "tool_call",
            call_id: "tc_env",
            name: "run_command",
            args: {
              command: "npm run deploy",
              password: opaquePassword,
              max_tokens: 4096,
              next_page_token: "cursor_page_token_abcdef1234",
              env: {
                API_KEY: opaqueApiKey,
                LONG_API_KEY: longOpaqueApiKey,
                AWS_SECRET_ACCESS_KEY: opaqueAwsSecret,
                SECRET_KEY_BASE: opaqueKvSecret,
                TOKEN: opaqueToken,
                REF_VAR: "$API_KEY",
                NODE_REF: "process.env.API_KEY",
                DOCS_URL: "https://docs.example.com/api-keys",
              },
              headers: {
                Authorization: `Basic ${opaqueBasic}`,
                "X-API-Key": opaqueApiKey,
                Cookie: opaqueCookie,
              },
              pairs: [{ name: "CLIENT_SECRET", value: opaqueKvSecret }],
            },
          },
          {
            type: "checkpoint",
            kind: "note",
            text: "Saved config",
            data: {
              auth: {
                apiKey: opaqueApiKey,
                token: opaqueToken,
              },
            },
          },
          { type: "assistant", text: "Deployment triggered." },
        ],
      },
      {
        device: "mbp",
        project_id: "github.com/alice/app",
        homeDir: "/Users/alice",
      },
    )!;

    const serialized = serializeCanonicalJsonl(session);
    // Zero raw secrets may survive in serialized JSONL
    for (const secret of [
      opaqueApiKey,
      "x".repeat(60),
      opaqueAwsSecret,
      opaqueBasic,
      "abcdef1234567890abcdef",
      opaqueKvSecret,
      opaquePassword,
      opaqueToken,
    ]) {
      assert.equal(
        serialized.includes(secret),
        false,
        `Secret leaked into serialized JSONL: ${secret.slice(0, 12)}...`,
      );
    }

    // Serialized JSONL must also pass line-based scanSecrets cleanly (parity with auditVault)
    for (const line of serialized.trim().split("\n")) {
      const hits = scanSecrets(line).filter((h) => h.severity === "high");
      assert.deepEqual(hits, [], `Unexpected high-severity audit hit on sanitized line: ${JSON.stringify(hits)}`);
    }

    // Harmless references and non-secret metadata must NOT be falsely redacted
    const tc = session.events.find((e) => e.type === "tool_call")!;
    assert.equal(tc.type, "tool_call");
    assert.equal(tc.args?.max_tokens, 4096);
    assert.equal(tc.args?.next_page_token, "cursor_page_token_abcdef1234");
    const envObj = tc.args?.env as Record<string, unknown>;
    assert.equal(envObj.API_KEY, "[REDACTED]");
    assert.equal(envObj.LONG_API_KEY, "[REDACTED]");
    assert.equal(envObj.AWS_SECRET_ACCESS_KEY, "[REDACTED_AWS_SECRET]");
    assert.equal(envObj.REF_VAR, "$API_KEY");
    assert.equal(envObj.NODE_REF, "process.env.API_KEY");
    assert.equal(envObj.DOCS_URL, "https://docs.example.com/api-keys");
  });

  it("enforces maxTokens accurately on long CJK text using UTF-8 byte token estimation", () => {
    const cjkBody = "这是一段用于测试中文长会话交接预算裁剪的示例内容。".repeat(250); // ~6000 CJK chars (~18KB UTF-8, ~4500+ tokens)
    const session = sanitizeSession(
      {
        agent: "codex",
        native_id: "cjk-budget-1",
        created_at: "2026-12-23T10:00:00Z",
        events: [
          { type: "user", ts: "2026-12-23T10:00:01Z", text: "请总结这个模块的设计。" },
          { type: "assistant", ts: "2026-12-23T10:00:05Z", text: cjkBody },
        ],
      },
      { device: "mbp", project_id: "github.com/alice/app" },
    )!;

    const fullMd = exportToMarkdown(session);
    assert.ok(estimateTokens(fullMd) > 4000);

    const trimmed = trimSessionToBudget(session, { maxTokens: 2000 });
    assert.equal(trimmed.trimmed, true);
    const finalMd = exportToMarkdown(trimmed.session);
    assert.ok(
      estimateTokens(finalMd) <= 2000,
      `Expected <= 2000 tokens for CJK markdown, got ${estimateTokens(finalMd)}`,
    );

    // Dual constraints (both maxChars and maxTokens) must both be respected
    const dual = trimSessionToBudget(session, { maxChars: 900, maxTokens: 400 });
    assert.equal(dual.trimmed, true);
    const dualMd = exportToMarkdown(dual.session);
    assert.ok(dualMd.length <= 900, `Expected <= 900 chars, got ${dualMd.length}`);
    assert.ok(estimateTokens(dualMd) <= 400, `Expected <= 400 tokens, got ${estimateTokens(dualMd)}`);
  });

  it("redacts secrets before 140-char target clipping, numeric secret keys, sensitive array containers, and env KEY=VALUE arrays", () => {
    const dynamicSk = ["sk", "proj", "ABCDEFGH1234567890IJKLMNOP"].join("-");
    const prefix = `echo ${"a".repeat(88)} && curl -H "Authorization: Bearer `;
    const numericKey = 987654321012345;
    const shortHdrTok = ["ab12", "cd34"].join("");
    const shortEnvSecret = ["short", "1234"].join("_");
    const opaqueEnvSecret = ["opaque", "99"].join("_");
    const suffixedKey = ["key2", "opaque", "value", "12345"].join("_");
    const pemVal = ["pem", "opaque", "material", "98765"].join("_");

    const session = sanitizeSession(
      {
        agent: "claude-code",
        native_id: "structured-secrets-edge-2",
        events: [
          { type: "user", text: "Run deployment tooling" },
          {
            type: "tool_call",
            call_id: "tc_clip",
            name: "Bash",
            args: {
              command: `${prefix}${dynamicSk}"`,
            },
          },
          {
            type: "tool_call",
            call_id: "tc_edge_containers",
            name: "mcp__http",
            args: {
              max_tokens: 4096,
              env: {
                API_KEY: numericKey,
                OPENAI_API_KEY_2: suffixedKey,
                PRIVATE_KEY_PEM: pemVal,
              },
              headers: [{ name: "token", value: shortHdrTok }],
              env_list: undefined,
            },
          },
          {
            type: "tool_call",
            call_id: "tc_env_array",
            name: "Bash",
            args: {
              command: "run-worker",
              env: [
                `API_KEY=${shortEnvSecret}`,
                `SECRET=${opaqueEnvSecret}`,
                "NODE_ENV=production",
              ],
            },
          },
          { type: "assistant", text: "Done." },
        ],
      },
      { device: "mbp", project_id: "github.com/alice/app" },
    )!;

    const serialized = serializeCanonicalJsonl(session);
    // 1. Target must NOT leak partial prefix of secret crossing char 140
    const clipTc = session.events.find(
      (e) => e.type === "tool_call" && e.call_id === "tc_clip",
    );
    assert.ok(clipTc && clipTc.type === "tool_call" && clipTc.target);
    assert.equal(clipTc.target.includes("sk-pr"), false, `Leaked partial key in target: ${clipTc.target}`);
    assert.ok(clipTc.target.includes("[REDACTED"));

    // 2. Numeric secret, suffixed keys, header array token, and env KEY=VALUE array secrets must be scrubbed
    for (const secret of [
      dynamicSk,
      String(numericKey),
      shortHdrTok,
      shortEnvSecret,
      opaqueEnvSecret,
      suffixedKey,
      pemVal,
    ]) {
      assert.equal(
        serialized.includes(secret),
        false,
        `Secret leaked into serialized JSONL: ${secret}`,
      );
    }

    // 3. Zero high-severity scanSecrets hits on serialized JSONL
    for (const line of serialized.trim().split("\n")) {
      const hits = scanSecrets(line).filter((h) => h.severity === "high");
      assert.deepEqual(hits, [], `Unexpected audit hit: ${JSON.stringify(hits)}`);
    }

    // 4. Harmless values remain untouched
    const envArrTc = session.events.find(
      (e) => e.type === "tool_call" && e.call_id === "tc_env_array",
    );
    assert.ok(envArrTc && envArrTc.type === "tool_call");
    assert.deepEqual(envArrTc.args?.env, [
      "API_KEY=[REDACTED]",
      "SECRET=[REDACTED]",
      "NODE_ENV=production",
    ]);
    const edgeTc = session.events.find(
      (e) => e.type === "tool_call" && e.call_id === "tc_edge_containers",
    );
    assert.ok(edgeTc && edgeTc.type === "tool_call");
    assert.equal(edgeTc.args?.max_tokens, 4096);
  });
});
