import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  Hash,
  Loader2,
  Pencil,
  Plus,
  RotateCcw,
  StickyNote,
  X,
} from "lucide-react";
import type { SessionDetailResponse, TagStatsItem } from "../lib/types";
import type { SessionAnnotationPatchPayload } from "../lib/api";
import { formatSessionTitle } from "../lib/format";

export interface EditableHeroTitleProps {
  session: SessionDetailResponse;
  saving: boolean;
  /** Incrementing this counter triggers inline editing (e.g. keyboard shortcut `r`). */
  editTriggerNonce: number;
  onSaveAnnotation: (patch: SessionAnnotationPatchPayload) => Promise<boolean>;
}

export const EditableHeroTitle: React.FC<EditableHeroTitleProps> = ({
  session,
  saving,
  editTriggerNonce,
  onSaveAnnotation,
}) => {
  const effectiveTitle = formatSessionTitle(session.meta);
  const hasCustomTitle = Boolean(session.annotation?.title);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(effectiveTitle);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const lastNonceRef = useRef<number>(editTriggerNonce);

  useEffect(() => {
    setEditing(false);
    setDraft(formatSessionTitle(session.meta));
  }, [session.meta.id]);

  useEffect(() => {
    if (!editing) {
      setDraft(effectiveTitle);
    }
  }, [effectiveTitle, editing]);

  useEffect(() => {
    if (editTriggerNonce !== lastNonceRef.current) {
      lastNonceRef.current = editTriggerNonce;
      setDraft(session.annotation?.title ?? session.meta.title ?? "");
      setEditing(true);
    }
  }, [editTriggerNonce, session.annotation?.title, session.meta.title]);

  useEffect(() => {
    if (!editing) return;
    const id = window.setTimeout(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    }, 10);
    return () => window.clearTimeout(id);
  }, [editing]);

  const handleStartEdit = () => {
    setDraft(session.annotation?.title ?? session.meta.title ?? "");
    setEditing(true);
  };

  const handleCancel = () => {
    setEditing(false);
    setDraft(effectiveTitle);
  };

  const handleCommit = async () => {
    const trimmed = draft.trim();
    if (!trimmed) {
      if (hasCustomTitle) {
        const ok = await onSaveAnnotation({ title: null });
        if (!ok) return;
      }
      setEditing(false);
      return;
    }
    if (trimmed === (session.annotation?.title ?? session.meta.title ?? "")) {
      setEditing(false);
      return;
    }
    const ok = await onSaveAnnotation({ title: trimmed });
    if (ok) setEditing(false);
  };

  const handleReset = async () => {
    const ok = await onSaveAnnotation({ title: null });
    if (ok) setEditing(false);
  };

  if (editing) {
    return (
      <div className="hero-title-editor">
        <input
          ref={inputRef}
          type="text"
          className="hero-title-input"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === "Enter") {
              e.preventDefault();
              void handleCommit();
            } else if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              handleCancel();
            }
          }}
          placeholder={session.original_title ?? "Enter custom title..."}
          aria-label="Edit session title"
          disabled={saving}
        />
        <div className="hero-title-editor-actions">
          <button
            type="button"
            className="curation-save-btn"
            onClick={() => void handleCommit()}
            disabled={saving}
            title="Save title (Enter)"
          >
            {saving ? <Loader2 size={13} className="spin" /> : <Check size={13} />}
            <span>Save</span>
          </button>
          {hasCustomTitle && (
            <button
              type="button"
              className="curation-ghost-btn"
              onClick={() => void handleReset()}
              disabled={saving}
              title={
                session.original_title
                  ? `Revert to original: ${session.original_title}`
                  : "Revert to derived title"
              }
            >
              <RotateCcw size={12} />
              <span>Reset</span>
            </button>
          )}
          <button
            type="button"
            className="curation-ghost-btn"
            onClick={handleCancel}
            disabled={saving}
            title="Cancel (Esc)"
          >
            <X size={13} />
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="hero-title-row">
      <h1
        className="canvas-hero-title"
        onDoubleClick={handleStartEdit}
        title={
          hasCustomTitle && session.original_title
            ? `Custom title · Original: ${session.original_title} (double-click or press r to rename)`
            : "Double-click or press r to rename session"
        }
      >
        {effectiveTitle}
      </h1>
      <button
        type="button"
        className="hero-title-edit-trigger"
        onClick={handleStartEdit}
        title="Rename session title (r)"
        aria-label="Rename session title"
      >
        <Pencil size={13} />
      </button>
    </div>
  );
};

export interface SessionCurationBarProps {
  session: SessionDetailResponse;
  availableTags: TagStatsItem[];
  activeTagFilter: string;
  saving: boolean;
  onSaveAnnotation: (patch: SessionAnnotationPatchPayload) => Promise<boolean>;
  onSelectTagFilter: (tag: string) => void;
}

export const SessionCurationBar: React.FC<SessionCurationBarProps> = ({
  session,
  availableTags,
  activeTagFilter,
  saving,
  onSaveAnnotation,
  onSelectTagFilter,
}) => {
  const tags = session.meta.tags ?? [];
  const note = session.annotation?.note ?? "";

  const [addingTag, setAddingTag] = useState(false);
  const [tagDraft, setTagDraft] = useState("");
  const [editingNote, setEditingNote] = useState(false);
  const [noteDraft, setNoteDraft] = useState(note);

  const tagInputRef = useRef<HTMLInputElement | null>(null);
  const noteTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const tagBlurTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (tagBlurTimerRef.current !== null) {
        window.clearTimeout(tagBlurTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (tagBlurTimerRef.current !== null) {
      window.clearTimeout(tagBlurTimerRef.current);
      tagBlurTimerRef.current = null;
    }
    setAddingTag(false);
    setTagDraft("");
    setEditingNote(false);
    setNoteDraft(session.annotation?.note ?? "");
  }, [session.meta.id]);

  useEffect(() => {
    if (!editingNote) {
      setNoteDraft(note);
    }
  }, [note, editingNote]);

  useEffect(() => {
    if (addingTag) {
      const id = window.setTimeout(() => tagInputRef.current?.focus(), 10);
      return () => window.clearTimeout(id);
    }
  }, [addingTag]);

  useEffect(() => {
    if (editingNote) {
      const id = window.setTimeout(() => {
        const el = noteTextareaRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      }, 10);
      return () => window.clearTimeout(id);
    }
  }, [editingNote]);

  const suggestedTags = useMemo(() => {
    const existing = new Set(tags);
    const q = tagDraft.trim().toLowerCase().replace(/^#/, "");
    return availableTags
      .filter((t) => !existing.has(t.tag) && (!q || t.tag.includes(q)))
      .slice(0, 6);
  }, [availableTags, tags, tagDraft]);

  const commitTag = async (raw: string) => {
    if (tagBlurTimerRef.current !== null) {
      window.clearTimeout(tagBlurTimerRef.current);
      tagBlurTimerRef.current = null;
    }
    const parts = raw
      .split(/[,;]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length === 0) {
      setAddingTag(false);
      setTagDraft("");
      return;
    }
    const ok = await onSaveAnnotation({ add_tags: parts });
    if (ok) {
      setTagDraft("");
      setAddingTag(false);
    }
  };

  const removeTag = async (tag: string) => {
    await onSaveAnnotation({ remove_tags: [tag] });
  };

  const commitNote = async () => {
    const trimmed = noteDraft.trim();
    if (trimmed === note.trim()) {
      setEditingNote(false);
      return;
    }
    const ok = await onSaveAnnotation({ note: trimmed || null });
    if (ok) setEditingNote(false);
  };

  const clearNote = async () => {
    const ok = await onSaveAnnotation({ note: null });
    if (ok) {
      setNoteDraft("");
      setEditingNote(false);
    }
  };

  return (
    <div className="curation-zone">
      {/* Tags & unobtrusive add-affordance row */}
      <div className="curation-tag-row">
        {tags.map((tag) => {
          const isFiltering = activeTagFilter === tag;
          return (
            <span
              key={tag}
              className={
                isFiltering ? "curation-tag-chip filtering" : "curation-tag-chip"
              }
            >
              <button
                type="button"
                className="curation-tag-link"
                onClick={() => onSelectTagFilter(isFiltering ? "" : tag)}
                title={
                  isFiltering
                    ? `Clear #${tag} filter`
                    : `Filter sidebar by #${tag}`
                }
              >
                <Hash size={10} />
                <span>{tag}</span>
              </button>
              <button
                type="button"
                className="curation-tag-remove"
                onClick={() => void removeTag(tag)}
                disabled={saving}
                title={`Remove #${tag}`}
                aria-label={`Remove tag ${tag}`}
              >
                <X size={10} />
              </button>
            </span>
          );
        })}

        {addingTag ? (
          <div className="curation-tag-input-wrap">
            <Hash size={11} style={{ color: "var(--ink-muted)", flexShrink: 0 }} />
            <input
              ref={tagInputRef}
              type="text"
              className="curation-tag-input"
              value={tagDraft}
              onChange={(e) => setTagDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "Enter" || e.key === ",") {
                  e.preventDefault();
                  void commitTag(tagDraft);
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  setAddingTag(false);
                  setTagDraft("");
                }
              }}
              onBlur={() => {
                // Delay slightly so suggestion pill mousedown fires first
                if (tagBlurTimerRef.current !== null) {
                  window.clearTimeout(tagBlurTimerRef.current);
                }
                tagBlurTimerRef.current = window.setTimeout(() => {
                  tagBlurTimerRef.current = null;
                  setAddingTag(false);
                  setTagDraft("");
                }, 140);
              }}
              placeholder="tag name..."
              aria-label="Add tag"
              disabled={saving}
            />
            {suggestedTags.length > 0 && (
              <div className="curation-tag-suggestions">
                {suggestedTags.map((s) => (
                  <button
                    key={s.tag}
                    type="button"
                    className="curation-tag-suggestion-item"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      void commitTag(s.tag);
                    }}
                  >
                    <span>#{s.tag}</span>
                    <span className="mono" style={{ opacity: 0.65 }}>
                      {s.sessions}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        ) : (
          <button
            type="button"
            className="curation-quiet-btn"
            onClick={() => {
              if (tagBlurTimerRef.current !== null) {
                window.clearTimeout(tagBlurTimerRef.current);
                tagBlurTimerRef.current = null;
              }
              setAddingTag(true);
            }}
            title="Add tag to session"
          >
            <Plus size={11} />
            <span>Tag</span>
          </button>
        )}

        {!note && !editingNote && (
          <button
            type="button"
            className="curation-quiet-btn"
            onClick={() => {
              setNoteDraft("");
              setEditingNote(true);
            }}
            title="Add an archival remark or handoff note"
          >
            <StickyNote size={11} />
            <span>Add note</span>
          </button>
        )}
      </div>

      {/* Editorial Marginalia Note Card / Inline Editor */}
      {editingNote ? (
        <div className="curation-note-editor">
          <div className="curation-note-editor-head">
            <span className="curation-note-label">
              <StickyNote size={12} />
              <span>Session Note</span>
            </span>
            <span className="mono" style={{ fontSize: 10.5, color: "var(--ink-muted)" }}>
              ⌘↵ Save · Esc Cancel
            </span>
          </div>
          <textarea
            ref={noteTextareaRef}
            className="curation-note-textarea"
            rows={3}
            value={noteDraft}
            onChange={(e) => setNoteDraft(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                e.preventDefault();
                void commitNote();
              } else if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                setEditingNote(false);
                setNoteDraft(note);
              }
            }}
            placeholder="Record key takeaway, next step, PR link, or handoff reminder..."
            aria-label="Session note"
            disabled={saving}
          />
          <div className="curation-note-editor-actions">
            {note && (
              <button
                type="button"
                className="curation-danger-link"
                onClick={() => void clearNote()}
                disabled={saving}
              >
                Remove note
              </button>
            )}
            <div style={{ marginLeft: "auto", display: "inline-flex", gap: 6 }}>
              <button
                type="button"
                className="curation-ghost-btn"
                onClick={() => {
                  setEditingNote(false);
                  setNoteDraft(note);
                }}
                disabled={saving}
              >
                Cancel
              </button>
              <button
                type="button"
                className="curation-save-btn"
                onClick={() => void commitNote()}
                disabled={saving}
              >
                {saving ? (
                  <Loader2 size={12} className="spin" />
                ) : (
                  <Check size={12} />
                )}
                <span>Save note</span>
              </button>
            </div>
          </div>
        </div>
      ) : note ? (
        <div
          className="curation-note-card"
          role="button"
          tabIndex={0}
          onClick={() => {
            setNoteDraft(note);
            setEditingNote(true);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setNoteDraft(note);
              setEditingNote(true);
            }
          }}
          title="Click to edit note"
        >
          <StickyNote size={13} className="curation-note-icon" />
          <div className="curation-note-text">{note}</div>
          <span className="curation-note-edit-hint">
            <Pencil size={11} />
          </span>
        </div>
      ) : null}
    </div>
  );
};
