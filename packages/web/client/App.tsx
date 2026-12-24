import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Archive,
  ArrowUpLeft,
  ChevronDown,
  ChevronRight,
  Copy,
  GitBranch,
  GitFork,
  RefreshCw,
  X,
} from "lucide-react";
import type {
  ManifestEntry,
  SessionDetailResponse,
  SessionListItem,
  StatsResponse,
  SubagentRefEvent,
} from "./lib/types";
import {
  ApiError,
  clearSessionCaches,
  deleteSessionById,
  evictCachedSessions,
  fetchSessionDetail,
  fetchSessionExportText,
  fetchSessions,
  fetchStats,
  getCachedSession,
  patchCachedSessionStar,
  readUrlState,
  setSessionStarred,
  triggerCollect,
  writeUrlState,
} from "./lib/api";
import { buildConversationModel } from "./lib/conversation";
import {
  formatCount,
  formatProjectName,
  formatSessionTitle,
  formatTimeSpan,
} from "./lib/format";
import { useTheme } from "./hooks/useTheme";
import { useKeyboardShortcuts } from "./hooks/useKeyboardShortcuts";
import {
  Sidebar,
  type GroupByMode,
  type SortByMode,
} from "./components/Sidebar";
import { SessionHeader } from "./components/SessionHeader";
import {
  DeleteConfirmModal,
  type DeleteTargetInfo,
} from "./components/DeleteConfirmModal";
import {
  InspectorDrawer,
  type SubagentStackFrame,
} from "./components/InspectorDrawer";
import { CommandPalette } from "./components/CommandPalette";
import { ToastStack, type ToastMessage } from "./components/Toast";
import { ConversationStream } from "./components/conversation/ConversationStream";

const PAGE_LIMIT = 50;

function isCompactViewport(): boolean {
  return typeof window !== "undefined" && window.innerWidth < 960;
}

function isWideViewport(): boolean {
  return typeof window !== "undefined" && window.innerWidth >= 1320;
}

export const App: React.FC = () => {
  const { theme, toggleTheme } = useTheme();

  // Initial URL deep-link state
  const initialUrl = useMemo(() => readUrlState(), []);

  // Vault stats & session list state
  const [stats, setStats] = useState<StatsResponse | null>(null);
  const [sessions, setSessions] = useState<SessionListItem[]>([]);
  const [pinnedStarred, setPinnedStarred] = useState<SessionListItem[]>([]);
  const [sessionsTotal, setSessionsTotal] = useState(0);
  const [listLoading, setListLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);

  // Filters
  const [searchQuery, setSearchQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [selectedAgents, setSelectedAgents] = useState<string[]>([]);
  const [starredOnly, setStarredOnly] = useState(false);
  const [selectedProject, setSelectedProject] = useState("");
  const [selectedMonth, setSelectedMonth] = useState("");
  const [includeSubagents, setIncludeSubagents] = useState(false);
  const [groupBy, setGroupBy] = useState<GroupByMode>("date");
  const [sortBy, setSortBy] = useState<SortByMode>("recent");

  // Active session & profile
  const [activeSessionId, setActiveSessionId] = useState<string | null>(
    initialUrl.sessionId,
  );
  const [profile, setProfile] = useState<string>(initialUrl.profile);
  const [sessionDetail, setSessionDetail] =
    useState<SessionDetailResponse | null>(null);
  const [sessionLoading, setSessionLoading] = useState(false);
  const [profileLoading, setProfileLoading] = useState(false);
  const [sessionError, setSessionError] = useState<string | null>(null);

  // Layout chrome & drawers
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(
    isCompactViewport,
  );
  const [inspectorOpen, setInspectorOpen] = useState<boolean>(isWideViewport);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [subagentStack, setSubagentStack] = useState<SubagentStackFrame[]>(() =>
    initialUrl.subId ? [{ childId: initialUrl.subId }] : [],
  );

  // Conversation display controls
  const [globalExpandAlt, setGlobalExpandAlt] = useState<boolean | undefined>(
    undefined,
  );
  const [jumpTarget, setJumpTarget] = useState<{
    turnIndex: number;
    nonce: number;
  } | null>(null);

  // Action feedback states
  const [collecting, setCollecting] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<DeleteTargetInfo | null>(
    null,
  );
  const [deleting, setDeleting] = useState(false);
  const [copiedPath, setCopiedPath] = useState(false);
  const [copyingMd, setCopyingMd] = useState(false);
  const [copiedMd, setCopiedMd] = useState(false);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const [driftExpanded, setDriftExpanded] = useState(false);
  const [dismissedAlertStamp, setDismissedAlertStamp] = useState<string | null>(
    null,
  );

  // Refresh nonces: refreshNonce reloads everything (after Sync/Collect);
  // metaNonce silently refreshes stats & pinned starred section (after Star/Delete)
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [metaNonce, setMetaNonce] = useState(0);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const canvasScrollRef = useRef<HTMLDivElement | null>(null);
  const toastCounter = useRef(1);
  const prevSessionIdRef = useRef<string | null>(null);
  const prevBgSyncRef = useRef<boolean>(false);
  const starringIdsRef = useRef<Set<string>>(new Set());
  const sessionsRef = useRef<SessionListItem[]>(sessions);
  sessionsRef.current = sessions;

  const pushToast = useCallback(
    (text: string, tone: ToastMessage["tone"] = "default") => {
      const id = toastCounter.current++;
      setToasts((prev) => [...prev.slice(-2), { id, text, tone }]);
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, 3600);
    },
    [],
  );

  const dismissToast = useCallback((id: number) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  // Debounce live search query
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQuery(searchQuery);
    }, 180);
    return () => window.clearTimeout(timer);
  }, [searchQuery]);

  // Fetch /api/stats
  useEffect(() => {
    const ctrl = new AbortController();
    void fetchStats(ctrl.signal)
      .then((res) => setStats(res))
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === "AbortError") return;
        pushToast("Failed to load vault stats", "error");
      });
    return () => ctrl.abort();
  }, [refreshNonce, metaNonce, pushToast]);

  // Poll /api/stats while server-side startup background sync is in progress,
  // then seamlessly refresh the session list + active view once it finishes.
  const serverSyncInProgress = Boolean(stats?.sync?.in_progress);
  useEffect(() => {
    if (!serverSyncInProgress) {
      if (prevBgSyncRef.current) {
        prevBgSyncRef.current = false;
        clearSessionCaches();
        setRefreshNonce((n) => n + 1);
        const added = stats?.sync?.last_collected ?? 0;
        const syncErr = stats?.sync?.last_error;
        if (syncErr) {
          pushToast(`Startup collect failed: ${syncErr}`, "error");
        } else if (added > 0) {
          pushToast(
            `Auto-collected ${added} updated session${added === 1 ? "" : "s"}`,
            "success",
          );
        }
      }
      return;
    }

    prevBgSyncRef.current = true;
    const timer = window.setInterval(() => {
      void fetchStats()
        .then((res) => setStats(res))
        .catch(() => {
          // ignore transient poll errors
        });
    }, 600);
    return () => window.clearInterval(timer);
  }, [
    serverSyncInProgress,
    stats?.sync?.last_collected,
    stats?.sync?.last_error,
    pushToast,
  ]);

  // Fetch /api/sessions whenever filters change
  useEffect(() => {
    const ctrl = new AbortController();
    setListLoading(true);

    void fetchSessions(
      {
        q: debouncedQuery,
        agent: selectedAgents,
        starred: starredOnly || undefined,
        project: selectedProject || undefined,
        month: selectedMonth || undefined,
        includeSubagents,
        sort: sortBy === "turns" ? "turns" : undefined,
        limit: PAGE_LIMIT,
        offset: 0,
      },
      ctrl.signal,
    )
      .then((res) => {
        setSessions(res.items);
        setSessionsTotal(res.total);
        setListLoading(false);

        // Auto-select newest session on initial launch if none selected via URL
        setActiveSessionId((prev) => {
          if (prev) return prev;
          return res.items[0]?.id ?? null;
        });
      })
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === "AbortError") return;
        setListLoading(false);
        pushToast("Failed to load sessions", "error");
      });

    return () => ctrl.abort();
  }, [
    debouncedQuery,
    selectedAgents,
    starredOnly,
    selectedProject,
    selectedMonth,
    includeSubagents,
    sortBy,
    refreshNonce,
    pushToast,
  ]);

  // Fetch pinned starred sessions for the collapsible ★ STARRED sidebar section
  useEffect(() => {
    if (starredOnly || debouncedQuery.trim().length > 0) {
      return;
    }
    const ctrl = new AbortController();
    void fetchSessions(
      {
        starred: true,
        agent: selectedAgents,
        project: selectedProject || undefined,
        month: selectedMonth || undefined,
        includeSubagents,
        sort: sortBy === "turns" ? "turns" : "recent",
        limit: 200,
        offset: 0,
      },
      ctrl.signal,
    )
      .then((res) => setPinnedStarred(res.items))
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === "AbortError") return;
      });
    return () => ctrl.abort();
  }, [
    selectedAgents,
    selectedProject,
    selectedMonth,
    includeSubagents,
    sortBy,
    starredOnly,
    debouncedQuery,
    refreshNonce,
    metaNonce,
  ]);

  // Load active session detail
  useEffect(() => {
    if (!activeSessionId) {
      setSessionDetail(null);
      setSessionLoading(false);
      setProfileLoading(false);
      setSessionError(null);
      return;
    }

    const ctrl = new AbortController();
    const isSameSession = prevSessionIdRef.current === activeSessionId;
    prevSessionIdRef.current = activeSessionId;

    const cached = getCachedSession(activeSessionId, profile);
    if (cached && refreshNonce === 0) {
      setSessionDetail(cached);
      setSessionLoading(false);
      setProfileLoading(false);
      setSessionError(null);
      if (!isSameSession && canvasScrollRef.current) {
        canvasScrollRef.current.scrollTop = 0;
      }
      return;
    }

    setSessionError(null);
    if (isSameSession && sessionDetail) {
      setProfileLoading(true);
    } else {
      setSessionLoading(true);
    }

    void fetchSessionDetail(activeSessionId, profile, {
      signal: ctrl.signal,
      force: refreshNonce > 0,
    })
      .then((res) => {
        setSessionDetail(res);
        setSessionLoading(false);
        setProfileLoading(false);
        setGlobalExpandAlt(undefined);
        if (!isSameSession && canvasScrollRef.current) {
          canvasScrollRef.current.scrollTop = 0;
        }
      })
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === "AbortError") return;
        setSessionLoading(false);
        setProfileLoading(false);
        setSessionError(
          err instanceof ApiError
            ? err.message
            : "Failed to load session transcript.",
        );
      });

    return () => ctrl.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSessionId, profile, refreshNonce]);

  // Sync URL query params (?session=<id>&profile=<p>&sub=<childId>)
  useEffect(() => {
    const topSub =
      subagentStack.length > 0
        ? subagentStack[subagentStack.length - 1]!.childId
        : null;
    writeUrlState(
      {
        sessionId: activeSessionId,
        profile,
        subId: topSub,
      },
      "replace",
    );
  }, [activeSessionId, profile, subagentStack]);

  // Listen to browser Back/Forward navigation
  useEffect(() => {
    const onPopState = () => {
      const next = readUrlState();
      setActiveSessionId(next.sessionId);
      setProfile(next.profile);
      setSubagentStack(next.subId ? [{ childId: next.subId }] : []);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  // Update document title to active session
  useEffect(() => {
    if (sessionDetail) {
      document.title = `${formatSessionTitle(sessionDetail.meta)} — xzctx`;
    } else {
      document.title = "xzctx — Session Archive";
    }
  }, [sessionDetail]);

  // Deterministic conversation choreography model
  const conversationModel = useMemo(
    () =>
      sessionDetail
        ? buildConversationModel(sessionDetail.events)
        : { turns: [], outline: [], altBranchCount: 0, totalEvents: 0 },
    [sessionDetail],
  );

  // Handlers
  const handleSelectSession = useCallback((id: string) => {
    setActiveSessionId(id);
    setSubagentStack([]);
    setGlobalExpandAlt(undefined);
    if (isCompactViewport()) {
      setSidebarCollapsed(true);
    }
  }, []);

  const handleLoadMore = useCallback(() => {
    if (loadingMore || sessions.length >= sessionsTotal) return;
    setLoadingMore(true);
    void fetchSessions({
      q: debouncedQuery,
      agent: selectedAgents,
      starred: starredOnly || undefined,
      project: selectedProject || undefined,
      month: selectedMonth || undefined,
      includeSubagents,
      sort: sortBy === "turns" ? "turns" : undefined,
      limit: PAGE_LIMIT,
      offset: sessions.length,
    })
      .then((res) => {
        setSessions((prev) => {
          const seen = new Set(prev.map((x) => x.id));
          const fresh = res.items.filter((x) => !seen.has(x.id));
          return [...prev, ...fresh];
        });
        setSessionsTotal(res.total);
        setLoadingMore(false);
      })
      .catch(() => {
        setLoadingMore(false);
        pushToast("Failed to load additional sessions", "error");
      });
  }, [
    loadingMore,
    sessions.length,
    sessionsTotal,
    debouncedQuery,
    selectedAgents,
    starredOnly,
    selectedProject,
    selectedMonth,
    includeSubagents,
    sortBy,
    pushToast,
  ]);

  const handleToggleAgent = useCallback((agent: string, multi: boolean) => {
    setSelectedAgents((prev) => {
      if (multi) {
        return prev.includes(agent)
          ? prev.filter((a) => a !== agent)
          : [...prev, agent];
      }
      if (prev.length === 1 && prev[0] === agent) return [];
      return [agent];
    });
  }, []);

  const handleResetAllFilters = useCallback(() => {
    setSearchQuery("");
    setDebouncedQuery("");
    setSelectedAgents([]);
    setStarredOnly(false);
    setSelectedProject("");
    setSelectedMonth("");
  }, []);

  const matchesActiveSidebarFilters = useCallback(
    (item: SessionListItem): boolean => {
      if (!includeSubagents && item.lineage?.relation === "spawn") return false;
      if (selectedAgents.length > 0 && !selectedAgents.includes(item.agent)) {
        return false;
      }
      if (selectedProject && item.project_id !== selectedProject) return false;
      if (selectedMonth) {
        const m = /^\d{4}-\d{2}/.test(item.updated_at)
          ? item.updated_at.slice(0, 7)
          : /^\d{4}-\d{2}/.test(item.created_at)
            ? item.created_at.slice(0, 7)
            : "";
        if (m !== selectedMonth && !item.updated_at.startsWith(selectedMonth)) {
          return false;
        }
      }
      return true;
    },
    [includeSubagents, selectedAgents, selectedProject, selectedMonth],
  );

  const handleToggleStar = useCallback(
    (id: string, currentlyStarred: boolean, itemHint?: SessionListItem) => {
      if (starringIdsRef.current.has(id)) return;
      starringIdsRef.current.add(id);
      const wantStarred = !currentlyStarred;
      void setSessionStarred(id, wantStarred)
        .then((res) => {
          patchCachedSessionStar(res.id, res.starred, res.starred_at);
          setSessionDetail((prev) =>
            prev && prev.meta.id === res.id
              ? {
                  ...prev,
                  starred: res.starred,
                  ...(res.starred && res.starred_at
                    ? { starred_at: res.starred_at }
                    : { starred_at: undefined }),
                }
              : prev,
          );
          const hintMatchesFilters = Boolean(
            itemHint && matchesActiveSidebarFilters(itemHint),
          );
          const hasSearch = debouncedQuery.trim().length > 0;
          const wasInSessions = sessionsRef.current.some((s) => s.id === res.id);
          const shouldInsert = Boolean(
            starredOnly &&
              res.starred &&
              !wasInSessions &&
              !hasSearch &&
              itemHint &&
              hintMatchesFilters,
          );
          const shouldDecrementTotal = Boolean(
            starredOnly &&
              !res.starred &&
              (wasInSessions || (hintMatchesFilters && !hasSearch)),
          );

          setSessions((prev) => {
            if (starredOnly && !res.starred) {
              return prev.filter((s) => s.id !== res.id);
            }
            const exists = prev.some((s) => s.id === res.id);
            if (shouldInsert && !exists && itemHint) {
              const next = [
                { ...itemHint, starred: true, starred_at: res.starred_at },
                ...prev,
              ];
              return sortBy === "turns"
                ? next.sort(
                    (a, b) =>
                      b.stats.turns - a.stats.turns ||
                      b.updated_at.localeCompare(a.updated_at),
                  )
                : next.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
            }
            return prev.map((s) =>
              s.id === res.id
                ? {
                    ...s,
                    starred: res.starred,
                    ...(res.starred && res.starred_at
                      ? { starred_at: res.starred_at }
                      : { starred_at: undefined }),
                  }
                : s,
            );
          });

          if (shouldDecrementTotal) {
            setSessionsTotal((n) => Math.max(0, n - 1));
          } else if (shouldInsert) {
            setSessionsTotal((n) => n + 1);
          }

          setPinnedStarred((prev) => {
            if (!res.starred) {
              return prev.filter((s) => s.id !== res.id);
            }
            const exists = prev.some((s) => s.id === res.id);
            if (exists) {
              return prev.map((s) =>
                s.id === res.id
                  ? { ...s, starred: true, starred_at: res.starred_at }
                  : s,
              );
            }
            if (itemHint && hintMatchesFilters) {
              return [
                { ...itemHint, starred: true, starred_at: res.starred_at },
                ...prev,
              ];
            }
            return prev;
          });
          setMetaNonce((n) => n + 1);
          pushToast(
            res.starred ? "Starred session" : "Removed star",
            "success",
          );
        })
        .catch((err: unknown) => {
          pushToast(
            err instanceof Error ? err.message : "Could not update star",
            "error",
          );
        })
        .finally(() => {
          starringIdsRef.current.delete(id);
        });
    },
    [starredOnly, debouncedQuery, sortBy, matchesActiveSidebarFilters, pushToast],
  );

  const handleToggleStarFromSidebar = useCallback(
    (item: SessionListItem) => {
      handleToggleStar(item.id, item.starred, item);
    },
    [handleToggleStar],
  );

  const handleToggleStarActive = useCallback(() => {
    if (!sessionDetail) return;
    const match = sessions.find((s) => s.id === sessionDetail.meta.id);
    const spawnedSubagentCount = sessionDetail.children.filter(
      (c) =>
        c.lineage?.relation !== "fork" && c.lineage?.relation !== "continue",
    ).length;
    handleToggleStar(
      sessionDetail.meta.id,
      sessionDetail.starred,
      match ?? {
        ...sessionDetail.entry,
        subagent_count: spawnedSubagentCount,
        starred: sessionDetail.starred,
        starred_at: sessionDetail.starred_at,
      },
    );
  }, [sessionDetail, sessions, handleToggleStar]);

  const handleRequestDeleteFromSidebar = useCallback(
    (item: SessionListItem) => {
      setDeleteTarget({
        id: item.id,
        agent: item.agent,
        title: formatSessionTitle(item),
        projectId: item.project_id,
        turns: item.stats.turns,
        subagentCount: item.subagent_count,
      });
    },
    [],
  );

  const handleRequestDeleteActive = useCallback(() => {
    if (!sessionDetail) return;
    const spawnedSubagentCount = sessionDetail.children.filter(
      (c) =>
        c.lineage?.relation !== "fork" && c.lineage?.relation !== "continue",
    ).length;
    setDeleteTarget({
      id: sessionDetail.meta.id,
      agent: sessionDetail.meta.agent,
      title: formatSessionTitle(sessionDetail.meta),
      projectId: sessionDetail.meta.project_id,
      turns: sessionDetail.meta.stats.turns,
      subagentCount: spawnedSubagentCount,
    });
  }, [sessionDetail]);

  const handleConfirmDelete = useCallback(() => {
    if (!deleteTarget || deleting) return;
    const targetId = deleteTarget.id;
    setDeleting(true);

    void deleteSessionById(targetId)
      .then((res) => {
        const deletedSet = new Set(res.deleted_ids);
        evictCachedSessions(deletedSet);

        // Track surviving parents whose direct subagents were deleted so sidebar chips stay accurate
        const deletedChildrenByParent = new Map<string, number>();
        for (const t of res.tombstones) {
          if (t.parent_id && !deletedSet.has(t.parent_id)) {
            deletedChildrenByParent.set(
              t.parent_id,
              (deletedChildrenByParent.get(t.parent_id) ?? 0) + 1,
            );
          }
        }
        const patchParentSubCount = (item: SessionListItem): SessionListItem => {
          const dec = deletedChildrenByParent.get(item.id);
          if (!dec) return item;
          return {
            ...item,
            subagent_count: Math.max(0, item.subagent_count - dec),
          };
        };

        // Compute auto-advance target before filtering `sessions`
        const remainingSessions = sessions
          .filter((s) => !deletedSet.has(s.id))
          .map(patchParentSubCount);
        const removedFromVisible = sessions.length - remainingSessions.length;

        if (activeSessionId && deletedSet.has(activeSessionId)) {
          const prevIdx = sessions.findIndex((s) => s.id === activeSessionId);
          const nextItem =
            prevIdx >= 0
              ? remainingSessions[
                  Math.min(prevIdx, remainingSessions.length - 1)
                ]
              : remainingSessions[0];
          setActiveSessionId(nextItem?.id ?? null);
          setSubagentStack([]);
        } else {
          setSubagentStack((prev) =>
            prev.filter((frame) => !deletedSet.has(frame.childId)),
          );
          setSessionDetail((prev) =>
            prev && prev.children.some((c) => deletedSet.has(c.id))
              ? {
                  ...prev,
                  children: prev.children.filter((c) => !deletedSet.has(c.id)),
                }
              : prev,
          );
        }

        setSessions(remainingSessions);
        const removedFromPinned = pinnedStarred.filter((s) =>
          deletedSet.has(s.id),
        ).length;
        const totalDecrement =
          removedFromVisible > 0
            ? removedFromVisible
            : removedFromPinned > 0
              ? removedFromPinned
              : 0;
        if (totalDecrement > 0) {
          setSessionsTotal((n) => Math.max(0, n - totalDecrement));
        }
        setPinnedStarred((prev) =>
          prev.filter((s) => !deletedSet.has(s.id)).map(patchParentSubCount),
        );
        setDeleteTarget(null);
        setDeleting(false);
        setMetaNonce((n) => n + 1);

        const shortId = res.id.replace(/^ses_/, "").slice(0, 8);
        const subNote =
          res.deleted_count > 1
            ? ` (+${res.deleted_count - 1} subagent)`
            : "";
        pushToast(
          `Deleted session${subNote} · Restore: xzctx restore ${shortId}`,
          "success",
        );
      })
      .catch((err: unknown) => {
        setDeleting(false);
        pushToast(
          err instanceof Error ? err.message : "Failed to delete session",
          "error",
        );
      });
  }, [deleteTarget, deleting, sessions, pinnedStarred, activeSessionId, pushToast]);

  const handleCollect = useCallback(() => {
    if (collecting) return;
    setCollecting(true);
    void triggerCollect()
      .then((report) => {
        setCollecting(false);
        clearSessionCaches();
        setRefreshNonce((n) => n + 1);
        const collected = report.totals.collected;
        const errors = report.totals.errors;
        if (collected > 0) {
          pushToast(
            `Collected ${collected} session${collected === 1 ? "" : "s"}${errors > 0 ? ` (${errors} errors)` : ""}`,
            "success",
          );
        } else {
          pushToast(
            errors > 0
              ? `Collect finished with ${errors} error${errors === 1 ? "" : "s"}`
              : "Vault is already up to date",
            errors > 0 ? "error" : "success",
          );
        }
      })
      .catch((err: unknown) => {
        setCollecting(false);
        if (err instanceof ApiError && err.inProgress) {
          pushToast("Collection already in progress", "default");
        } else {
          pushToast(
            err instanceof Error ? err.message : "Collection failed",
            "error",
          );
        }
      });
  }, [collecting, pushToast]);

  const handleCopyPathText = useCallback(
    (absPath: string, label = "session") => {
      void navigator.clipboard
        .writeText(absPath)
        .then(() => {
          pushToast(`Copied ${label} path: ${absPath}`, "success");
        })
        .catch(() => {
          pushToast("Could not copy path to clipboard", "error");
        });
    },
    [pushToast],
  );

  const handleCopyActivePath = useCallback(() => {
    if (!sessionDetail) return;
    void navigator.clipboard
      .writeText(sessionDetail.abs_path)
      .then(() => {
        setCopiedPath(true);
        pushToast(`Copied path: ${sessionDetail.abs_path}`, "success");
        window.setTimeout(() => setCopiedPath(false), 1800);
      })
      .catch(() => {
        pushToast("Could not copy path to clipboard", "error");
      });
  }, [sessionDetail, pushToast]);

  const handleCopyMarkdown = useCallback(() => {
    if (!sessionDetail || copyingMd) return;
    setCopyingMd(true);
    void fetchSessionExportText(sessionDetail.meta.id, "md", profile)
      .then((md) => navigator.clipboard.writeText(md))
      .then(() => {
        setCopyingMd(false);
        setCopiedMd(true);
        pushToast("Copied session Markdown to clipboard", "success");
        window.setTimeout(() => setCopiedMd(false), 1800);
      })
      .catch(() => {
        setCopyingMd(false);
        pushToast("Could not copy Markdown", "error");
      });
  }, [sessionDetail, profile, copyingMd, pushToast]);

  const handleOpenSubagentFromCanvas = useCallback(
    (ref: SubagentRefEvent, childEntry?: ManifestEntry) => {
      setSubagentStack([{ childId: ref.child_id, refEvent: ref, childEntry }]);
    },
    [],
  );

  const handleOpenSubagentFromInspector = useCallback((child: ManifestEntry) => {
    setSubagentStack([{ childId: child.id, childEntry: child }]);
  }, []);

  const handlePushNestedSubagent = useCallback(
    (ref: SubagentRefEvent, childEntry?: ManifestEntry) => {
      setSubagentStack((prev) => [
        ...prev,
        { childId: ref.child_id, refEvent: ref, childEntry },
      ]);
    },
    [],
  );

  const handlePopSubagent = useCallback(() => {
    setSubagentStack((prev) => prev.slice(0, -1));
  }, []);

  const handleJumpSubagentCrumb = useCallback((idx: number) => {
    setSubagentStack((prev) => prev.slice(0, idx + 1));
  }, []);

  const handleCloseSubagent = useCallback(() => {
    setSubagentStack([]);
  }, []);

  const handlePromoteSubagentToMain = useCallback((childId: string) => {
    setSubagentStack([]);
    setActiveSessionId(childId);
  }, []);

  const handleJumpToTurn = useCallback((turnIndex: number) => {
    setJumpTarget({ turnIndex, nonce: Date.now() });
  }, []);

  const handleStepSession = useCallback(
    (delta: 1 | -1) => {
      if (sessions.length === 0) return;
      const idx = sessions.findIndex((s) => s.id === activeSessionId);
      const nextIdx =
        idx < 0
          ? 0
          : Math.max(0, Math.min(sessions.length - 1, idx + delta));
      const target = sessions[nextIdx];
      if (target && target.id !== activeSessionId) {
        handleSelectSession(target.id);
      }
    },
    [sessions, activeSessionId, handleSelectSession],
  );

  // Layered Escape & Workbench Keyboard Shortcuts
  const shortcuts = useMemo(
    () => ({
      onOpenPalette: () => {
        if (!deleteTarget) setPaletteOpen((v) => !v);
      },
      onFocusSearch: () => {
        if (deleteTarget || paletteOpen) return;
        if (sidebarCollapsed) setSidebarCollapsed(false);
        window.setTimeout(() => searchInputRef.current?.focus(), 30);
      },
      onToggleSidebar: () => {
        if (!deleteTarget && !paletteOpen) setSidebarCollapsed((v) => !v);
      },
      onToggleInspector: () => {
        if (deleteTarget || paletteOpen) return;
        if (subagentStack.length > 0) {
          setSubagentStack([]);
        } else {
          setInspectorOpen((v) => !v);
        }
      },
      onNextSession: () => {
        if (!paletteOpen && !deleteTarget) handleStepSession(1);
      },
      onPrevSession: () => {
        if (!paletteOpen && !deleteTarget) handleStepSession(-1);
      },
      onEscape: () => {
        if (deleteTarget) {
          if (!deleting) setDeleteTarget(null);
        } else if (paletteOpen) {
          setPaletteOpen(false);
        } else if (subagentStack.length > 0) {
          setSubagentStack([]);
        } else if (
          document.activeElement === searchInputRef.current &&
          searchInputRef.current
        ) {
          searchInputRef.current.blur();
        }
      },
      onCopyMarkdown: () => {
        if (!deleteTarget && !paletteOpen) handleCopyMarkdown();
      },
      onCopyPath: () => {
        if (!deleteTarget && !paletteOpen) handleCopyActivePath();
      },
      onToggleStar: () => {
        if (!paletteOpen && !deleteTarget) {
          handleToggleStarActive();
        }
      },
    }),
    [
      paletteOpen,
      deleteTarget,
      deleting,
      subagentStack.length,
      sidebarCollapsed,
      handleCopyMarkdown,
      handleCopyActivePath,
      handleToggleStarActive,
      handleStepSession,
    ],
  );

  useKeyboardShortcuts(shortcuts);

  const heroProject = sessionDetail
    ? formatProjectName(sessionDetail.meta.project_id)
    : null;

  return (
    <div
      className={
        sidebarCollapsed ? "app-shell sidebar-collapsed" : "app-shell"
      }
    >
      {/* Mobile sidebar backdrop */}
      {!sidebarCollapsed && (
        <div
          className="mobile-sidebar-scrim"
          onClick={() => setSidebarCollapsed(true)}
          aria-hidden="true"
        />
      )}

      {/* Zone 1: Left Session Navigator Sidebar */}
      <Sidebar
        stats={stats}
        items={sessions}
        pinnedStarred={pinnedStarred}
        total={sessionsTotal}
        loading={listLoading}
        loadingMore={loadingMore}
        activeSessionId={activeSessionId}
        searchQuery={searchQuery}
        selectedAgents={selectedAgents}
        starredOnly={starredOnly}
        selectedProject={selectedProject}
        selectedMonth={selectedMonth}
        includeSubagents={includeSubagents}
        groupBy={groupBy}
        sortBy={sortBy}
        collecting={collecting || serverSyncInProgress}
        searchInputRef={searchInputRef}
        onSearchChange={setSearchQuery}
        onOpenPalette={() => setPaletteOpen(true)}
        onToggleAgent={handleToggleAgent}
        onResetAgents={() => setSelectedAgents([])}
        onToggleStarredOnly={() => setStarredOnly((v) => !v)}
        onProjectChange={setSelectedProject}
        onMonthChange={setSelectedMonth}
        onIncludeSubagentsChange={setIncludeSubagents}
        onGroupByChange={setGroupBy}
        onSortByChange={setSortBy}
        onSelectSession={handleSelectSession}
        onToggleStar={handleToggleStarFromSidebar}
        onRequestDelete={handleRequestDeleteFromSidebar}
        onLoadMore={handleLoadMore}
        onCollect={handleCollect}
        onResetAllFilters={handleResetAllFilters}
      />

      {/* Zone 2: Center Conversation Canvas */}
      <main className="canvas-zone">
        <SessionHeader
          session={sessionDetail}
          profile={profile}
          availableProfiles={stats?.profiles ?? ["default", "slim", "dialogue"]}
          profileLoading={profileLoading}
          sidebarCollapsed={sidebarCollapsed}
          inspectorOpen={inspectorOpen || subagentStack.length > 0}
          theme={theme}
          copiedPath={copiedPath}
          copiedMarkdown={copiedMd}
          copyingMarkdown={copyingMd}
          onToggleSidebar={() => setSidebarCollapsed((v) => !v)}
          onProfileChange={setProfile}
          onToggleStar={handleToggleStarActive}
          onRequestDelete={handleRequestDeleteActive}
          onCopyPath={handleCopyActivePath}
          onCopyMarkdown={handleCopyMarkdown}
          onToggleInspector={() => {
            if (subagentStack.length > 0) {
              setSubagentStack([]);
            } else {
              setInspectorOpen((v) => !v);
            }
          }}
          onToggleTheme={toggleTheme}
        />

        {/* Schema Drift Banner — invisible when healthy, prominent on warn/error */}
        {stats &&
          stats.health.alerts_count > 0 &&
          dismissedAlertStamp !== (stats.health.updated_at ?? "alert") && (() => {
            const alertAgents = Array.from(
              new Set(stats.health.alerts.map((a) => a.agent)),
            );
            const isError = stats.health.error_count > 0;
            return (
              <div
                className="drift-banner"
                data-severity={isError ? "error" : "warn"}
                role="alert"
              >
                <div className="drift-banner-bar">
                  <div className="drift-banner-main">
                    <AlertTriangle size={15} className="drift-banner-icon" />
                    <span className="drift-banner-title">
                      Schema drift detected
                    </span>
                    <span className="drift-banner-summary">
                      {stats.health.alerts_count}{" "}
                      {stats.health.alerts_count === 1 ? "alert" : "alerts"} on{" "}
                      <strong>{alertAgents.join(", ")}</strong> — upstream
                      session format may have changed
                    </span>
                  </div>

                  <div className="drift-banner-actions">
                    <button
                      type="button"
                      className="drift-banner-btn"
                      onClick={() => setDriftExpanded((v) => !v)}
                      aria-expanded={driftExpanded}
                    >
                      {driftExpanded ? (
                        <ChevronDown size={13} />
                      ) : (
                        <ChevronRight size={13} />
                      )}
                      <span>{driftExpanded ? "Hide details" : "Details"}</span>
                    </button>
                    <button
                      type="button"
                      className="drift-banner-btn"
                      onClick={handleCollect}
                      disabled={collecting || serverSyncInProgress}
                      title="Re-run incremental collection & schema check"
                    >
                      <RefreshCw
                        size={12}
                        className={
                          collecting || serverSyncInProgress ? "spin" : undefined
                        }
                      />
                      <span>Re-collect</span>
                    </button>
                    <button
                      type="button"
                      className="drift-banner-close"
                      onClick={() =>
                        setDismissedAlertStamp(
                          stats.health.updated_at ?? "alert",
                        )
                      }
                      title="Dismiss until next collect"
                      aria-label="Dismiss schema drift alert"
                    >
                      <X size={14} />
                    </button>
                  </div>
                </div>

                {driftExpanded && (
                  <div className="drift-banner-list">
                    {stats.health.alerts.map((a, idx) => (
                      <div
                        key={`${a.agent}-${a.code}-${idx}`}
                        className="drift-alert-row"
                        data-severity={a.severity}
                      >
                        <div className="drift-alert-head">
                          <span className="drift-alert-sev">
                            {a.severity.toUpperCase()}
                          </span>
                          <span className="drift-alert-agent">{a.agent}</span>
                          <code className="drift-alert-code">{a.code}</code>
                        </div>
                        <div className="drift-alert-msg">{a.message}</div>
                        {a.sample_path && (
                          <div className="drift-alert-sample">
                            <span className="mono">{a.sample_path}</span>
                            <button
                              type="button"
                              className="drift-sample-copy"
                              onClick={() =>
                                handleCopyPathText(a.sample_path!, "sample")
                              }
                              title="Copy sample file path"
                            >
                              <Copy size={11} />
                            </button>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })()}

        <div className="canvas-scroll" ref={canvasScrollRef}>
          <div className="reading-column">
            {sessionLoading ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
                <div style={{ display: "flex", flexDirection: "column", gap: 10, paddingBottom: 18, borderBottom: "1px solid var(--border-subtle)" }}>
                  <div className="skeleton-line" style={{ width: "68%", height: 22 }} />
                  <div className="skeleton-line" style={{ width: "44%", height: 12 }} />
                </div>
                <div className="skeleton-card" />
                <div className="skeleton-line" style={{ width: "92%" }} />
                <div className="skeleton-line" style={{ width: "84%" }} />
                <div className="skeleton-line" style={{ width: "64%" }} />
                <div className="skeleton-card" style={{ height: 72, marginTop: 12 }} />
              </div>
            ) : sessionError ? (
              <div className="empty-canvas">
                <Archive size={28} style={{ color: "var(--ink-faint)" }} />
                <h1 className="empty-display-title">Unable to open session</h1>
                <p className="empty-subtitle">{sessionError}</p>
                <button
                  type="button"
                  className="primary-btn"
                  onClick={() => setRefreshNonce((n) => n + 1)}
                >
                  <RefreshCw size={14} />
                  <span>Retry</span>
                </button>
              </div>
            ) : !sessionDetail ? (
              <div className="empty-canvas">
                <Archive size={30} style={{ color: "var(--ink-faint)" }} />
                <h1 className="empty-display-title">
                  {stats && stats.totals.sessions === 0
                    ? "Your session archive is empty"
                    : "Select a session to read"}
                </h1>
                <p className="empty-subtitle">
                  {stats && stats.totals.sessions === 0
                    ? "Collect sessions from Codex, Claude Code, Cursor, Antigravity, Pi, and xzcode into your local archive."
                    : "Choose any conversation from the archive on the left or press ⌘K to search across all sessions."}
                </p>
                {stats && stats.totals.sessions === 0 && (
                  <button
                    type="button"
                    className="primary-btn"
                    onClick={handleCollect}
                    disabled={collecting}
                  >
                    <RefreshCw
                      size={14}
                      className={collecting ? "spin" : undefined}
                    />
                    <span>
                      {collecting ? "Collecting..." : "Run Initial Collect"}
                    </span>
                  </button>
                )}
              </div>
            ) : (
              <>
                {/* Canvas Top Hero */}
                <div className="canvas-hero">
                  {sessionDetail.parent && (
                    <div className="lineage-banner">
                      <span className="lineage-banner-info">
                        <GitBranch size={13} style={{ flexShrink: 0 }} />
                        <span>
                          {sessionDetail.meta.lineage?.relation === "fork"
                            ? "Forked from"
                            : "Spawned from"}
                        </span>
                        {sessionDetail.meta.lineage?.role && (
                          <span className="role-pill">
                            {sessionDetail.meta.lineage.role}
                          </span>
                        )}
                        <span className="lineage-banner-title">
                          {formatSessionTitle(sessionDetail.parent)}
                        </span>
                      </span>

                      <button
                        type="button"
                        className="lineage-open-btn"
                        onClick={() =>
                          handleSelectSession(sessionDetail.parent!.id)
                        }
                      >
                        <ArrowUpLeft size={13} />
                        <span>Open parent</span>
                      </button>
                    </div>
                  )}

                  <h1 className="canvas-hero-title">
                    {formatSessionTitle(sessionDetail.meta)}
                  </h1>

                  <div className="canvas-hero-meta">
                    {sessionDetail.meta.model && (
                      <>
                        <span className="hero-meta-chip">
                          {sessionDetail.meta.model}
                        </span>
                        <span className="hero-meta-sep">·</span>
                      </>
                    )}
                    {heroProject && (
                      <>
                        <span
                          className="hero-meta-chip"
                          title={heroProject.full}
                        >
                          {heroProject.short}
                        </span>
                        <span className="hero-meta-sep">·</span>
                      </>
                    )}
                    {sessionDetail.meta.git_branch && (
                      <>
                        <span className="hero-meta-chip">
                          {sessionDetail.meta.git_branch}
                        </span>
                        <span className="hero-meta-sep">·</span>
                      </>
                    )}
                    <span className="hero-meta-chip">
                      {formatTimeSpan(
                        sessionDetail.meta.created_at,
                        sessionDetail.meta.updated_at,
                      )}
                    </span>
                    <span className="hero-meta-sep">·</span>
                    <span className="hero-meta-chip">
                      {[
                        formatCount(sessionDetail.meta.stats.turns, "turn"),
                        formatCount(
                          sessionDetail.meta.stats.tool_calls,
                          "tool",
                        ),
                        sessionDetail.children.length > 0
                          ? formatCount(
                              sessionDetail.children.length,
                              "subagent",
                            )
                          : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>

                    {conversationModel.altBranchCount > 0 && (
                      <button
                        type="button"
                        className="alt-toggle-pill"
                        onClick={() => setGlobalExpandAlt((v) => !v)}
                      >
                        <GitFork size={12} />
                        <span>
                          {conversationModel.altBranchCount} alt{" "}
                          {conversationModel.altBranchCount === 1
                            ? "branch"
                            : "branches"}{" "}
                          · {globalExpandAlt ? "Expanded" : "Collapsed"}
                        </span>
                      </button>
                    )}
                  </div>
                </div>

                {/* Conversation Stream */}
                <ConversationStream
                  sessionId={sessionDetail.meta.id}
                  model={conversationModel}
                  agent={sessionDetail.meta.agent}
                  sessionModel={sessionDetail.meta.model}
                  childrenList={sessionDetail.children}
                  onOpenSubagent={handleOpenSubagentFromCanvas}
                  globalExpandAlt={globalExpandAlt}
                  variant="canvas"
                  jumpTarget={jumpTarget}
                />
              </>
            )}
          </div>
        </div>
      </main>

      {/* Zone 3: Right Contextual Drawer (Inspector + Subagent Slide-Over) */}
      <InspectorDrawer
        open={inspectorOpen}
        session={sessionDetail}
        profile={profile}
        outline={conversationModel.outline}
        subagentStack={subagentStack}
        onCloseDrawer={() => setInspectorOpen(false)}
        onJumpToTurn={handleJumpToTurn}
        onOpenSubagentFromInspector={handleOpenSubagentFromInspector}
        onPushNestedSubagent={handlePushNestedSubagent}
        onPopSubagent={handlePopSubagent}
        onJumpSubagentCrumb={handleJumpSubagentCrumb}
        onCloseSubagent={handleCloseSubagent}
        onPromoteSubagentToMain={handlePromoteSubagentToMain}
        onCopyPath={(absPath) => handleCopyPathText(absPath, "subagent")}
      />

      {/* Quick Switcher Modal (⌘K) */}
      <CommandPalette
        open={paletteOpen}
        stats={stats}
        includeSubagents={includeSubagents}
        onClose={() => setPaletteOpen(false)}
        onSelectSession={handleSelectSession}
      />

      {/* Lightweight Delete Confirmation Dialog */}
      <DeleteConfirmModal
        target={deleteTarget}
        deleting={deleting}
        onCancel={() => {
          if (!deleting) setDeleteTarget(null);
        }}
        onConfirm={handleConfirmDelete}
      />

      {/* Notifications */}
      <ToastStack toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
};
