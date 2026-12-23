import React, { useMemo, useState } from "react";
import {
  AlertCircle,
  Bot,
  Check,
  ChevronRight,
  Copy,
  FileCode,
  FilePenLine,
  FileText,
  Globe,
  Layers,
  Plug,
  Search,
  Terminal,
  Wrench,
} from "lucide-react";
import type {
  OrphanToolResultItem,
  PairedToolItem,
  ToolActivityEntry,
} from "../../lib/conversation";
import type { ToolCategory, ToolResultEvent } from "../../lib/types";
import {
  detectExecCommand,
  detectWriteDiff,
  formatBytes,
  formatToolTargetDisplay,
  shortenPath,
} from "../../lib/format";
import { SelectableEvent } from "./SelectionSeam";

function CategoryIcon({
  category,
  size = 13,
}: {
  category: ToolCategory;
  size?: number;
}) {
  switch (category) {
    case "read":
      return <FileText size={size} className="tool-item-icon" />;
    case "write":
      return <FilePenLine size={size} className="tool-item-icon" />;
    case "exec":
      return <Terminal size={size} className="tool-item-icon" />;
    case "search":
      return <Search size={size} className="tool-item-icon" />;
    case "web":
      return <Globe size={size} className="tool-item-icon" />;
    case "mcp":
      return <Plug size={size} className="tool-item-icon" />;
    case "subagent":
      return <Bot size={size} className="tool-item-icon" />;
    default:
      return <Wrench size={size} className="tool-item-icon" />;
  }
}

function categoryVerb(category: ToolCategory, name: string): string {
  switch (category) {
    case "read":
      return "Read";
    case "write":
      return "Edited";
    case "exec":
      return "Ran";
    case "search":
      return "Searched";
    case "web":
      return "Fetched";
    case "mcp":
      return "MCP";
    case "subagent":
      return "Agent";
    default:
      return name;
  }
}

const CopyInlineButton: React.FC<{ text: string; label?: string }> = ({
  text,
  label = "Copy",
}) => {
  const [copied, setCopied] = useState(false);

  const onCopy = (e: React.MouseEvent) => {
    e.stopPropagation();
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <button
      type="button"
      className="code-copy-btn"
      data-copied={copied ? "1" : undefined}
      onClick={onCopy}
      title={label}
    >
      {copied ? <Check size={11} /> : <Copy size={11} />}
      <span>{copied ? "Copied" : label}</span>
    </button>
  );
};

const ToolResultView: React.FC<{ result: ToolResultEvent }> = ({ result }) => {
  const [prettyJson, setPrettyJson] = useState(true);
  const trunc = result.truncated;
  const rawText = result.text ?? "";

  const parsedJson = useMemo(() => {
    const t = rawText.trim();
    if (!t || t.length > 60_000) return null;
    if (
      (t.startsWith("{") && t.endsWith("}")) ||
      (t.startsWith("[") && t.endsWith("]"))
    ) {
      try {
        return JSON.stringify(JSON.parse(t), null, 2);
      } catch {
        return null;
      }
    }
    return null;
  }, [rawText]);

  const isOmitted =
    trunc?.strategy === "omitted" && rawText.trim().length === 0;

  return (
    <div>
      <div className="tool-section-label">
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <span>{result.ok ? "Output" : "Error Output"}</span>
          {result.blob_ref && (
            <span className="mono" style={{ fontWeight: 400, opacity: 0.8 }}>
              blob: {result.blob_ref}
            </span>
          )}
        </span>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          {parsedJson && (
            <button
              type="button"
              className="code-copy-btn"
              onClick={() => setPrettyJson((v) => !v)}
            >
              {prettyJson ? "Raw" : "Pretty"}
            </button>
          )}
          {rawText && <CopyInlineButton text={rawText} />}
        </span>
      </div>

      {isOmitted ? (
        <div className="tool-omitted-pill">
          <FileCode size={13} />
          <span>
            Output omitted by profile · {formatBytes(trunc.original_bytes)}
            {trunc.original_lines !== undefined
              ? ` · ${trunc.original_lines.toLocaleString()} lines`
              : ""}
          </span>
        </div>
      ) : rawText ? (
        <div>
          <pre
            className={[
              "tool-pre",
              !result.ok ? "is-error-well" : "",
              trunc && trunc.strategy !== "omitted" ? "has-truncation" : "",
            ]
              .filter(Boolean)
              .join(" ")}
          >
            {parsedJson && prettyJson ? parsedJson : rawText}
          </pre>
          {trunc && trunc.strategy !== "omitted" && (
            <div className="tool-truncation-bar">
              <span>
                Truncated (
                {trunc.strategy === "head_tail" ? "head + tail" : "head"}) ·
                original {formatBytes(trunc.original_bytes)}
                {trunc.original_lines !== undefined
                  ? ` · ${trunc.original_lines.toLocaleString()} lines`
                  : ""}
              </span>
            </div>
          )}
        </div>
      ) : (
        <div className="tool-omitted-pill">
          <span>{result.ok ? "Completed with empty output" : "Failed (no output)"}</span>
        </div>
      )}
    </div>
  );
};

const ToolPairRow: React.FC<{
  item: PairedToolItem;
  defaultOpen?: boolean;
}> = React.memo(({ item, defaultOpen = false }) => {
  const isError = item.result?.ok === false;
  const [open, setOpen] = useState(defaultOpen || isError);

  const verb = categoryVerb(item.category, item.call.name);
  const targetDisplay = item.displayTarget
    ? formatToolTargetDisplay(item.displayTarget, item.category, 78)
    : item.category === "other"
      ? ""
      : item.call.name;

  // Lazy computation of exec command, write diff, and args only when expanded
  const detailContent = useMemo(() => {
    if (!open) return null;

    const execCmd = detectExecCommand(item.call);
    const diffLines = detectWriteDiff(item.call);
    const args = item.call.args;
    const argEntries = args ? Object.entries(args) : [];

    // Check if args are small primitives suitable for clean key-value chips
    const simplePrimitives =
      !execCmd &&
      !diffLines &&
      argEntries.length > 0 &&
      argEntries.length <= 6 &&
      argEntries.every(([, v]) => {
        if (v === null || typeof v === "boolean" || typeof v === "number") {
          return true;
        }
        return typeof v === "string" && !v.includes("\n") && v.length <= 160;
      });

    return (
      <div className="tool-detail-body">
        {execCmd && (
          <div>
            <div className="tool-section-label">
              <span>Command ({item.call.name})</span>
              <CopyInlineButton text={execCmd} />
            </div>
            <div className="tool-cmd-well">
              <div style={{ whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
                <span className="tool-cmd-prompt">$</span>
                {execCmd}
              </div>
            </div>
          </div>
        )}

        {diffLines && (
          <div>
            <div className="tool-section-label">
              <span>
                Patch ({item.call.name}
                {item.displayTarget ? ` · ${shortenPath(item.displayTarget, 50)}` : ""}
                )
              </span>
            </div>
            <div className="tool-diff-well">
              {diffLines.map((line, idx) => (
                <div
                  key={idx}
                  className={`diff-line diff-line-${line.kind}`}
                >
                  {line.text || " "}
                </div>
              ))}
            </div>
          </div>
        )}

        {!execCmd && !diffLines && argEntries.length > 0 && (
          <div>
            <div className="tool-section-label">
              <span>Arguments ({item.call.name})</span>
              <CopyInlineButton text={JSON.stringify(args, null, 2)} />
            </div>
            {simplePrimitives ? (
              <div className="tool-kv-chips">
                {argEntries.map(([k, v]) => (
                  <span key={k} className="tool-kv-chip" title={String(v)}>
                    <span className="tool-kv-key">{k}:</span>
                    <span className="tool-kv-val">{String(v)}</span>
                  </span>
                ))}
              </div>
            ) : (
              <pre className="tool-pre">
                {JSON.stringify(args, null, 2)}
              </pre>
            )}
          </div>
        )}

        {item.result && <ToolResultView result={item.result} />}
      </div>
    );
  }, [open, item]);

  const trunc = item.result?.truncated;

  return (
    <SelectableEvent
      eid={item.call.eid}
      eventType="tool_call"
      seq={item.call.seq}
      branch={item.call.branch}
    >
      <div
        className={isError ? "tool-item-card is-error" : "tool-item-card"}
        data-result-eid={item.result?.eid}
      >
        <button
          type="button"
          className="tool-item-row"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
        >
          <span className="tool-item-left">
            {isError ? (
              <AlertCircle size={13} className="tool-item-icon" />
            ) : (
              <CategoryIcon category={item.category} />
            )}
            <span className="tool-item-verb">{verb}</span>
            {targetDisplay && (
              <span
                className="tool-item-target"
                title={item.displayTarget || item.call.name}
              >
                {targetDisplay}
              </span>
            )}
          </span>

          <span className="tool-item-right">
            {isError && <span className="error-pill">ERROR</span>}
            {!isError && trunc?.strategy === "omitted" && (
              <span>omitted · {formatBytes(trunc.original_bytes)}</span>
            )}
            {!isError &&
              trunc &&
              trunc.strategy !== "omitted" && (
                <span>{formatBytes(trunc.original_bytes)}</span>
              )}
            <ChevronRight
              size={13}
              className={open ? "thinking-chevron open" : "thinking-chevron"}
            />
          </span>
        </button>

        {detailContent}
      </div>
    </SelectableEvent>
  );
});

ToolPairRow.displayName = "ToolPairRow";

const OrphanResultRow: React.FC<{
  item: OrphanToolResultItem;
}> = React.memo(({ item }) => {
  const isError = item.result.ok === false;
  const [open, setOpen] = useState(isError);

  return (
    <SelectableEvent
      eid={item.result.eid}
      eventType="tool_result"
      seq={item.result.seq}
      branch={item.result.branch}
    >
      <div className={isError ? "tool-item-card is-error" : "tool-item-card"}>
        <button
          type="button"
          className="tool-item-row"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
        >
          <span className="tool-item-left">
            {isError ? (
              <AlertCircle size={13} className="tool-item-icon" />
            ) : (
              <Wrench size={13} className="tool-item-icon" />
            )}
            <span className="tool-item-verb">Tool Result</span>
            <span className="tool-item-target">{item.result.call_id}</span>
          </span>
          <span className="tool-item-right">
            {isError && <span className="error-pill">ERROR</span>}
            <ChevronRight
              size={13}
              className={open ? "thinking-chevron open" : "thinking-chevron"}
            />
          </span>
        </button>

        {open && (
          <div className="tool-detail-body">
            <ToolResultView result={item.result} />
          </div>
        )}
      </div>
    </SelectableEvent>
  );
});

OrphanResultRow.displayName = "OrphanResultRow";

export interface ActivityGroupProps {
  items: ToolActivityEntry[];
  errorCount: number;
  summaryLabel: string;
  categoryCounts: Partial<Record<ToolCategory, number>>;
  eids: string[];
  branch?: string;
}

export const ActivityGroup: React.FC<ActivityGroupProps> = React.memo(
  ({ items, errorCount, summaryLabel, categoryCounts, eids, branch }) => {
    const hasError = errorCount > 0;
    const largeWithErrors = hasError && items.length > 4;

    // Auto-expand small error groups; for large groups with errors, fold passing siblings
    // and surface failing calls immediately below!
    const [open, setOpen] = useState(hasError && !largeWithErrors);
    const [showPassing, setShowPassing] = useState(false);

    // Single tool call -> skip redundant group wrapper!
    if (items.length === 1) {
      const only = items[0]!;
      return (
        <div className="activity-items-list root-level">
          {only.kind === "tool_pair" ? (
            <ToolPairRow item={only} />
          ) : (
            <OrphanResultRow item={only} />
          )}
        </div>
      );
    }

    const isErrorEntry = (entry: ToolActivityEntry): boolean =>
      entry.kind === "tool_pair"
        ? entry.result?.ok === false
        : entry.result.ok === false;

    const presentCategories = (
      Object.keys(categoryCounts) as ToolCategory[]
    ).slice(0, 3);

    const passingItems = largeWithErrors
      ? items.filter((it) => !isErrorEntry(it))
      : [];
    const failingItems = largeWithErrors ? items.filter(isErrorEntry) : [];

    return (
      <SelectableEvent
        eids={eids}
        eventType="activity_group"
        branch={branch}
      >
        <div className="activity-group">
          <button
            type="button"
            className={hasError ? "activity-bar has-error" : "activity-bar"}
            onClick={() => {
              if (largeWithErrors) {
                setShowPassing((v) => !v);
              } else {
                setOpen((v) => !v);
              }
            }}
            aria-expanded={largeWithErrors ? showPassing : open}
          >
            <span className="activity-bar-left">
              <span className="activity-cat-icons">
                {presentCategories.length > 0 ? (
                  presentCategories.map((cat) => (
                    <CategoryIcon key={cat} category={cat} size={13} />
                  ))
                ) : (
                  <Layers size={13} />
                )}
              </span>
              <span className="activity-summary-text">{summaryLabel}</span>
            </span>

            <span className="activity-bar-right">
              {hasError && (
                <span className="error-pill">
                  <AlertCircle size={11} />
                  <span>{errorCount} failed</span>
                </span>
              )}
              <ChevronRight
                size={14}
                className={
                  (largeWithErrors ? showPassing : open)
                    ? "thinking-chevron open"
                    : "thinking-chevron"
                }
              />
            </span>
          </button>

          {!largeWithErrors && open && (
            <div className="activity-items-list">
              {items.map((entry, idx) =>
                entry.kind === "tool_pair" ? (
                  <ToolPairRow
                    key={`${entry.call.eid}-${idx}`}
                    item={entry}
                  />
                ) : (
                  <OrphanResultRow
                    key={`${entry.result.eid}-${idx}`}
                    item={entry}
                  />
                ),
              )}
            </div>
          )}

          {largeWithErrors && (
            <div className="activity-items-list">
              {passingItems.length > 0 && (
                <button
                  type="button"
                  className="passed-fold-toggle"
                  onClick={() => setShowPassing((v) => !v)}
                >
                  <ChevronRight
                    size={13}
                    className={
                      showPassing ? "thinking-chevron open" : "thinking-chevron"
                    }
                  />
                  <span>
                    {showPassing
                      ? `Hide ${passingItems.length} succeeded steps`
                      : `Show ${passingItems.length} succeeded steps`}
                  </span>
                </button>
              )}

              {showPassing &&
                passingItems.map((entry, idx) =>
                  entry.kind === "tool_pair" ? (
                    <ToolPairRow
                      key={`pass-${entry.call.eid}-${idx}`}
                      item={entry}
                    />
                  ) : (
                    <OrphanResultRow
                      key={`pass-${entry.result.eid}-${idx}`}
                      item={entry}
                    />
                  ),
                )}

              {failingItems.map((entry, idx) =>
                entry.kind === "tool_pair" ? (
                  <ToolPairRow
                    key={`fail-${entry.call.eid}-${idx}`}
                    item={entry}
                    defaultOpen
                  />
                ) : (
                  <OrphanResultRow
                    key={`fail-${entry.result.eid}-${idx}`}
                    item={entry}
                  />
                ),
              )}
            </div>
          )}
        </div>
      </SelectableEvent>
    );
  },
);

ActivityGroup.displayName = "ActivityGroup";
