import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildConversationModel, mergeThinkingEvents } from "./conversation.ts";
import {
  cleanQuotedTarget,
  detectExecCommand,
  detectWriteDiff,
  formatCount,
  formatProjectName,
  formatSessionTitle,
  formatToolTargetDisplay,
  parseSubagentSummary,
} from "./format.ts";
import type { CanonicalEvent, SubagentRefEvent, ToolCallEvent } from "./types.ts";

describe("client conversation model & sanitizers", () => {
  it("pairs parallel interleaved tool calls by call_id and preserves orphan tool results", () => {
    const events: CanonicalEvent[] = [
      { eid: "e1", seq: 1, type: "user", text: "Inspect repo" },
      {
        eid: "e2",
        seq: 2,
        type: "tool_call",
        call_id: "c1",
        name: "read_file",
        category: "read",
        target: '"packages/a.ts"',
      },
      {
        eid: "e3",
        seq: 3,
        type: "tool_call",
        call_id: "c2",
        name: "run_command",
        category: "exec",
        args: { command: "npm test" },
      },
      {
        eid: "e4",
        seq: 4,
        type: "tool_result",
        call_id: "c2",
        ok: false,
        text: "Test failed",
      },
      {
        eid: "e5",
        seq: 5,
        type: "tool_result",
        call_id: "c1",
        ok: true,
        truncated: { original_bytes: 4096, strategy: "omitted" },
      },
      {
        eid: "e6",
        seq: 6,
        type: "tool_result",
        call_id: "orphan-9",
        ok: true,
        text: "late output",
      },
      { eid: "e7", seq: 7, type: "assistant", text: "Done." },
    ];

    const model = buildConversationModel(events);
    assert.equal(model.turns.length, 1);
    const turn = model.turns[0]!;
    assert.equal(turn.turnIndex, 1);
    assert.equal(turn.firstEid, "e1");
    assert.equal(turn.lastEid, "e7");
    assert.equal(turn.blocks.length, 3);

    const act = turn.blocks[1]!;
    assert.equal(act.kind, "activity_group");
    assert.equal(act.items.length, 3);
    assert.equal(act.errorCount, 1);
    assert.match(act.summaryLabel, /Explored 1 file/);
    assert.match(act.summaryLabel, /Ran 1 command/);

    const firstPair = act.items[0]!;
    assert.equal(firstPair.kind, "tool_pair");
    assert.equal(firstPair.displayTarget, "packages/a.ts");
    assert.equal(firstPair.result?.eid, "e5");

    const secondPair = act.items[1]!;
    assert.equal(secondPair.kind, "tool_pair");
    assert.equal(secondPair.result?.eid, "e4");
    assert.equal(secondPair.result?.ok, false);

    const orphan = act.items[2]!;
    assert.equal(orphan.kind, "orphan_tool_result");
    assert.equal(orphan.result.eid, "e6");
  });

  it("deduplicates Codex cumulative thinking snapshots while retaining all eids", () => {
    const merged = mergeThinkingEvents([
      { eid: "t1", seq: 1, type: "thinking", text: "**Step 1**\nReading" },
      {
        eid: "t2",
        seq: 2,
        type: "thinking",
        text: "**Step 1**\nReading\n**Step 2**\nEditing",
      },
    ]);
    assert.equal(merged.mergedText, "**Step 1**\nReading\n**Step 2**\nEditing");
    assert.equal(merged.preview, "Step 1");
  });

  it("isolates preamble events and branch='alt' runs into structured containers", () => {
    const events: CanonicalEvent[] = [
      {
        eid: "p1",
        seq: 1,
        type: "checkpoint",
        kind: "model_switch",
        data: { model: "gpt-6.3" },
      },
      { eid: "u1", seq: 2, type: "user", text: "Hello" },
      { eid: "a1", seq: 3, type: "assistant", text: "Alt try", branch: "alt" },
      {
        eid: "tc1",
        seq: 4,
        type: "tool_call",
        call_id: "x1",
        name: "read_file",
        category: "read",
        branch: "alt",
      },
      { eid: "a2", seq: 5, type: "assistant", text: "Final answer" },
    ];

    const model = buildConversationModel(events);
    assert.equal(model.turns.length, 2);
    assert.equal(model.turns[0]!.isPreamble, true);
    assert.equal(model.turns[0]!.turnIndex, 0);
    assert.equal(model.altBranchCount, 1);

    const turn1 = model.turns[1]!;
    assert.equal(turn1.blocks.map((b) => b.kind).join(","), "user,alt_branch,assistant");
  });

  it("sanitizes real-world project IDs, titles, quoted targets, diffs, and subagent summaries", () => {
    assert.deepEqual(
      formatProjectName("untracked/mbp-work/my-app"),
      { short: "my-app", full: "untracked/mbp-work/my-app" },
    );
    assert.deepEqual(formatProjectName("git.example.com/team/app"), {
      short: "team/app",
      full: "git.example.com/team/app",
    });
    assert.equal(
      formatSessionTitle({ id: "ses_1", title: "## Fix  build\nnow" }),
      "Fix build now",
    );
    assert.equal(cleanQuotedTarget('"~/.xzcode/foo.ts"'), "~/.xzcode/foo.ts");
    assert.equal(
      cleanQuotedTarget('"ls -la ~/.xzcode/sessions"'),
      "ls -la ~/.xzcode/sessions",
    );
    assert.equal(
      cleanQuotedTarget('"foo" && "bar"'),
      '"foo" && "bar"',
    );
    assert.equal(formatCount(1, "turn"), "1 turn");
    assert.equal(formatCount(3, "turn"), "3 turns");

    const execCall: ToolCallEvent = {
      eid: "ex1",
      seq: 12,
      type: "tool_call",
      call_id: "cex1",
      name: "run_command",
      category: "exec",
      args: { CommandLine: '"ls -la ~/.xzcode/sessions"' },
    };
    assert.equal(detectExecCommand(execCall), "ls -la ~/.xzcode/sessions");

    const longQuery =
      "context window sweet spot 32k 64k benchmark evaluation results across long prompts";
    const truncatedExec = formatToolTargetDisplay(longQuery, "exec", 36);
    assert.ok(truncatedExec.startsWith("context window"));
    assert.ok(truncatedExec.endsWith("…"));

    const longPath =
      "packages/web/client/components/conversation/deeply/nested/ActivityGroup.tsx";
    const truncatedPath = formatToolTargetDisplay(longPath, "read", 38);
    assert.ok(truncatedPath.endsWith("ActivityGroup.tsx"));

    const guardianRef: SubagentRefEvent = {
      eid: "s1",
      seq: 10,
      type: "subagent_ref",
      child_id: "ses_child",
      child_path: "sub__guardian.jsonl",
      role: "guardian",
      summary: JSON.stringify({
        risk_level: "low",
        outcome: "allow",
        rationale: "Read-only inspection",
      }),
    };
    const parsedGuardian = parseSubagentSummary(guardianRef);
    assert.equal(parsedGuardian.badges.length, 2);
    assert.equal(parsedGuardian.preview, "Read-only inspection");

    const writeCall: ToolCallEvent = {
      eid: "w1",
      seq: 11,
      type: "tool_call",
      call_id: "cw1",
      name: "Edit",
      category: "write",
      args: { old_string: "const a = 1;", new_string: "const a = 2;" },
    };
    const diff = detectWriteDiff(writeCall);
    assert.ok(diff);
    assert.equal(diff.length, 2);
    assert.equal(diff[0]!.kind, "del");
    assert.equal(diff[1]!.kind, "add");
  });
});
