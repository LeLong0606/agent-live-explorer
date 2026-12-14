import { useEffect, useRef, useState } from 'react';
import type { ConversationSummary, FollowState } from '../utils/conversations.ts';

type Props = {
  conversations: ConversationSummary[];
  follow: FollowState;
  activeRootId: string | null;
  onPin: (rootConvId: string) => void;
  onAuto: () => void;
};

export function ConversationSwitcher({
  conversations,
  follow,
  activeRootId,
  onPin,
  onAuto,
}: Props) {
  const [open, setOpen] = useState(false);
  const [top, setTop] = useState(44);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (ev: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(ev.target as Node)) setOpen(false);
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const active = conversations.find((c) => c.rootConvId === activeRootId) ?? null;
  const pinned = follow.mode === 'pinned';
  const triggerLabel = pinned
    ? `📌 ${active?.label ?? 'Pinned'}`
    : active
      ? `Auto · ${active.label}`
      : 'Auto';

  const toggle = () => {
    if (!open && btnRef.current) {
      setTop(Math.round(btnRef.current.getBoundingClientRect().bottom + 4));
    }
    setOpen((v) => !v);
  };

  return (
    <div className="ag-conv-switcher" ref={wrapRef}>
      <button
        ref={btnRef}
        type="button"
        className={`ag-branch-pill ag-conv-trigger ${pinned ? 'pinned' : ''}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        title="Conversation to follow (Claude / Codex / Antigravity chat)"
        onClick={toggle}
      >
        <span className={`ag-conv-dot ${active?.status === 'working' ? 'working' : ''}`} />
        <span className="ag-conv-label">{triggerLabel}</span>
        <span aria-hidden="true">▾</span>
      </button>
      {open && (
        <div className="ag-conv-menu" role="listbox" style={{ top }}>
          <button
            type="button"
            role="option"
            aria-selected={!pinned}
            className={`ag-conv-item ${!pinned ? 'selected' : ''}`}
            onClick={() => {
              onAuto();
              setOpen(false);
            }}
          >
            <strong>Auto</strong>
            <span className="ag-conv-sub">Follow the most active conversation</span>
          </button>
          <div className="ag-conv-divider" />
          {conversations.length === 0 ? (
            <div className="ag-conv-empty">No active conversations in workspace</div>
          ) : (
            conversations.map((c) => (
              <button
                key={c.rootConvId}
                type="button"
                role="option"
                aria-selected={pinned && follow.pinnedId === c.rootConvId}
                className={`ag-conv-item ${pinned && follow.pinnedId === c.rootConvId ? 'selected' : ''}`}
                onClick={() => {
                  onPin(c.rootConvId);
                  setOpen(false);
                }}
              >
                <span className={`ag-conv-dot ${c.status === 'working' ? 'working' : ''}`} />
                <span className="ag-conv-item-main">
                  <strong>{c.label}</strong>
                  <span className="ag-conv-sub">
                    {c.status === 'working' ? 'working' : 'idle'} · {c.agentCount} agent
                    {c.agentCount === 1 ? '' : 's'}
                  </span>
                </span>
              </button>
            ))
          )}
          {pinned && (
            <>
              <div className="ag-conv-divider" />
              <button
                type="button"
                className="ag-conv-item"
                onClick={() => {
                  onAuto();
                  setOpen(false);
                }}
              >
                <strong>Return to Auto</strong>
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
