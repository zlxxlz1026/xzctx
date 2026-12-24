import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import {
  AntigravityAdapter,
  ClaudeCodeAdapter,
  CodexAdapter,
  CursorAdapter,
  GeminiCliAdapter,
  OpenCodeAdapter,
  PiAdapter,
  createDefaultAdapters,
  isAbsoluteAnyPlatform,
  parseCursorEmbeddedTimestamp,
} from "./index.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("@xzctx/adapters real-world edge-case fixtures", () => {
  it("CursorAdapter extracts full toolFormerData (call+result) from state.vscdb and parses embedded timestamps", async () => {
    assert.equal(
      parseCursorEmbeddedTimestamp(
        "<timestamp>Sunday, Jul 26, 2026, 1:06 PM (UTC+3)</timestamp>\nhello",
      ),
      "2026-07-26T10:06:00.000Z",
    );

    const tmp = makeTempDir("xzctx-cursor-");
    const userDir = path.join(tmp, "Cursor", "User");
    const gsDir = path.join(userDir, "globalStorage");
    const wsDir = path.join(userDir, "workspaceStorage", "ws123456");
    fs.mkdirSync(gsDir, { recursive: true });
    fs.mkdirSync(wsDir, { recursive: true });
    fs.writeFileSync(
      path.join(wsDir, "workspace.json"),
      JSON.stringify({ folder: "file:///tmp/my-cursor-app" }),
    );

    const dbPath = path.join(gsDir, "state.vscdb");
    const sqlite = (await import("node:sqlite")) as {
      DatabaseSync: new (location: string) => {
        exec(sql: string): void;
        prepare(sql: string): { run(...params: unknown[]): void };
        close(): void;
      };
    };
    const db = new sqlite.DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE composerHeaders (
        composerId TEXT PRIMARY KEY, workspaceId TEXT, createdAt INTEGER,
        lastUpdatedAt INTEGER, isArchived INTEGER, isSubagent INTEGER,
        recency INTEGER, checkpointAt INTEGER, value TEXT, subagentTypeName TEXT
      );
      CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT);
    `);
    const insH = db.prepare(
      `INSERT INTO composerHeaders VALUES (?, ?, ?, ?, 0, 0, 1, 0, ?, NULL)`,
    );
    insH.run(
      "empty-state-draft",
      "empty-window",
      1000,
      1000,
      JSON.stringify({ isDraft: true }),
    );
    insH.run(
      "cid-1",
      "ws123456",
      1786990000000,
      1786990050000,
      JSON.stringify({ name: "Fix auth retry" }),
    );

    const insKV = db.prepare(`INSERT INTO cursorDiskKV VALUES (?, ?)`);
    insKV.run(
      "composerData:cid-1",
      JSON.stringify({
        composerId: "cid-1",
        modelConfig: { modelName: "claude-sonnet-4" },
        fullConversationHeadersOnly: [
          { bubbleId: "b1", type: 1 },
          { bubbleId: "b2", type: 2 },
          { bubbleId: "b3", type: 2 },
        ],
      }),
    );
    insKV.run(
      "bubbleId:cid-1:b1",
      JSON.stringify({
        bubbleId: "b1",
        type: 1,
        createdAt: "2026-08-17T18:55:00.000Z",
        text: "<user_query>Run tests</user_query>",
      }),
    );
    insKV.run(
      "bubbleId:cid-1:b2",
      JSON.stringify({
        bubbleId: "b2",
        type: 2,
        createdAt: "2026-08-17T18:55:10.000Z",
        thinking: { text: "", signature: "opaque-sig-only" },
        modelInfo: { modelName: "claude-sonnet-4" },
        tokenCount: { inputTokens: 100, outputTokens: 50 },
        toolFormerData: {
          name: "run_terminal_command_v2",
          toolCallId: "toolu_01\nnewline",
          params: JSON.stringify({ command: "npm test" }),
          status: "error",
          result: "FAIL src/auth.test.ts",
        },
      }),
    );
    insKV.run(
      "bubbleId:cid-1:b3",
      JSON.stringify({
        bubbleId: "b3",
        type: 2,
        createdAt: "2026-08-17T18:55:20.000Z",
        text: "Tests failed in auth.test.ts.",
      }),
    );
    db.close();

    const prevEnv = process.env.CURSOR_DESKTOP_USER_DIR;
    process.env.CURSOR_DESKTOP_USER_DIR = userDir;
    try {
      const adapter = new CursorAdapter();
      adapter.open();
      try {
        const refs = [];
        for await (const r of adapter.discover({ homeDir: tmp })) {
          refs.push(r);
        }
        assert.equal(refs.length, 1);
        assert.equal(refs[0]!.native_id, "cid-1");
        // mtime_ms must be the exact composer timestamp (NOT distorted by SQLite rowid)
        assert.equal(refs[0]!.mtime_ms, 1786990050000);
        assert.ok(refs[0]!.fingerprint && refs[0]!.fingerprint.includes("1786990050000:"));

        const raw = await adapter.extract(refs[0]!);
        assert.ok(raw);
        assert.equal(raw.title, "Fix auth retry");
        assert.equal(raw.cwd_abs, "/tmp/my-cursor-app");
        assert.equal(raw.model, "claude-sonnet-4");
        assert.equal(raw.tokens_in, 100);
        assert.equal(raw.tokens_out, 50);

        // Signature-only thinking must be dropped
        assert.equal(raw.events.some((e) => e.type === "thinking"), false);
        const tc = raw.events.find((e) => e.type === "tool_call");
        assert.ok(tc && tc.type === "tool_call");
        assert.equal(tc.call_id, "toolu_01_newline");

        const tr = raw.events.find((e) => e.type === "tool_result");
        assert.ok(tr && tr.type === "tool_result");
        assert.equal(tr.ok, false);
        assert.ok(tr.text?.includes("FAIL src/auth.test.ts"));
      } finally {
        adapter.close();
      }

      // Cross-platform absolute path helper recognizes both POSIX and Windows drive paths
      assert.equal(isAbsoluteAnyPlatform("/Users/alice/app"), true);
      assert.equal(isAbsoluteAnyPlatform("C:\\Users\\Alice\\app"), true);
      assert.equal(isAbsoluteAnyPlatform("D:/work/repo"), true);
      assert.equal(isAbsoluteAnyPlatform("relative/path.ts"), false);
    } finally {
      if (prevEnv === undefined) delete process.env.CURSOR_DESKTOP_USER_DIR;
      else process.env.CURSOR_DESKTOP_USER_DIR = prevEnv;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("CodexAdapter handles zst dedup, spawn/fork lineage, scaffolding strip, shell unwrap, and exec_command_end dedup", async () => {
    const tmp = makeTempDir("xzctx-codex-");
    const sessDir = path.join(tmp, "sessions", "2026", "12", "23");
    const archDir = path.join(tmp, "archived_sessions");
    fs.mkdirSync(sessDir, { recursive: true });
    fs.mkdirSync(archDir, { recursive: true });

    const uid = "01a29cf4-e761-7a90-917d-b171211b12d4";
    const lines = [
      JSON.stringify({
        timestamp: "2026-12-23T10:00:00Z",
        type: "session_meta",
        payload: {
          id: uid,
          cwd: "/tmp/proj",
          git: { branch: "feat/x", commit_hash: "abcdef1234567890" },
          source: {
            subagent: {
              thread_spawn: {
                parent_thread_id: "01a29cf4-0000-7000-8000-000000000001",
                agent_role: "reviewer",
              },
            },
          },
          forked_from_id: "should-lose-to-spawn",
        },
      }),
      JSON.stringify({
        timestamp: "2026-12-23T10:00:01Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "developer",
          content: [{ type: "input_text", text: "huge system instructions" }],
        },
      }),
      JSON.stringify({
        timestamp: "2026-12-23T10:00:02Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [
            {
              type: "input_text",
              text: "# AGENTS.md instructions\n\n<INSTRUCTIONS>\nGlobal rules\n</INSTRUCTIONS>\n<environment_context>\nOS: macOS\n</environment_context>",
            },
          ],
        },
      }),
      JSON.stringify({
        timestamp: "2026-12-23T10:00:02Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [
            {
              type: "input_text",
              text: "<recommended_plugins>plugins...</recommended_plugins>\n<skill><name>foo</name></skill>\n<turn_aborted>interrupted</turn_aborted>",
            },
          ],
        },
      }),
      JSON.stringify({
        timestamp: "2026-12-23T10:00:03Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [
            {
              type: "input_text",
              text: "<environment_context>cwd: /tmp/proj</environment_context>\nRun build",
            },
          ],
        },
      }),
      JSON.stringify({
        timestamp: "2026-12-23T10:00:03Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [
            {
              type: "input_text",
              text: `<subagent_notification>\n{"agent_id":"01a29cf4-2222-7000-8000-000000000003","status":{"completed":"All green"}}\n</subagent_notification>`,
            },
          ],
        },
      }),
      JSON.stringify({
        timestamp: "2026-12-23T10:00:03Z",
        type: "inter_agent_communication_metadata",
        payload: { trigger_turn: false },
      }),
      JSON.stringify({
        timestamp: "2026-12-23T10:00:03Z",
        type: "response_item",
        payload: {
          type: "agent_message",
          id: "amsg_enc",
          author: "/root/sub",
          recipient: "/root",
          content: [
            {
              type: "input_text",
              text: "Message Type: MESSAGE\nTask name: /root\nSender: /root/sub\nPayload:\n",
            },
            { type: "encrypted_content", encrypted_content: "gAAAAAB..." },
          ],
        },
      }),
      JSON.stringify({
        timestamp: "2026-12-23T10:00:03Z",
        type: "response_item",
        payload: {
          type: "agent_message",
          id: "amsg_plain",
          author: "/root/sub",
          recipient: "/root",
          content: [
            {
              type: "input_text",
              text: "Message Type: FINAL_ANSWER\nTask name: /root\nSender: /root/sub\nPayload:\nFound 0 regressions.",
            },
          ],
        },
      }),
      JSON.stringify({
        timestamp: "2026-12-23T10:00:03Z",
        type: "response_item",
        payload: {
          type: "image_generation_call",
          id: "ig_1",
          status: "completed",
          revised_prompt: "A minimal architecture diagram",
          result: "iVBORw0KGgo".repeat(500),
        },
      }),
      JSON.stringify({
        timestamp: "2026-12-23T10:00:04Z",
        type: "response_item",
        payload: {
          type: "function_call",
          call_id: "c1",
          name: "exec_command",
          arguments: JSON.stringify({ cmd: ["bash", "-lc", "npm run build"] }),
        },
      }),
      JSON.stringify({
        timestamp: "2026-12-23T10:00:05Z",
        type: "event_msg",
        payload: {
          type: "exec_command_end",
          call_id: "c1",
          exit_code: 1,
          aggregated_output: "TS2322 error",
        },
      }),
      JSON.stringify({
        timestamp: "2026-12-23T10:00:05Z",
        type: "response_item",
        payload: {
          type: "function_call_output",
          call_id: "c1",
          output: "mirror output that should be deduped",
        },
      }),
    ].join("\n") + "\n";

    // Write BOTH plain .jsonl and .jsonl.zst — plain must win without duplicate discovery
    fs.writeFileSync(path.join(sessDir, `rollout-2026-12-23T10-00-00-${uid}.jsonl`), lines);
    const zstdCompress = (zlib as unknown as { zstdCompressSync?: (b: Buffer) => Buffer }).zstdCompressSync;
    if (zstdCompress) {
      fs.writeFileSync(
        path.join(sessDir, `rollout-2026-12-23T10-00-00-${uid}.jsonl.zst`),
        zstdCompress(Buffer.from(lines)),
      );
    }

    // Write a forked session in archived_sessions/
    const forkId = "01a29cf4-1111-7000-8000-000000000002";
    fs.writeFileSync(
      path.join(archDir, `rollout-2026-12-22T10-00-00-${forkId}.jsonl`),
      [
        JSON.stringify({
          timestamp: "2026-12-22T10:00:00Z",
          type: "session_meta",
          payload: { id: forkId, forked_from_id: uid },
        }),
        JSON.stringify({
          timestamp: "2026-12-22T10:00:01Z",
          type: "response_item",
          payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Forked turn" }] },
        }),
      ].join("\n") + "\n",
    );

    const prevHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = tmp;
    try {
      const adapter = new CodexAdapter();
      const refs = [];
      for await (const r of adapter.discover()) refs.push(r);
      assert.equal(refs.length, 2);

      const spawnRef = refs.find((r) => r.native_id === uid)!;
      assert.ok(spawnRef.source_path.endsWith(".jsonl"));
      const rawSpawn = await adapter.extract(spawnRef);
      assert.ok(rawSpawn);
      assert.equal(rawSpawn.git_branch, "feat/x");
      assert.equal(rawSpawn.git_commit, "abcdef12");
      assert.equal(rawSpawn.lineage?.relation, "spawn");
      assert.equal(rawSpawn.lineage?.role, "reviewer");

      const users = rawSpawn.events.filter((e) => e.type === "user");
      assert.equal(users.length, 1);
      assert.equal(users[0]!.type === "user" && users[0]!.text, "Run build");

      const subRefs = rawSpawn.events.filter((e) => e.type === "subagent_ref");
      assert.equal(subRefs.length, 1);
      assert.equal(
        subRefs[0]!.type === "subagent_ref" && subRefs[0]!.child_native_id,
        "01a29cf4-2222-7000-8000-000000000003",
      );

      // Plaintext agent_message kept as checkpoint note; encrypted-only dropped
      const agentNotes = rawSpawn.events.filter(
        (e) => e.type === "checkpoint" && e.kind === "note",
      );
      assert.equal(agentNotes.length, 1);
      assert.ok(
        agentNotes[0]!.type === "checkpoint" &&
          agentNotes[0]!.text?.includes("Found 0 regressions."),
      );

      // image_generation_call recorded without embedding base64 payload
      const igCall = rawSpawn.events.find(
        (e) => e.type === "tool_call" && e.name === "image_generation",
      );
      assert.ok(igCall && igCall.type === "tool_call");
      const igRes = rawSpawn.events.find(
        (e) => e.type === "tool_result" && e.call_id === "ig_1",
      );
      assert.ok(igRes && igRes.type === "tool_result");
      assert.ok(igRes.text?.includes("base64 payload omitted"));
      assert.ok(!igRes.text?.includes("iVBORw0KGgo"));

      const execCall = rawSpawn.events.find(
        (e) => e.type === "tool_call" && e.name === "exec_command",
      );
      assert.ok(execCall && execCall.type === "tool_call");
      assert.equal(execCall.args?.command, "npm run build");

      const execRes = rawSpawn.events.filter(
        (e) => e.type === "tool_result" && e.call_id === "c1",
      );
      assert.equal(execRes.length, 1); // deduped!
      assert.equal(execRes[0]!.type === "tool_result" && execRes[0]!.ok, false);

      // Zero unknown schema types across all handled Codex types
      assert.deepEqual(rawSpawn.diagnostics?.unknown_record_types, {});

      const forkRef = refs.find((r) => r.native_id === forkId)!;
      const rawFork = await adapter.extract(forkRef);
      assert.equal(rawFork?.lineage?.relation, "fork");
      assert.equal(rawFork?.lineage?.parent_native_id, uid);
    } finally {
      if (prevHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevHome;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("AntigravityAdapter hydrates truncated error steps from transcript_full.jsonl and links subagent descriptors", async () => {
    const tmp = makeTempDir("xzctx-ag-");
    const root = path.join(tmp, ".gemini", "antigravity");
    const parentLogs = path.join(root, "brain", "parent-1", ".system_generated", "logs");
    const parentSubs = path.join(root, "brain", "parent-1", ".system_generated", "subagents");
    const childLogs = path.join(root, "brain", "child-1", ".system_generated", "logs");
    fs.mkdirSync(parentLogs, { recursive: true });
    fs.mkdirSync(parentSubs, { recursive: true });
    fs.mkdirSync(childLogs, { recursive: true });

    fs.writeFileSync(
      path.join(parentSubs, "child-1.json"),
      JSON.stringify({
        conversationId: "child-1",
        subagentDescriptor: { typeName: "research", role: "Codebase Auditor" },
        workspaceUris: ["file:///tmp/ag-repo"],
      }),
    );
    fs.writeFileSync(
      path.join(childLogs, "transcript.jsonl"),
      [
        JSON.stringify({
          step_index: 0,
          type: "USER_INPUT",
          created_at: "2026-12-23T10:00:00Z",
          content: "<USER_REQUEST>\nAudit auth\n</USER_REQUEST>\n<ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>",
        }),
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-23T10:00:05Z",
          model: { id: "gemini-4-neon" },
          tool_calls: [{ name: "run_command", args: { CommandLine: "npm test" } }],
        }),
        JSON.stringify({
          step_index: 2,
          type: "GENERIC",
          created_at: "2026-12-23T10:00:10Z",
          status: "ERROR",
          exit_code: 1,
          content: "short truncated preview",
          truncated_fields: ["content"],
        }),
      ].join("\n") + "\n",
    );
    fs.writeFileSync(
      path.join(childLogs, "transcript_full.jsonl"),
      JSON.stringify({
        step_index: 2,
        type: "GENERIC",
        status: "ERROR",
        exit_code: 1,
        content: "FULL HYDRATED TRACEBACK: AssertionError in token.ts:99",
      }) + "\n",
    );

    const adapter = new AntigravityAdapter();
    const refs = [];
    for await (const r of adapter.discover({ homeDir: tmp })) refs.push(r);
    assert.equal(refs.length, 1);
    assert.equal(refs[0]!.parent_native_id, "parent-1");
    assert.equal(refs[0]!.subagent_role, "Codebase Auditor");

    const raw = await adapter.extract(refs[0]!);
    assert.ok(raw);
    assert.equal(raw.cwd_abs, "/tmp/ag-repo");
    assert.equal(raw.model, "gemini-4-neon");
    assert.equal(raw.events[0]!.type === "user" && raw.events[0]!.text, "Audit auth");
    const tr = raw.events.find((e) => e.type === "tool_result");
    assert.ok(tr && tr.type === "tool_result");
    assert.equal(tr.ok, false);
    assert.ok(tr.text?.includes("FULL HYDRATED TRACEBACK"));

    // Also verify Antigravity Swarm worker transcripts (SYSTEM_MESSAGE brief + post_message reply)
    const workerLogs = path.join(root, "brain", "worker-1", ".system_generated", "logs");
    fs.mkdirSync(workerLogs, { recursive: true });
    fs.writeFileSync(
      path.join(parentSubs, "worker-1.json"),
      JSON.stringify({
        conversationId: "worker-1",
        subagentDescriptor: { typeName: "worker", role: "Swarm Worker (backend)" },
      }),
    );
    fs.writeFileSync(
      path.join(workerLogs, "transcript.jsonl"),
      [
        JSON.stringify({
          step_index: 0,
          type: "SYSTEM_MESSAGE",
          created_at: "2026-12-23T10:05:00Z",
          content: "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-23T10:05:00Z sender=parent-1 priority=HIGH content=truncated...\n</SYSTEM_MESSAGE>",
          truncated_fields: ["content"],
        }),
        JSON.stringify({
          step_index: 1,
          type: "SYSTEM_MESSAGE",
          created_at: "2026-12-23T10:05:05Z",
          content: "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-23T10:05:05Z sender=system priority=HIGH content=[swarm] new board message #5\n</SYSTEM_MESSAGE>",
        }),
        JSON.stringify({
          step_index: 2,
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-23T10:06:00Z",
          model: { id: "gemini-4-neon" },
          tool_calls: [{ name: "post_message", args: { text: "@coordinator [done] Server built and 7 tests pass." } }],
        }),
      ].join("\n") + "\n",
    );
    fs.writeFileSync(
      path.join(workerLogs, "transcript_full.jsonl"),
      JSON.stringify({
        step_index: 0,
        type: "SYSTEM_MESSAGE",
        created_at: "2026-12-23T10:05:00Z",
        content: "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-23T10:05:00Z sender=parent-1 priority=HIGH content=Build the REST API server for xzctx.\n</SYSTEM_MESSAGE>",
      }) + "\n",
    );

    const refs2 = [];
    for await (const r of adapter.discover({ homeDir: tmp })) refs2.push(r);
    const workerRef = refs2.find((r) => r.native_id === "worker-1");
    assert.ok(workerRef);
    assert.equal(workerRef.parent_native_id, "parent-1");
    assert.equal(workerRef.subagent_role, "Swarm Worker (backend)");

    const rawWorker = await adapter.extract(workerRef);
    assert.ok(rawWorker);
    const wUsers = rawWorker.events.filter((e) => e.type === "user");
    assert.equal(wUsers.length, 1); // mechanical board wakeup dropped!
    assert.equal(wUsers[0]!.type === "user" && wUsers[0]!.text, "Build the REST API server for xzctx.");
    const wAssistants = rawWorker.events.filter((e) => e.type === "assistant");
    assert.equal(wAssistants.length, 1);
    assert.ok(wAssistants[0]!.type === "assistant" && wAssistants[0]!.text.includes("[done] Server built"));

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("ClaudeCodeAdapter respects title precedence, isCompactSummary, and teamName lineage", async () => {
    const tmp = makeTempDir("xzctx-cc-");
    const projDir = path.join(tmp, "projects", "-tmp-proj");
    fs.mkdirSync(projDir, { recursive: true });

    const leadId = "12345678-aaaa-bbbb-cccc-000000000001";
    const mateId = "87654321-aaaa-bbbb-cccc-000000000002";
    fs.writeFileSync(
      path.join(projDir, `${leadId}.jsonl`),
      [
        JSON.stringify({ type: "summary", summary: "Low priority summary" }),
        JSON.stringify({ type: "custom-title", customTitle: "Custom User Title" }),
        JSON.stringify({
          type: "user",
          uuid: "u1",
          sessionId: leadId,
          cwd: "/tmp/proj",
          isCompactSummary: true,
          message: { role: "user", content: "Compacted context summary" },
        }),
        JSON.stringify({
          type: "user",
          uuid: "u2",
          sessionId: leadId,
          message: { role: "user", content: "<local-command-caveat>ignore me</local-command-caveat>" },
        }),
        JSON.stringify({
          type: "user",
          uuid: "u3",
          sessionId: leadId,
          message: { role: "user", content: "Real prompt" },
        }),
      ].join("\n") + "\n",
    );
    fs.writeFileSync(
      path.join(projDir, `${mateId}.jsonl`),
      JSON.stringify({
        type: "user",
        uuid: "m1",
        sessionId: mateId,
        teamName: "session-12345678",
        agentName: "security-reviewer",
        message: { role: "user", content: "Review PR" },
      }) + "\n",
    );

    const adapter = new ClaudeCodeAdapter();
    const refs = [];
    for await (const r of adapter.discover({ roots: [path.join(tmp, "projects")] })) {
      refs.push(r);
    }
    assert.equal(refs.length, 2);

    const leadRaw = await adapter.extract(refs.find((r) => r.native_id === leadId)!);
    assert.equal(leadRaw?.title, "Custom User Title");
    assert.equal(leadRaw?.events.filter((e) => e.type === "user").length, 1);
    assert.equal(
      leadRaw?.events.filter((e) => e.type === "checkpoint" && e.kind === "compaction").length,
      2,
    );

    const mateRaw = await adapter.extract(refs.find((r) => r.native_id === mateId)!);
    assert.equal(mateRaw?.lineage?.parent_native_id, leadId);
    assert.equal(mateRaw?.lineage?.role, "security-reviewer");

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("PiAdapter tags abandoned parentId branches with branch:'alt' while keeping active chain clean", async () => {
    const tmp = makeTempDir("xzctx-pi-");
    const sessFile = path.join(tmp, "2026-12-23T10-00-00Z_pi-tree-1.jsonl");
    fs.writeFileSync(
      sessFile,
      [
        JSON.stringify({ type: "session", id: "pi-tree-1", cwd: "/tmp/p", timestamp: "2026-12-23T10:00:00Z" }),
        JSON.stringify({ type: "message", id: "n1", parentId: null, message: { role: "system", content: "strip system" } }),
        JSON.stringify({ type: "message", id: "n2", parentId: "n1", message: { role: "user", content: "Root prompt" } }),
        JSON.stringify({ type: "message", id: "n3_old", parentId: "n2", message: { role: "assistant", content: "Dead-end attempt" } }),
        JSON.stringify({ type: "message", id: "n3_new", parentId: "n2", message: { role: "assistant", content: "Active winning reply" } }),
      ].join("\n") + "\n",
    );

    const adapter = new PiAdapter();
    const refs = [];
    for await (const r of adapter.discover({ roots: [tmp] })) refs.push(r);
    const raw = await adapter.extract(refs[0]!);
    assert.ok(raw);
    assert.equal(raw.events.length, 3); // system stripped
    const deadEnd = raw.events.find((e) => e.type === "assistant" && e.text.includes("Dead-end"));
    const active = raw.events.find((e) => e.type === "assistant" && e.text.includes("Active winning"));
    assert.equal(deadEnd?.branch, "alt");
    assert.equal(active?.branch, undefined);

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("OpenCodeAdapter extracts v1 SQLite (with subagents, compaction, reasoning, unknown-part drift), v2 SQLite, and legacy storage", async () => {
    assert.ok(
      createDefaultAdapters().some((a) => a.agent === "opencode"),
      "opencode must be registered in default adapters",
    );

    const tmp = makeTempDir("xzctx-opencode-");
    const dataDir = path.join(tmp, ".local", "share", "opencode");
    fs.mkdirSync(dataDir, { recursive: true });

    const dbPath = path.join(dataDir, "opencode.db");
    const sqlite = (await import("node:sqlite")) as {
      DatabaseSync: new (location: string) => {
        exec(sql: string): void;
        prepare(sql: string): { run(...params: unknown[]): void };
        close(): void;
      };
    };
    const db = new sqlite.DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT, name TEXT);
      CREATE TABLE session (
        id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT,
        title TEXT, directory TEXT, version TEXT, model TEXT, agent TEXT,
        time_created INTEGER, time_updated INTEGER
      );
      CREATE TABLE message (
        id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT
      );
      CREATE TABLE part (
        id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT
      );
      CREATE TABLE session_v2 (
        id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT,
        title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER
      );
      CREATE TABLE session_message (
        id TEXT PRIMARY KEY, session_id TEXT, seq INTEGER, type TEXT, time_created INTEGER, data TEXT
      );
    `);

    db.prepare(`INSERT INTO project VALUES (?, ?, ?)`).run(
      "proj_1",
      "/tmp/oc-project",
      "oc-project",
    );

    const insSes = db.prepare(
      `INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insSes.run(
      "ses_oc_main",
      "proj_1",
      null,
      "Fix SQLite reader",
      null, // verify fallback to project.worktree!
      "1.2.0",
      JSON.stringify({ modelID: "claude-sonnet-4" }),
      "build",
      1787000000000,
      1787000060000,
    );
    insSes.run(
      "ses_oc_sub",
      "proj_1",
      "ses_oc_main",
      "Explore schema",
      "/tmp/oc-project",
      "1.2.0",
      null,
      "explore",
      1787000020000,
      1787000030000,
    );

    const insMsg = db.prepare(`INSERT INTO message VALUES (?, ?, ?, ?)`);
    insMsg.run(
      "msg_1",
      "ses_oc_main",
      1787000001000,
      JSON.stringify({ role: "user", time: { created: 1787000001000 } }),
    );
    insMsg.run(
      "msg_2",
      "ses_oc_main",
      1787000005000,
      JSON.stringify({
        role: "assistant",
        modelID: "claude-sonnet-4",
        tokens: { input: 200, output: 80, reasoning: 20, cache: { read: 50, write: 10 } },
      }),
    );
    insMsg.run(
      "msg_sub_1",
      "ses_oc_sub",
      1787000021000,
      JSON.stringify({ role: "user" }),
    );
    insMsg.run(
      "msg_sub_2",
      "ses_oc_sub",
      1787000025000,
      JSON.stringify({ role: "assistant", modelID: "claude-haiku-4" }),
    );

    const insPart = db.prepare(`INSERT INTO part VALUES (?, ?, ?, ?, ?)`);
    insPart.run(
      "prt_1",
      "msg_1",
      "ses_oc_main",
      1787000001000,
      JSON.stringify({ type: "text", text: "Check DB indexes" }),
    );
    insPart.run(
      "prt_1_syn",
      "msg_1",
      "ses_oc_main",
      1787000001001,
      JSON.stringify({ type: "text", text: "injected noise", synthetic: true }),
    );
    insPart.run(
      "prt_1_file",
      "msg_1",
      "ses_oc_main",
      1787000001002,
      JSON.stringify({
        type: "file",
        mime: "image/png",
        filename: "diagram.png",
        url: "data:image/png;base64,AAAA",
      }),
    );
    insPart.run(
      "prt_2_r",
      "msg_2",
      "ses_oc_main",
      1787000005000,
      JSON.stringify({ type: "reasoning", text: "Need to inspect indexes." }),
    );
    insPart.run(
      "prt_2_t1",
      "msg_2",
      "ses_oc_main",
      1787000006000,
      JSON.stringify({
        type: "tool",
        tool: "bash",
        callID: "call_bash_1",
        state: {
          status: "error",
          input: { command: "sqlite3 test.db" },
          error: "database is locked",
        },
      }),
    );
    insPart.run(
      "prt_2_task",
      "msg_2",
      "ses_oc_main",
      1787000010000,
      JSON.stringify({
        type: "tool",
        tool: "task",
        callID: "call_task_1",
        state: {
          status: "completed",
          input: { subagent_type: "explore", description: "Check schema" },
          output: "Schema verified.",
          metadata: { sessionId: "ses_oc_sub" },
        },
      }),
    );
    insPart.run(
      "prt_2_cmp",
      "msg_2",
      "ses_oc_main",
      1787000012000,
      JSON.stringify({ type: "compaction", text: "Compacted earlier turns" }),
    );
    insPart.run(
      "prt_2_step",
      "msg_2",
      "ses_oc_main",
      1787000013000,
      JSON.stringify({ type: "step-finish" }),
    );
    insPart.run(
      "prt_2_unk",
      "msg_2",
      "ses_oc_main",
      1787000014000,
      JSON.stringify({ type: "future_widget_block", payload: 123 }),
    );
    insPart.run(
      "prt_2_txt",
      "msg_2",
      "ses_oc_main",
      1787000015000,
      JSON.stringify({ type: "text", text: "All indexes checked." }),
    );
    insPart.run(
      "prt_sub_1",
      "msg_sub_1",
      "ses_oc_sub",
      1787000021000,
      JSON.stringify({ type: "text", text: "Inspect schema tables" }),
    );
    insPart.run(
      "prt_sub_2",
      "msg_sub_2",
      "ses_oc_sub",
      1787000025000,
      JSON.stringify({ type: "text", text: "Found 4 tables." }),
    );

    // v2 session inside same DB
    db.prepare(`INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
      "ses_oc_v2",
      "proj_1",
      null,
      "OpenCode v2 preview",
      "/tmp/oc-v2",
      1787000100000,
      1787000120000,
    );
    const insM2 = db.prepare(
      `INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)`,
    );
    insM2.run(
      "m2_1",
      "ses_oc_v2",
      1,
      "user",
      1787000101000,
      JSON.stringify({ text: "Run build" }),
    );
    insM2.run(
      "m2_sw",
      "ses_oc_v2",
      2,
      "agent-switched",
      1787000102000,
      JSON.stringify({ from: "plan", to: "build" }),
    );
    insM2.run(
      "m2_2",
      "ses_oc_v2",
      3,
      "shell",
      1787000105000,
      JSON.stringify({ role: "shell", command: "npm run build", output: "ok", exitCode: 0 }),
    );
    insM2.run(
      "m2_3",
      "ses_oc_v2",
      4,
      "assistant",
      1787000110000,
      JSON.stringify({
        role: "assistant",
        modelID: "gpt-5",
        state: {
          content: [
            { type: "reasoning", text: "Build succeeded." },
            { type: "text", text: "Build is green." },
          ],
        },
      }),
    );
    insM2.run(
      "m2_idle",
      "ses_oc_v2",
      5,
      "idle",
      1787000115000,
      JSON.stringify({ idle_outcome: "succeeded" }),
    );
    db.close();

    // Channel-named SQLite DB alongside opencode.db (e.g. opencode-beta.db)
    const betaDb = new sqlite.DatabaseSync(path.join(dataDir, "opencode-beta.db"));
    betaDb.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    `);
    betaDb.prepare(`INSERT INTO session VALUES (?, ?, ?, ?, ?)`).run(
      "ses_oc_beta",
      "Beta Channel Session",
      "/tmp/oc-beta",
      1787000200000,
      1787000210000,
    );
    betaDb.prepare(`INSERT INTO message VALUES (?, ?, ?, ?)`).run(
      "mb_1",
      "ses_oc_beta",
      1787000201000,
      JSON.stringify({ role: "user" }),
    );
    betaDb.prepare(`INSERT INTO part VALUES (?, ?, ?, ?, ?)`).run(
      "pb_sub",
      "mb_1",
      "ses_oc_beta",
      1787000201000,
      JSON.stringify({ type: "subtask", sessionId: "ses_beta_child", description: "Check beta" }),
    );
    betaDb.prepare(`INSERT INTO part VALUES (?, ?, ?, ?, ?)`).run(
      "pb_txt",
      "mb_1",
      "ses_oc_beta",
      1787000201001,
      JSON.stringify({ type: "text", text: "Run beta check" }),
    );
    betaDb.close();

    // Legacy file storage session (different ID so it is discovered alongside SQLite)
    const legSesDir = path.join(dataDir, "storage", "session", "proj_legacy");
    const legMsgDir = path.join(dataDir, "storage", "message", "ses_oc_legacy");
    const legPartDir = path.join(dataDir, "storage", "part", "msg_leg_1");
    fs.mkdirSync(legSesDir, { recursive: true });
    fs.mkdirSync(legMsgDir, { recursive: true });
    fs.mkdirSync(legPartDir, { recursive: true });
    fs.writeFileSync(
      path.join(legSesDir, "ses_oc_legacy.json"),
      JSON.stringify({
        id: "ses_oc_legacy",
        title: "Legacy OpenCode JSON",
        directory: "/tmp/oc-legacy",
        time: { created: 1786900000000, updated: 1786900010000 },
      }),
    );
    fs.writeFileSync(
      path.join(legMsgDir, "msg_leg_1.json"),
      JSON.stringify({ id: "msg_leg_1", role: "user", time: { created: 1786900001000 } }),
    );
    fs.writeFileSync(
      path.join(legPartDir, "prt_leg_1.json"),
      JSON.stringify({ id: "prt_leg_1", type: "text", text: "Legacy prompt" }),
    );

    const prevData = process.env.OPENCODE_DATA;
    const prevXdg = process.env.XDG_DATA_HOME;
    delete process.env.OPENCODE_DATA;
    delete process.env.XDG_DATA_HOME;
    try {
      const adapter = new OpenCodeAdapter();
      adapter.open();
      try {
        const refs = [];
        for await (const r of adapter.discover({ homeDir: tmp })) refs.push(r);
        assert.equal(refs.length, 5);

        const mainRef = refs.find((r) => r.native_id === "ses_oc_main")!;
        assert.equal(mainRef.mtime_ms, 1787000060000);
        assert.ok(mainRef.fingerprint?.startsWith("v1:"));
        const mainRaw = await adapter.extract(mainRef);
        assert.ok(mainRaw);
        assert.equal(mainRaw.cwd_abs, "/tmp/oc-project");
        assert.equal(mainRaw.title, "Fix SQLite reader");
        assert.equal(mainRaw.tokens_in, 260);
        assert.equal(mainRaw.tokens_out, 100);
        const userEv = mainRaw.events.find((e) => e.type === "user");
        assert.ok(userEv && userEv.type === "user");
        assert.equal(userEv.text, "Check DB indexes"); // synthetic part dropped!
        assert.equal(userEv.attachments?.[0]?.name, "diagram.png");
        assert.ok(mainRaw.events.some((e) => e.type === "thinking"));
        const errRes = mainRaw.events.find(
          (e) => e.type === "tool_result" && e.call_id === "call_bash_1",
        );
        assert.ok(errRes && errRes.type === "tool_result" && !errRes.ok);
        const subRef = mainRaw.events.find((e) => e.type === "subagent_ref");
        assert.ok(subRef && subRef.type === "subagent_ref");
        assert.equal(subRef.child_native_id, "ses_oc_sub");
        assert.equal(subRef.role, "explore");
        assert.ok(
          mainRaw.events.some((e) => e.type === "checkpoint" && e.kind === "compaction"),
        );
        assert.deepEqual(mainRaw.diagnostics?.unknown_block_types, {
          future_widget_block: 1,
        });

        const subRefItem = refs.find((r) => r.native_id === "ses_oc_sub")!;
        assert.equal(subRefItem.parent_native_id, "ses_oc_main");
        const subRaw = await adapter.extract(subRefItem);
        assert.equal(subRaw?.lineage?.parent_native_id, "ses_oc_main");
        assert.equal(subRaw?.lineage?.role, "explore");

        const v2Raw = await adapter.extract(
          refs.find((r) => r.native_id === "ses_oc_v2")!,
        );
        assert.ok(v2Raw);
        assert.equal(v2Raw.model, "gpt-5");
        assert.ok(v2Raw.events.some((e) => e.type === "user" && e.text === "Run build"));
        assert.ok(v2Raw.events.some((e) => e.type === "tool_call" && e.name === "bash"));
        assert.ok(
          v2Raw.events.some(
            (e) => e.type === "assistant" && e.text === "Build is green.",
          ),
        );
        // `idle` and `agent-switched` must NOT trigger false-positive unknown_record_types drift alerts
        assert.deepEqual(v2Raw.diagnostics?.unknown_record_types, {});

        // Channel DB (opencode-beta.db) discovered & user event emitted before subtask on same user message
        const betaRaw = await adapter.extract(
          refs.find((r) => r.native_id === "ses_oc_beta")!,
        );
        assert.ok(betaRaw);
        assert.equal(betaRaw.events[0]?.type, "user");
        assert.equal(betaRaw.events[1]?.type, "subagent_ref");

        const legRaw = await adapter.extract(
          refs.find((r) => r.native_id === "ses_oc_legacy")!,
        );
        assert.ok(legRaw);
        assert.equal(legRaw.title, "Legacy OpenCode JSON");
        assert.equal(
          legRaw.events[0]?.type === "user" && legRaw.events[0].text,
          "Legacy prompt",
        );
      } finally {
        adapter.close();
      }
    } finally {
      if (prevData !== undefined) process.env.OPENCODE_DATA = prevData;
      if (prevXdg !== undefined) process.env.XDG_DATA_HOME = prevXdg;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("GeminiCliAdapter extracts JSON & JSONL sessions (including $set, $rewindTo -> alt, thoughts, toolCalls, projects.json & .project_root)", async () => {
    assert.ok(
      createDefaultAdapters().some((a) => a.agent === "gemini-cli"),
      "gemini-cli must be registered in default adapters",
    );

    const tmp = makeTempDir("xzctx-gemini-");
    const geminiDir = path.join(tmp, ".gemini");
    const projSlugDir = path.join(geminiDir, "tmp", "my-web-app");
    const projHashDir = path.join(geminiDir, "tmp", "proj-with-marker");
    fs.mkdirSync(path.join(projSlugDir, "chats"), { recursive: true });
    fs.mkdirSync(path.join(projHashDir, "chats"), { recursive: true });

    // projects.json mapping for slug resolution
    fs.writeFileSync(
      path.join(geminiDir, "projects.json"),
      JSON.stringify({ projects: { "/tmp/real-web-app": "my-web-app" } }),
    );
    // .project_root marker for second project
    fs.writeFileSync(
      path.join(projHashDir, ".project_root"),
      "/tmp/marker-app\n",
    );

    // Monolithic .json session + duplicate .jsonl (jsonl must win dedup!)
    const jsonlLines = [
      JSON.stringify({
        type: "session_metadata",
        sessionId: "gem-ses-1",
        startTime: "2026-12-23T11:00:00Z",
        lastUpdated: "2026-12-23T11:05:00Z",
      }),
      JSON.stringify({
        id: "m1",
        type: "user",
        timestamp: "2026-12-23T11:00:01Z",
        content: [{ text: "Inspect server.ts" }],
      }),
      JSON.stringify({
        id: "m2",
        type: "gemini",
        timestamp: "2026-12-23T11:00:05Z",
        model: "gemini-2.5-pro",
        thoughts: [{ subject: "Plan", description: "Read server.ts first" }],
        toolCalls: [
          {
            id: "tc_1",
            name: "run_shell_command",
            args: { command: "npm test" },
            // Deliberately omit `status` to verify functionResponse.response.error detection
            result: [{ functionResponse: { response: { error: "Test failed" } } }],
          },
        ],
        content: "Initial failed attempt.",
        tokens: { input: 300, cached: 50, output: 90, thoughts: 30 },
      }),
      // Rewind to m2 (Gemini CLI exclusive boundary: drops m2 and everything after -> branch="alt")
      JSON.stringify({ $rewindTo: "m2" }),
      JSON.stringify({
        id: "m3",
        type: "gemini",
        timestamp: "2026-12-23T11:01:00Z",
        model: "gemini-2.5-pro",
        content: "Draft answer.",
      }),
      JSON.stringify({
        $patch: { id: "m3", content: "Fixed and passing." },
      }),
      JSON.stringify({
        id: "m4",
        type: "info",
        timestamp: "2026-12-23T11:02:00Z",
        content: "Chat history compressed to save context.",
      }),
      JSON.stringify({
        id: "m5",
        type: "future_gemini_event",
        timestamp: "2026-12-23T11:03:00Z",
        content: "unknown",
      }),
      JSON.stringify({
        $set: { summary: "Updated summary via $set", lastUpdated: "2026-12-23T11:06:00Z" },
      }),
    ].join("\n") + "\n";

    fs.writeFileSync(
      path.join(projSlugDir, "chats", "session-2026-12-23T11-00-gem1.jsonl"),
      jsonlLines,
    );
    fs.writeFileSync(
      path.join(projSlugDir, "chats", "session-2026-12-23T11-00-gem1.json"),
      JSON.stringify({ sessionId: "gem-ses-1", messages: [] }),
    );
    // Unrecognized extension for probeUnrecognizedFiles
    fs.writeFileSync(
      path.join(projSlugDir, "chats", "session-2026-12-23T12-00-bin.pb"),
      "binary",
    );

    // Legacy monolithic .json session in second project
    fs.writeFileSync(
      path.join(projHashDir, "chats", "session-2026-12-23T09-00-gem2.json"),
      JSON.stringify({
        sessionId: "gem-ses-2",
        startTime: "2026-12-23T09:00:00Z",
        lastUpdated: "2026-12-23T09:01:00Z",
        messages: [
          {
            id: "u1",
            type: "user",
            timestamp: "2026-12-23T09:00:01Z",
            displayContent: [{ text: "Clean prompt display" }],
            content: "raw content with attachment",
          },
          {
            id: "g1",
            type: "gemini",
            timestamp: "2026-12-23T09:00:10Z",
            model: "gemini-2.5-flash",
            content: "Done.",
          },
        ],
      }),
    );

    const prevGemHome = process.env.GEMINI_CLI_HOME;
    delete process.env.GEMINI_CLI_HOME;
    try {
      const adapter = new GeminiCliAdapter();
      const refs = [];
      for await (const r of adapter.discover({ homeDir: tmp })) refs.push(r);
      assert.equal(refs.length, 2);

      const unrecognized = await adapter.probeUnrecognizedFiles({ homeDir: tmp });
      assert.equal(unrecognized.length, 1);
      assert.ok(unrecognized[0]!.endsWith(".pb"));

      const ref1 = refs.find((r) => r.native_id === "gem-ses-1")!;
      assert.ok(ref1.source_path.endsWith(".jsonl"));
      const raw1 = await adapter.extract(ref1);
      assert.ok(raw1);
      assert.equal(raw1.cwd_abs, "/tmp/real-web-app");
      assert.equal(raw1.model, "gemini-2.5-pro");
      assert.equal(raw1.summary, "Updated summary via $set");
      assert.equal(raw1.tokens_in, 350);
      assert.equal(raw1.tokens_out, 120);
      // m1 must stay active while m2 (the $rewindTo target) is marked branch="alt"
      const firstUser = raw1.events.find((e) => e.type === "user" && e.text === "Inspect server.ts");
      assert.equal(firstUser?.branch, undefined);

      const rewoundAssistant = raw1.events.find(
        (e) => e.type === "assistant" && e.text === "Initial failed attempt.",
      );
      assert.equal(rewoundAssistant?.branch, "alt");
      const activeAssistant = raw1.events.find(
        (e) => e.type === "assistant" && e.text === "Fixed and passing.",
      );
      assert.equal(activeAssistant?.branch, undefined);
      const errRes = raw1.events.find(
        (e) => e.type === "tool_result" && e.call_id === "tc_1",
      );
      assert.ok(errRes && errRes.type === "tool_result" && !errRes.ok);
      assert.ok(errRes.text?.includes("Test failed"));
      assert.ok(
        raw1.events.some((e) => e.type === "checkpoint" && e.kind === "compaction"),
      );
      assert.deepEqual(raw1.diagnostics?.unknown_record_types, {
        future_gemini_event: 1,
      });

      const ref2 = refs.find((r) => r.native_id === "gem-ses-2")!;
      const raw2 = await adapter.extract(ref2);
      assert.ok(raw2);
      assert.equal(raw2.cwd_abs, "/tmp/marker-app");
      assert.equal(
        raw2.events[0]?.type === "user" && raw2.events[0].text,
        "Clean prompt display",
      );
    } finally {
      if (prevGemHome !== undefined) process.env.GEMINI_CLI_HOME = prevGemHome;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
