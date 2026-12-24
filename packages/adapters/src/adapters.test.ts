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
  PiAdapter,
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
});
