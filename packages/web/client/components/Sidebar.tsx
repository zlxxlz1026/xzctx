import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Calendar,
  ChevronDown,
  ChevronRight,
  Clock,
  FolderGit2,
  GitBranch,
  Hash,
  Loader2,
  MessageSquare,
  RefreshCw,
  Search,
  Star,
  StickyNote,
  Trash2,
  X,
} from "lucide-react";
import type { SessionListItem, StatsResponse } from "../lib/types";
import { getAgentMeta, KNOWN_AGENT_ORDER } from "../lib/agents";
import {
  formatBytes,
  formatCompactNumber,
  formatCount,
  formatProjectName,
  formatRelativeTime,
  formatSessionTitle,
  getDateBucket,
  highlightQueryParts,
} from "../lib/format";

export type GroupByMode = "date" | "project";
export type SortByMode = "recent" | "turns";

const STARRED_OPEN_STORAGE_KEY = "xzctx:starred-section-open";

function readInitialStarredOpen(): boolean {
  try {
    const raw = window.localStorage.getItem(STARRED_OPEN_STORAGE_KEY);
    return raw === null ? true : raw !== "false";
  } catch {
    return true;
  }
}

export interface SidebarProps {
  stats: StatsResponse | null;
  items: SessionListItem[];
  pinnedStarred: SessionListItem[];
  total: number;
  loading: boolean;
  loadingMore: boolean;
  activeSessionId: string | null;
  searchQuery: string;
  selectedAgents: string[];
  starredOnly: boolean;
  selectedProject: string;
  selectedTag: string;
  selectedMonth: string;
  includeSubagents: boolean;
  groupBy: GroupByMode;
  sortBy: SortByMode;
  collecting: boolean;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  onSearchChange: (q: string) => void;
  onOpenPalette: () => void;
  onToggleAgent: (agent: string, multi: boolean) => void;
  onResetAgents: () => void;
  onToggleStarredOnly: () => void;
  onProjectChange: (project: string) => void;
  onTagChange: (tag: string) => void;
  onMonthChange: (month: string) => void;
  onIncludeSubagentsChange: (next: boolean) => void;
  onGroupByChange: (mode: GroupByMode) => void;
  onSortByChange: (mode: SortByMode) => void;
  onSelectSession: (id: string) => void;
  onToggleStar: (item: SessionListItem) => void;
  onRequestDelete: (item: SessionListItem) => void;
  onLoadMore: () => void;
  onCollect: () => void;
  onResetAllFilters: () => void;
}

interface SessionRowProps {
  item: SessionListItem;
  isSelected: boolean;
  searchQuery: string;
  emphasizeTurns: boolean;
  showSnippets: boolean;
  onSelect: (id: string) => void;
  onToggleStar: (item: SessionListItem) => void;
  onRequestDelete: (item: SessionListItem) => void;
}

const SessionRow: React.FC<SessionRowProps> = ({
  item,
  isSelected,
  searchQuery,
  emphasizeTurns,
  showSnippets,
  onSelect,
  onToggleStar,
  onRequestDelete,
}) => {
  const agentMeta = getAgentMeta(item.agent);
  const project = formatProjectName(item.project_id);
  const title = formatSessionTitle(item);

  return (
    <div
      role="button"
      tabIndex={0}
      className={isSelected ? "session-row active" : "session-row"}
      style={
        {
          "--row-agent-color": agentMeta.colorVar,
        } as React.CSSProperties
      }
      onClick={() => onSelect(item.id)}
      onKeyDown={(e) => {
        if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
          e.preventDefault();
          onSelect(item.id);
        }
      }}
      aria-current={isSelected ? "true" : undefined}
    >
      <div className="session-row-top">
        <span className="session-row-origin">
          <span
            className="agent-dot"
            style={{ backgroundColor: agentMeta.colorVar }}
            title={agentMeta.label}
          />
          <span className="session-row-project" title={project.full}>
            {project.short}
          </span>
        </span>

        <span className="session-row-right">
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

          <span className="session-row-actions">
            <button
              type="button"
              className={
                item.starred
                  ? "row-action-btn row-star-btn starred"
                  : "row-action-btn row-star-btn"
              }
              onClick={(e) => {
                e.stopPropagation();
                onToggleStar(item);
              }}
              title={item.starred ? "Unstar session" : "Star session"}
              aria-label={item.starred ? "Unstar session" : "Star session"}
              aria-pressed={item.starred}
            >
              <Star size={12} fill={item.starred ? "currentColor" : "none"} />
            </button>
            <button
              type="button"
              className="row-action-btn row-delete-btn"
              onClick={(e) => {
                e.stopPropagation();
                onRequestDelete(item);
              }}
              title="Delete session from archive"
              aria-label="Delete session"
            >
              <Trash2 size={12} />
            </button>
          </span>
        </span>
      </div>

      <div className="session-row-title" title={title}>
        {title}
      </div>

      <div className="session-row-meta">
        <span className={emphasizeTurns ? "turn-count-emphasis" : undefined}>
          {formatCount(item.stats.turns, "turn")}
        </span>
        {item.stats.tool_calls > 0 && (
          <span>· {formatCount(item.stats.tool_calls, "tool")}</span>
        )}
        {item.subagent_count > 0 && (
          <span
            className="sub-count-chip"
            title={formatCount(item.subagent_count, "spawned subagent")}
          >
            <GitBranch size={10} />
            <span>{item.subagent_count} sub</span>
          </span>
        )}
        {item.lineage && (
          <span className="lineage-chip">
            ↳ {item.lineage.role ?? item.lineage.relation}
          </span>
        )}
        {item.note && (
          <span
            className="row-note-indicator"
            title={`Note: ${item.note}`}
            aria-label="Has note"
          >
            <StickyNote size={10} />
          </span>
        )}
      </div>

      {item.tags && item.tags.length > 0 && (
        <div className="session-row-tags">
          {item.tags.slice(0, 3).map((tag) => (
            <span key={tag} className="row-tag-chip">
              #{tag}
            </span>
          ))}
          {item.tags.length > 3 && (
            <span className="row-tag-more">+{item.tags.length - 3}</span>
          )}
        </div>
      )}

      {showSnippets &&
        searchQuery.trim() &&
        item.snippets &&
        item.snippets.length > 0 && (
          <div className="session-row-snippets">
            {item.snippets.slice(0, 2).map((snip, idx) => (
              <div key={idx} className="session-snippet">
                {highlightQueryParts(snip, searchQuery).map((seg, sIdx) =>
                  seg.match ? (
                    <mark key={sIdx} className="query-mark">
                      {seg.text}
                    </mark>
                  ) : (
                    <React.Fragment key={sIdx}>{seg.text}</React.Fragment>
                  ),
                )}
              </div>
            ))}
          </div>
        )}
    </div>
  );
};

export const Sidebar: React.FC<SidebarProps> = ({
  stats,
  items,
  pinnedStarred,
  total,
  loading,
  loadingMore,
  activeSessionId,
  searchQuery,
  selectedAgents,
  starredOnly,
  selectedProject,
  selectedTag,
  selectedMonth,
  includeSubagents,
  groupBy,
  sortBy,
  collecting,
  searchInputRef,
  onSearchChange,
  onOpenPalette,
  onToggleAgent,
  onResetAgents,
  onToggleStarredOnly,
  onProjectChange,
  onTagChange,
  onMonthChange,
  onIncludeSubagentsChange,
  onGroupByChange,
  onSortByChange,
  onSelectSession,
  onToggleStar,
  onRequestDelete,
  onLoadMore,
  onCollect,
  onResetAllFilters,
}) => {
  const [healthOpen, setHealthOpen] = useState(false);
  const [starredSectionOpen, setStarredSectionOpen] = useState<boolean>(
    readInitialStarredOpen,
  );
  const popoverRef = useRef<HTMLDivElement | null>(null);

  const handleToggleStarredSection = () => {
    setStarredSectionOpen((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(STARRED_OPEN_STORAGE_KEY, String(next));
      } catch {
        // ignore storage errors
      }
      return next;
    });
  };

  useEffect(() => {
    if (!healthOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (
        popoverRef.current &&
        e.target instanceof Node &&
        !popoverRef.current.contains(e.target)
      ) {
        setHealthOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setHealthOpen(false);
    };
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      document.removeEventListener("keydown", onKey);
    };
  }, [healthOpen]);

  // Build ordered agent pills from stats (always covering known 8 agents or present agents)
  const agentPills = useMemo(() => {
    const statsMap = new Map(
      (stats?.by_agent ?? []).map((a) => [a.agent, a]),
    );
    const allIds = new Set<string>([
      ...(stats?.by_agent.map((a) => a.agent) ?? []),
      ...KNOWN_AGENT_ORDER,
    ]);
    return Array.from(allIds)
      .map((id) => {
        const entry = statsMap.get(id);
        const count = entry
          ? includeSubagents
            ? entry.sessions
            : entry.main_sessions
          : 0;
        return {
          id,
          meta: getAgentMeta(id),
          count,
          totalSessions: entry?.sessions ?? 0,
        };
      })
      .filter((a) => a.totalSessions > 0 || KNOWN_AGENT_ORDER.includes(a.id as (typeof KNOWN_AGENT_ORDER)[number]))
      .sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));
  }, [stats, includeSubagents]);

  // Group visible session items by Date or Project (respecting sortBy=turns)
  const groupedItems = useMemo(() => {
    if (sortBy === "turns" && groupBy === "date") {
      return items.length > 0 ? ([["Most turns", items]] as Array<[string, SessionListItem[]]>) : [];
    }

    const groups = new Map<string, SessionListItem[]>();
    for (const item of items) {
      const key =
        groupBy === "project"
          ? formatProjectName(item.project_id).short
          : getDateBucket(item.updated_at);
      const list = groups.get(key) ?? [];
      list.push(item);
      groups.set(key, list);
    }

    const entries = Array.from(groups.entries());
    if (groupBy === "project") {
      entries.sort((a, b) => {
        if (sortBy === "turns") {
          const maxTurnsA = a[1][0]?.stats.turns ?? 0;
          const maxTurnsB = b[1][0]?.stats.turns ?? 0;
          if (maxTurnsB !== maxTurnsA) return maxTurnsB - maxTurnsA;
        }
        const latestA = a[1][0]?.updated_at ?? "";
        const latestB = b[1][0]?.updated_at ?? "";
        return latestB.localeCompare(latestA);
      });
    }
    return entries;
  }, [items, groupBy, sortBy]);

  const totalBadgeCount = stats
    ? includeSubagents
      ? stats.totals.sessions
      : stats.totals.main_sessions
    : total;

  const starredBadgeCount = stats
    ? includeSubagents
      ? stats.totals.starred_sessions
      : stats.totals.starred_main_sessions
    : pinnedStarred.length;

  const showPinnedSection =
    pinnedStarred.length > 0 && !starredOnly && !searchQuery.trim();

  const healthStatus = stats?.health.status ?? "unknown";
  const hasFilters =
    searchQuery.trim().length > 0 ||
    selectedAgents.length > 0 ||
    starredOnly ||
    selectedProject.length > 0 ||
    selectedTag.length > 0 ||
    selectedMonth.length > 0;

  const visibleTags = useMemo(() => {
    const raw = stats?.by_tag ?? [];
    return raw
      .map((t) => ({
        tag: t.tag,
        count: includeSubagents ? t.sessions : t.main_sessions,
      }))
      .filter((t) => t.count > 0 || t.tag === selectedTag);
  }, [stats?.by_tag, includeSubagents, selectedTag]);

  return (
    <aside className="sidebar-zone" aria-label="Session Navigator">
      {/* Masthead */}
      <div className="sidebar-masthead" ref={popoverRef}>
        <div className="brand-lockup">
          <span className="brand-wordmark">xzctx</span>
          <span className="brand-count" title="Visible sessions in archive">
            {totalBadgeCount.toLocaleString()}
          </span>
        </div>

        <div className="masthead-actions">
          <button
            type="button"
            className="health-trigger"
            onClick={() => setHealthOpen((v) => !v)}
            title={`Vault health: ${healthStatus}`}
            aria-label="Vault health status"
            aria-expanded={healthOpen}
          >
            <span className="health-dot" data-status={healthStatus} />
          </button>

          <button
            type="button"
            className="sync-btn"
            onClick={onCollect}
            disabled={collecting}
            aria-busy={collecting}
            title="Collect new & updated sessions from local agents (local only; use `xzctx sync` for Git)"
          >
            <RefreshCw size={12} className={collecting ? "spin" : undefined} />
            <span>{collecting ? "Collecting" : "Collect"}</span>
          </button>
        </div>

        {healthOpen && stats && (
          <div className="health-popover" role="dialog" aria-label="Vault Health">
            <div className="health-popover-head">
              <span className="health-popover-title">
                <span className="health-dot" data-status={healthStatus} />
                <span>Vault Health</span>
              </span>
              <span className="health-popover-meta">
                {stats.health.updated_at
                  ? formatRelativeTime(stats.health.updated_at)
                  : "Never checked"}
              </span>
            </div>

            <div className="health-vault-stats">
              <div className="health-stat-cell">
                <span className="health-stat-val">
                  {stats.totals.sessions.toLocaleString()}
                </span>
                <span className="health-stat-lbl">Sessions</span>
              </div>
              <div className="health-stat-cell">
                <span className="health-stat-val">
                  {formatCompactNumber(stats.totals.events)}
                </span>
                <span className="health-stat-lbl">Events</span>
              </div>
              <div className="health-stat-cell">
                <span className="health-stat-val">
                  {formatBytes(stats.totals.bytes)}
                </span>
                <span className="health-stat-lbl">Archive</span>
              </div>
            </div>

            <div className="health-agent-list">
              {Object.values(stats.health.agents).length > 0 ? (
                Object.values(stats.health.agents).map((ag) => {
                  const meta = getAgentMeta(ag.agent);
                  return (
                    <div key={ag.agent} className="health-agent-row">
                      <span className="health-agent-name">
                        <span
                          className="health-dot"
                          data-status={ag.status}
                          style={{ width: 6, height: 6 }}
                        />
                        <span>{meta.label}</span>
                      </span>
                      <span className="health-agent-nums">
                        {ag.collected}/{ag.discovered}
                        {ag.errors > 0 ? ` · ${ag.errors} err` : ""}
                      </span>
                    </div>
                  );
                })
              ) : (
                <div style={{ fontSize: 12, color: "var(--ink-muted)" }}>
                  No agent health snapshot recorded yet. Click Collect to scan.
                </div>
              )}
            </div>

            {stats.health.alerts.length > 0 && (
              <div className="health-alerts">
                {stats.health.alerts.slice(0, 5).map((alert, idx) => (
                  <div
                    key={`${alert.code}-${idx}`}
                    className="health-alert-item"
                    data-severity={alert.severity}
                  >
                    <strong>{alert.agent}:</strong> {alert.message}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Controls */}
      <div className="sidebar-controls">
        {/* Search */}
        <div className="search-box">
          <Search size={14} className="search-box-icon" />
          <input
            ref={searchInputRef}
            type="search"
            className="search-input"
            value={searchQuery}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder="Search sessions..."
            aria-label="Search sessions"
          />
          <div className="search-box-right">
            {loading && items.length > 0 && (
              <Loader2
                size={13}
                className="spin"
                style={{ color: "var(--ink-muted)" }}
                aria-label="Searching"
              />
            )}
            {searchQuery ? (
              <button
                type="button"
                className="search-clear-btn"
                onClick={() => onSearchChange("")}
                aria-label="Clear search"
              >
                <X size={13} />
              </button>
            ) : (
              <button
                type="button"
                className="kbd-cap"
                onClick={onOpenPalette}
                title="Open Quick Switcher (⌘K)"
              >
                ⌘K
              </button>
            )}
          </div>
        </div>

        {/* 8-Agent & Starred Filter Pills */}
        <div className="agent-filter-strip" role="group" aria-label="Filter by agent or starred">
          <button
            type="button"
            className={
              selectedAgents.length === 0
                ? "agent-filter-pill active"
                : "agent-filter-pill"
            }
            onClick={onResetAgents}
          >
            <span>All</span>
            <span className="pill-count">{totalBadgeCount}</span>
          </button>

          <button
            type="button"
            className={
              starredOnly
                ? "agent-filter-pill star-filter-pill active"
                : "agent-filter-pill star-filter-pill"
            }
            onClick={onToggleStarredOnly}
            aria-pressed={starredOnly}
            title={
              starredOnly
                ? "Showing starred sessions only (click to show all)"
                : "Filter to starred sessions (composable with agent/project/search)"
            }
          >
            <Star
              size={11}
              className="star-filter-icon"
              fill={starredOnly || starredBadgeCount > 0 ? "currentColor" : "none"}
            />
            <span className="pill-count">{starredBadgeCount}</span>
          </button>

          {agentPills.map(({ id, meta, count }) => {
            const isActive = selectedAgents.includes(id);
            return (
              <button
                key={id}
                type="button"
                className={
                  isActive ? "agent-filter-pill active" : "agent-filter-pill"
                }
                onClick={(e) => onToggleAgent(id, e.metaKey || e.shiftKey)}
                title={`${meta.label} (${count}) — Shift/⌘-click to multi-select`}
              >
                <span
                  className="agent-dot"
                  style={{
                    backgroundColor: isActive ? "currentColor" : meta.colorVar,
                    width: 6,
                    height: 6,
                  }}
                />
                <span>{meta.shortTag}</span>
                <span className="pill-count">{count}</span>
              </button>
            );
          })}
        </div>

        {/* Project & Month Filters */}
        <div className="filter-select-row">
          <select
            className="compact-select"
            value={selectedProject}
            onChange={(e) => onProjectChange(e.target.value)}
            aria-label="Filter by project"
            title="Filter by project"
          >
            <option value="">All projects</option>
            {(stats?.by_project ?? []).map((p) => {
              const formatted = formatProjectName(p.project_id);
              const cnt = includeSubagents ? p.sessions : p.main_sessions;
              return (
                <option key={p.project_id} value={p.project_id}>
                  {formatted.short} ({cnt})
                </option>
              );
            })}
          </select>

          <select
            className="compact-select mono"
            value={selectedMonth}
            onChange={(e) => onMonthChange(e.target.value)}
            aria-label="Filter by month"
            title="Filter by month"
          >
            <option value="">Month</option>
            {(stats?.months ?? []).map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        </div>

        {/* Tag Filter Strip (only rendered when vault has tagged sessions) */}
        {visibleTags.length > 0 && (
          <div className="sidebar-tag-strip" role="group" aria-label="Filter by tag">
            {visibleTags.slice(0, 12).map((t) => {
              const isActive = selectedTag === t.tag;
              return (
                <button
                  key={t.tag}
                  type="button"
                  className={
                    isActive
                      ? "sidebar-tag-pill active"
                      : "sidebar-tag-pill"
                  }
                  onClick={() => onTagChange(isActive ? "" : t.tag)}
                  aria-pressed={isActive}
                  title={
                    isActive
                      ? `Clear #${t.tag} filter`
                      : `Filter by #${t.tag} (${t.count})`
                  }
                >
                  <Hash size={10} />
                  <span>{t.tag}</span>
                  <span className="pill-count">{t.count}</span>
                </button>
              );
            })}
          </div>
        )}

        {/* Sort (Recent / Turns) + Grouping (Date / Project) */}
        <div className="sidebar-view-row">
          <div className="group-seg" role="group" aria-label="Sort sessions by">
            <button
              type="button"
              className={
                sortBy === "recent" ? "group-seg-btn active" : "group-seg-btn"
              }
              onClick={() => onSortByChange("recent")}
              title="Sort by most recently updated"
            >
              <Clock size={11} />
              <span>Recent</span>
            </button>
            <button
              type="button"
              className={
                sortBy === "turns" ? "group-seg-btn active" : "group-seg-btn"
              }
              onClick={() => onSortByChange("turns")}
              title="Sort by most dialogue turns first"
            >
              <MessageSquare size={11} />
              <span>Turns</span>
            </button>
          </div>

          <div className="group-seg" role="group" aria-label="Group sessions by">
            <button
              type="button"
              className={
                groupBy === "date" ? "group-seg-btn active" : "group-seg-btn"
              }
              onClick={() => onGroupByChange("date")}
              title={
                sortBy === "turns"
                  ? "Flat list sorted by most turns"
                  : "Group by date"
              }
            >
              <Calendar size={11} />
              <span>Date</span>
            </button>
            <button
              type="button"
              className={
                groupBy === "project" ? "group-seg-btn active" : "group-seg-btn"
              }
              onClick={() => onGroupByChange("project")}
              title="Group by project"
            >
              <FolderGit2 size={11} />
              <span>Project</span>
            </button>
          </div>
        </div>

        {/* Subagent Visibility + Quick Reset */}
        <div className="sidebar-toggle-row">
          <button
            type="button"
            role="switch"
            aria-checked={includeSubagents}
            className="subagent-switch"
            onClick={() => onIncludeSubagentsChange(!includeSubagents)}
          >
            <span className="switch-track" data-on={String(includeSubagents)}>
              <span className="switch-thumb" />
            </span>
            <span>
              Subagents
              {stats && (
                <span className="mono" style={{ marginLeft: 4, opacity: 0.7 }}>
                  ({stats.totals.subagents})
                </span>
              )}
            </span>
          </button>

          {hasFilters && (
            <button
              type="button"
              className="sidebar-reset-link"
              onClick={onResetAllFilters}
            >
              Reset
            </button>
          )}
        </div>
      </div>

      {/* Session List */}
      <div
        className={
          loading && items.length > 0
            ? "session-list-scroll is-loading"
            : "session-list-scroll"
        }
      >
        {loading && items.length === 0 ? (
          <div style={{ padding: "12px 14px", display: "flex", flexDirection: "column", gap: 10 }}>
            {[0, 1, 2, 3, 4, 5].map((n) => (
              <div key={n} style={{ display: "flex", flexDirection: "column", gap: 6, padding: "6px 0" }}>
                <div className="skeleton-line" style={{ width: "48%", height: 10 }} />
                <div className="skeleton-line" style={{ width: "92%", height: 13 }} />
                <div className="skeleton-line" style={{ width: "36%", height: 10 }} />
              </div>
            ))}
          </div>
        ) : items.length === 0 ? (
          <div className="sidebar-empty">
            <div>No matching sessions</div>
            {hasFilters && (
              <button
                type="button"
                className="sidebar-empty-reset"
                onClick={onResetAllFilters}
              >
                Reset filters
              </button>
            )}
          </div>
        ) : (
          <>
            {showPinnedSection && (
              <div className="starred-section">
                <button
                  type="button"
                  className="starred-section-header"
                  onClick={handleToggleStarredSection}
                  aria-expanded={starredSectionOpen}
                >
                  <span className="starred-section-title">
                    {starredSectionOpen ? (
                      <ChevronDown size={12} />
                    ) : (
                      <ChevronRight size={12} />
                    )}
                    <Star
                      size={11}
                      fill="currentColor"
                      className="starred-section-star"
                    />
                    <span>Starred</span>
                  </span>
                  <span className="mono starred-section-count">
                    {pinnedStarred.length}
                  </span>
                </button>

                {starredSectionOpen && (
                  <div className="starred-section-list">
                    {pinnedStarred.map((item) => (
                      <SessionRow
                        key={`pinned-${item.id}`}
                        item={item}
                        isSelected={item.id === activeSessionId}
                        searchQuery=""
                        emphasizeTurns={sortBy === "turns"}
                        showSnippets={false}
                        onSelect={onSelectSession}
                        onToggleStar={onToggleStar}
                        onRequestDelete={onRequestDelete}
                      />
                    ))}
                  </div>
                )}
              </div>
            )}

            {groupedItems.map(([groupLabel, groupRows]) => (
              <div key={groupLabel}>
                <div className="session-group-label">
                  <span>{groupLabel}</span>
                  <span className="mono" style={{ fontWeight: 500, opacity: 0.75 }}>
                    {groupRows.length}
                  </span>
                </div>

                {groupRows.map((item) => (
                  <SessionRow
                    key={item.id}
                    item={item}
                    isSelected={item.id === activeSessionId}
                    searchQuery={searchQuery}
                    emphasizeTurns={sortBy === "turns"}
                    showSnippets={true}
                    onSelect={onSelectSession}
                    onToggleStar={onToggleStar}
                    onRequestDelete={onRequestDelete}
                  />
                ))}
              </div>
            ))}

            {items.length < total && (
              <div className="load-more-wrap">
                <button
                  type="button"
                  className="load-more-btn"
                  onClick={onLoadMore}
                  disabled={loadingMore}
                >
                  {loadingMore
                    ? "Loading..."
                    : `Load more (${items.length} of ${total.toLocaleString()})`}
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </aside>
  );
};
