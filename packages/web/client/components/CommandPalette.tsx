import React, { useEffect, useRef, useState } from "react";
import { Loader2, Search, Star, X } from "lucide-react";
import type { SessionListItem, StatsResponse } from "../lib/types";
import { fetchSessions } from "../lib/api";
import { getAgentMeta, KNOWN_AGENT_ORDER } from "../lib/agents";
import {
  formatProjectName,
  formatRelativeTime,
  formatSessionTitle,
  highlightQueryParts,
} from "../lib/format";

export interface CommandPaletteProps {
  open: boolean;
  stats: StatsResponse | null;
  includeSubagents: boolean;
  onClose: () => void;
  onSelectSession: (id: string) => void;
}

export const CommandPalette: React.FC<CommandPaletteProps> = ({
  open,
  stats,
  includeSubagents,
  onClose,
  onSelectSession,
}) => {
  const [query, setQuery] = useState("");
  const [agentFilter, setAgentFilter] = useState<string>("");
  const [items, setItems] = useState<SessionListItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setSelectedIdx(0);
    const id = window.setTimeout(() => inputRef.current?.focus(), 20);
    return () => window.clearTimeout(id);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => {
      setLoading(true);
      void fetchSessions(
        {
          q: query,
          agent: agentFilter ? [agentFilter] : undefined,
          includeSubagents,
          limit: 25,
          offset: 0,
        },
        ctrl.signal,
      )
        .then((res) => {
          setItems(res.items);
          setSelectedIdx(0);
          setLoading(false);
        })
        .catch((err: unknown) => {
          if (err instanceof DOMException && err.name === "AbortError") return;
          setLoading(false);
        });
    }, query ? 120 : 0);

    return () => {
      window.clearTimeout(timer);
      ctrl.abort();
    };
  }, [open, query, agentFilter, includeSubagents]);

  if (!open) return null;

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSelectedIdx((i) => Math.min(items.length - 1, i + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSelectedIdx((i) => Math.max(0, i - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const target = items[selectedIdx];
      if (target) {
        onSelectSession(target.id);
        onClose();
      }
    } else if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    }
  };

  const agentIds = Array.from(
    new Set([
      ...(stats?.by_agent.map((a) => a.agent) ?? []),
      ...KNOWN_AGENT_ORDER,
    ]),
  );

  return (
    <div
      className="palette-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="palette-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Quick Session Switcher"
        onKeyDown={handleKeyDown}
      >
        <div className="palette-input-row">
          <Search size={16} style={{ color: "var(--ink-muted)", flexShrink: 0 }} />
          <input
            ref={inputRef}
            type="text"
            className="palette-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Jump to session by title, project, file, or message..."
          />
          {loading && (
            <Loader2
              size={15}
              className="spin"
              style={{ color: "var(--ink-muted)", flexShrink: 0 }}
              aria-label="Searching archive"
            />
          )}
          {query && (
            <button
              type="button"
              className="search-clear-btn"
              onClick={() => setQuery("")}
              aria-label="Clear query"
            >
              <X size={14} />
            </button>
          )}
          <span className="kbd-cap">ESC</span>
        </div>

        <div className="palette-agent-bar">
          <button
            type="button"
            className={
              agentFilter === ""
                ? "agent-filter-pill active"
                : "agent-filter-pill"
            }
            onClick={() => setAgentFilter("")}
          >
            All
          </button>
          {agentIds.map((id) => {
            const meta = getAgentMeta(id);
            const active = agentFilter === id;
            return (
              <button
                key={id}
                type="button"
                className={
                  active ? "agent-filter-pill active" : "agent-filter-pill"
                }
                onClick={() => setAgentFilter(active ? "" : id)}
              >
                <span
                  className="agent-dot"
                  style={{
                    backgroundColor: active ? "currentColor" : meta.colorVar,
                    width: 6,
                    height: 6,
                  }}
                />
                <span>{meta.label}</span>
              </button>
            );
          })}
        </div>

        <div
          className={
            loading && items.length > 0
              ? "palette-results is-loading"
              : "palette-results"
          }
        >
          {loading && items.length === 0 ? (
            <div className="sidebar-empty">Searching archive...</div>
          ) : items.length === 0 ? (
            <div className="sidebar-empty">No sessions found</div>
          ) : (
            items.map((item, idx) => {
              const meta = getAgentMeta(item.agent);
              const proj = formatProjectName(item.project_id);
              const title = formatSessionTitle(item);
              const isSelected = idx === selectedIdx;

              return (
                <button
                  key={item.id}
                  type="button"
                  className={
                    isSelected ? "palette-item selected" : "palette-item"
                  }
                  onMouseEnter={() => setSelectedIdx(idx)}
                  onClick={() => {
                    onSelectSession(item.id);
                    onClose();
                  }}
                >
                  <div className="session-row-top">
                    <span className="session-row-origin">
                      <span
                        className="agent-dot"
                        style={{ backgroundColor: meta.colorVar }}
                      />
                      <span className="session-row-project">{proj.short}</span>
                      <span className="mono" style={{ opacity: 0.7 }}>
                        · {item.stats.turns}t
                      </span>
                    </span>
                    <span className="session-row-time-wrap">
                      {item.starred && (
                        <Star
                          size={11}
                          fill="currentColor"
                          className="row-star-indicator"
                          aria-label="Starred"
                        />
                      )}
                      <span className="session-row-time">
                        {formatRelativeTime(item.updated_at)}
                      </span>
                    </span>
                  </div>
                  <div className="session-row-title">{title}</div>
                  {item.tags && item.tags.length > 0 && (
                    <div className="palette-item-tags">
                      {item.tags.slice(0, 4).map((t) => (
                        <span key={t} className="row-tag-chip">
                          #{t}
                        </span>
                      ))}
                    </div>
                  )}
                  {query.trim() && item.snippets && item.snippets[0] && (
                    <div className="session-snippet">
                      {highlightQueryParts(item.snippets[0], query).map(
                        (seg, sIdx) =>
                          seg.match ? (
                            <mark key={sIdx} className="query-mark">
                              {seg.text}
                            </mark>
                          ) : (
                            <React.Fragment key={sIdx}>
                              {seg.text}
                            </React.Fragment>
                          ),
                      )}
                    </div>
                  )}
                </button>
              );
            })
          )}
        </div>

        <div className="palette-foot">
          <span>↑↓ Navigate · ↵ Open · Esc Close</span>
          <span className="mono">
            {loading ? "Searching…" : `${items.length} shown`}
          </span>
        </div>
      </div>
    </div>
  );
};
