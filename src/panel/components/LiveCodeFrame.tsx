import { useEffect, useMemo, useRef, useState } from 'react';
import type { DiffPayload } from '../../shared/types.ts';
import { highlightCodeLines, type HighlightToken } from '../highlighter.ts';
import { copyToClipboard, formatAbsolutePath } from '../utils/clipboard.ts';

type Props = {
  diff: DiffPayload | null;
  loading: boolean;
  autoFollow: boolean;
  mode: 'focused' | 'full';
  colorScheme: 'dark' | 'light';
  animateStream: boolean;
  streamTriggerId: number;
  workspaceRoot?: string | null;
  onToggleAutoFollow: () => void;
  onToggleMode: () => void;
  onRevealMasked: (relPath: string) => void;
  onOpenInEditor?: (relPath: string) => Promise<{ opened: boolean; error?: string }>;
  onRevertFile?: (relPath: string) => Promise<{ reverted: boolean; error?: string }>;
};

function renderSlicedTokens(
  tokens: HighlightToken[] | undefined,
  rawLine: string,
  maxChars: number | null
) {
  if (!tokens || tokens.length === 0) {
    return <span>{maxChars === null ? rawLine : rawLine.slice(0, maxChars)}</span>;
  }

  if (maxChars === null) {
    return (
      <span>
        {tokens.map((tok, i) => (
          <span key={i} style={tok.color ? { color: tok.color } : undefined}>
            {tok.content}
          </span>
        ))}
      </span>
    );
  }

  let remaining = maxChars;
  const out = [];
  for (let i = 0; i < tokens.length; i += 1) {
    if (remaining <= 0) break;
    const tok = tokens[i];
    const slice = tok.content.slice(0, remaining);
    remaining -= slice.length;
    out.push(
      <span key={i} style={tok.color ? { color: tok.color } : undefined}>
        {slice}
      </span>
    );
  }
  return <span>{out}</span>;
}

export function LiveCodeFrame({
  diff,
  loading,
  autoFollow,
  mode,
  colorScheme,
  animateStream,
  streamTriggerId,
  workspaceRoot = null,
  onToggleAutoFollow,
  onToggleMode,
  onRevealMasked,
  onOpenInEditor,
  onRevertFile,
}: Props) {
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const typingLineRef = useRef<HTMLDivElement | null>(null);
  const lastScrolledLineRef = useRef<number>(-1);
  const revertTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [highlightedLines, setHighlightedLines] = useState<HighlightToken[][] | null>(null);
  const [revealedChars, setRevealedChars] = useState<number>(Number.MAX_SAFE_INTEGER);
  const [isStreaming, setIsStreaming] = useState(false);
  const [confirmRevert, setConfirmRevert] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [actionFeedback, setActionFeedback] = useState<string | null>(null);
  const [copiedPath, setCopiedPath] = useState(false);

  useEffect(() => {
    setConfirmRevert(false);
    setActionFeedback(null);
    setCopiedPath(false);
    if (revertTimerRef.current) {
      clearTimeout(revertTimerRef.current);
      revertTimerRef.current = null;
    }
  }, [diff?.relPath]);

  useEffect(() => {
    return () => {
      if (revertTimerRef.current) clearTimeout(revertTimerRef.current);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const codeText = useMemo(() => {
    if (!diff) return '';
    if (mode === 'full' && diff.fullContent !== undefined) return diff.fullContent;
    return (diff.hunks ?? []).flatMap((h) => (h.lines ?? []).map((l) => l.content)).join('\n');
  }, [diff, mode]);

  const streamStats = useMemo(() => {
    if (!diff || mode === 'full') {
      return { totalAddedChars: 0, addedLineCount: 0, addedOffsets: new Map<number, number>() };
    }
    let total = 0;
    let count = 0;
    let flatIdx = 0;
    const offsets = new Map<number, number>();
    for (const hunk of diff.hunks ?? []) {
      for (const line of hunk.lines ?? []) {
        if (line.type === 'added') {
          offsets.set(flatIdx, total);
          total += line.content.length + 1;
          count += 1;
        }
        flatIdx += 1;
      }
    }
    return { totalAddedChars: total, addedLineCount: count, addedOffsets: offsets };
  }, [diff, mode]);

  useEffect(() => {
    let cancelled = false;
    if (!diff || diff.isMasked || diff.isBinary || diff.isTooLarge || !codeText) {
      setHighlightedLines(null);
      return;
    }
    void highlightCodeLines(codeText, diff.language, colorScheme).then((lines) => {
      if (!cancelled) setHighlightedLines(lines);
    });
    return () => {
      cancelled = true;
    };
  }, [codeText, diff, colorScheme]);

  useEffect(() => {
    if (
      !animateStream ||
      streamTriggerId === 0 ||
      mode === 'full' ||
      streamStats.totalAddedChars === 0
    ) {
      setRevealedChars(Number.MAX_SAFE_INTEGER);
      setIsStreaming(false);
      return;
    }

    const total = streamStats.totalAddedChars;
    const charsPerFrame =
      streamStats.addedLineCount <= 40 && total <= 1200
        ? 4
        : Math.max(5, Math.ceil(total / 150));

    let current = 0;
    let rafId = 0;
    lastScrolledLineRef.current = -1;
    setRevealedChars(0);
    setIsStreaming(true);

    const step = () => {
      current += charsPerFrame;
      if (current >= total) {
        setRevealedChars(Number.MAX_SAFE_INTEGER);
        setIsStreaming(false);
        return;
      }
      setRevealedChars(current);
      rafId = window.requestAnimationFrame(step);
    };

    rafId = window.requestAnimationFrame(step);
    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [animateStream, streamTriggerId, mode, streamStats]);

  useEffect(() => {
    const bodyEl = bodyRef.current;
    if (!bodyEl) return;

    if (isStreaming && typingLineRef.current) {
      const lineEl = typingLineRef.current;
      const targetTop = Math.max(0, lineEl.offsetTop - bodyEl.clientHeight + 56);
      if (targetTop > bodyEl.scrollTop) {
        bodyEl.scrollTop = targetTop;
      }
    } else if (!isStreaming && autoFollow) {
      bodyEl.scrollTop = bodyEl.scrollHeight;
    }
  }, [isStreaming, revealedChars, diff?.relPath, autoFollow]);

  const skipStream = () => {
    setRevealedChars(Number.MAX_SAFE_INTEGER);
    setIsStreaming(false);
  };

  if (!diff) {
    return (
      <div className="ag-empty-card">
        <span>No modified files yet.</span>
        <span style={{ fontSize: 11 }}>
          The Live Code frame automatically follows and streams lines whenever an agent creates or edits a file.
        </span>
      </div>
    );
  }

  let streamedAddedLines = 0;
  if (isStreaming) {
    for (const [, startOffset] of streamStats.addedOffsets) {
      if (revealedChars > startOffset) streamedAddedLines += 1;
    }
  }

  const statusBadge = isStreaming
    ? `Streaming ${streamedAddedLines}/${streamStats.addedLineCount}...`
    : diff.state === 'creating'
      ? 'Creating...'
      : diff.state === 'writing'
        ? 'Editing...'
        : `Saved +${diff.added} -${diff.removed}`;

  let flatIndex = 0;

  return (
    <>
      <div className="ag-code-header">
        <div className="ag-code-meta">
          <span className="ag-code-path" title={diff.relPath}>
            {diff.relPath}
          </span>
          <span
            className={`ag-branch-pill ${
              diff.isGuarded ? 'ag-state-guarded' : isStreaming ? 'ag-state-writing' : ''
            }`}
          >
            {loading ? 'Loading...' : statusBadge}
          </span>
        </div>
        <div className="ag-code-actions">
          <button
            type="button"
            className={`ag-btn ${copiedPath ? 'active' : ''}`}
            onClick={async (e) => {
              const text = e.shiftKey
                ? formatAbsolutePath(workspaceRoot, diff.relPath)
                : diff.relPath;
              const ok = await copyToClipboard(text);
              if (ok) {
                setCopiedPath(true);
                if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
                copyTimerRef.current = setTimeout(() => {
                  setCopiedPath(false);
                  copyTimerRef.current = null;
                }, 1200);
              }
            }}
            title="Copy Relative Path (Shift+Click: Absolute)"
          >
            {copiedPath ? 'Copied' : 'Copy'}
          </button>
          {isStreaming && (
            <button type="button" className="ag-btn active" onClick={skipStream}>
              Skip
            </button>
          )}
          <button
            type="button"
            className={`ag-btn ${autoFollow ? 'active' : 'paused'}`}
            onClick={onToggleAutoFollow}
            title="Auto-Follow modified files"
          >
            {autoFollow ? 'Follow: ON' : 'Resume'}
          </button>
          <button
            type="button"
            className="ag-btn"
            onClick={onToggleMode}
            title="Switch between Focused Diff and Full File"
          >
            {mode === 'focused' ? 'Diff' : 'Full'}
          </button>
          {onOpenInEditor && (
            <button
              type="button"
              className="ag-btn"
              disabled={actionBusy}
              onClick={async () => {
                setActionBusy(true);
                let res: { opened: boolean; error?: string };
                try {
                  res = await onOpenInEditor(diff.relPath);
                } catch (err) {
                  res = { opened: false, error: err instanceof Error ? err.message : String(err) };
                } finally {
                  setActionBusy(false);
                }
                if (!res.opened) setActionFeedback(res.error ?? 'Open failed');
              }}
              title="Open this file in Orca editor"
            >
              Open
            </button>
          )}
          {onRevertFile && (
            <button
              type="button"
              className={`ag-btn ${confirmRevert ? 'danger' : ''}`}
              disabled={actionBusy}
              onClick={async () => {
                if (!confirmRevert) {
                  setConfirmRevert(true);
                  setActionFeedback(null);
                  if (revertTimerRef.current) clearTimeout(revertTimerRef.current);
                  revertTimerRef.current = setTimeout(() => {
                    setConfirmRevert(false);
                    revertTimerRef.current = null;
                  }, 4000);
                  return;
                }
                if (revertTimerRef.current) {
                  clearTimeout(revertTimerRef.current);
                  revertTimerRef.current = null;
                }
                setConfirmRevert(false);
                setActionBusy(true);
                let res: { reverted: boolean; error?: string };
                try {
                  res = await onRevertFile(diff.relPath);
                } catch (err) {
                  res = { reverted: false, error: err instanceof Error ? err.message : String(err) };
                } finally {
                  setActionBusy(false);
                }
                setActionFeedback(res.reverted ? 'Reverted' : res.error ?? 'Revert failed');
              }}
              title="Revert workspace changes via git checkout (2-step confirm)"
            >
              {confirmRevert ? 'Confirm?' : 'Revert'}
            </button>
          )}
          {actionFeedback && <span className="ag-action-msg">{actionFeedback}</span>}
        </div>
      </div>

      <div
        ref={bodyRef}
        className="ag-code-body"
        onClick={() => {
          if (isStreaming) skipStream();
        }}
        title={isStreaming ? 'Click to finish streaming immediately' : undefined}
      >
        {diff.isMasked ? (
          <div className="ag-empty-card">
            <strong>Sensitive file masked ({diff.relPath})</strong>
            <span>File contents are withheld over IPC to prevent leaking secrets or tokens.</span>
            <button
              type="button"
              className="ag-btn active"
              onClick={() => onRevealMasked(diff.relPath)}
            >
              Reveal contents
            </button>
          </div>
        ) : diff.isBinary ? (
          <div className="ag-empty-card">
            <strong>Binary file</strong>
            <span>Size: {diff.sizeBytes ?? 0} bytes — diff preview skipped.</span>
          </div>
        ) : diff.isTooLarge ? (
          <div className="ag-empty-card">
            <strong>File too large (&gt; 500 KB)</strong>
            <span>
              Size: {Math.round((diff.sizeBytes ?? 0) / 1024)} KB — diff skipped to keep the UI responsive.
            </span>
          </div>
        ) : diff.error ? (
          <div className="ag-empty-card">
            <span>Unable to read file: {diff.error}</span>
          </div>
        ) : mode === 'full' && diff.fullContent !== undefined ? (
          diff.fullContent.split(/\r?\n/).map((line, idx) => (
            <div key={idx} className="ag-diff-line">
              <span className="ag-line-num">{idx + 1}</span>
              <span className="ag-line-prefix"> </span>
              {renderSlicedTokens(highlightedLines?.[idx], line, null)}
            </div>
          ))
        ) : (diff.hunks ?? []).length === 0 ? (
          <div className="ag-empty-card">
            <span>No changes compared to baseline / HEAD.</span>
          </div>
        ) : (
          (diff.hunks ?? []).map((hunk, hIdx) => (
            <div key={hIdx}>
              <div className="ag-hunk-header">
                @@ -{hunk.oldStart},{hunk.oldLines} +{hunk.newStart},{hunk.newLines} @@
              </div>
              {(hunk.lines ?? []).map((line, lIdx) => {
                const lineIdx = flatIndex++;
                let refProp: ((el: HTMLDivElement | null) => void) | undefined;

                let maxChars: number | null = null;
                let isTypingThisLine = false;
                if (isStreaming && line.type === 'added') {
                  const startOffset = streamStats.addedOffsets.get(lineIdx) ?? 0;
                  const lineEnd = startOffset + line.content.length + 1;
                  if (revealedChars < startOffset) {
                    return null;
                  }
                  if (revealedChars < lineEnd) {
                    maxChars = Math.max(0, revealedChars - startOffset);
                    isTypingThisLine = true;
                    refProp = (el) => {
                      if (el && lastScrolledLineRef.current !== lineIdx) {
                        lastScrolledLineRef.current = lineIdx;
                        typingLineRef.current = el;
                      }
                    };
                  }
                }

                const prefix = line.type === 'added' ? '+' : line.type === 'removed' ? '-' : ' ';
                const lineNum = line.newLineNumber ?? line.oldLineNumber ?? '';

                return (
                  <div
                    key={`${hIdx}-${lIdx}`}
                    ref={refProp}
                    className={`ag-diff-line ${line.type} ${isTypingThisLine ? 'typing' : ''}`}
                  >
                    <span className="ag-line-num">{lineNum}</span>
                    <span className="ag-line-prefix">{prefix}</span>
                    {renderSlicedTokens(highlightedLines?.[lineIdx], line.content, maxChars)}
                    {isTypingThisLine && <span className="ag-typing-caret" aria-hidden="true" />}
                  </div>
                );
              })}
            </div>
          ))
        )}
      </div>
    </>
  );
}
