import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

export type MenuItem =
  | { kind: 'divider'; id: string }
  | {
      kind: 'item';
      id: string;
      label: string;
      hint?: string;
      danger?: boolean;
      /** When set, the first activation swaps the label to this text; the second one runs. */
      confirmLabel?: string;
      onSelect: () => void;
    };

type Props = {
  x: number;
  y: number;
  items: MenuItem[];
  onClose: () => void;
};

const EDGE = 8;

/**
 * Right-click menu rendered into document.body so that `position: fixed` is relative to the
 * viewport (the panel root uses `container-type`, which would otherwise offset the menu).
 */
export function TreeContextMenu({ x, y, items, onClose }: Props) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState({ left: x, top: y, ready: false });
  const [activeIdx, setActiveIdx] = useState(-1);
  const [armedId, setArmedId] = useState<string | null>(null);

  const actionable = useMemo(
    () => items.filter((i): i is Extract<MenuItem, { kind: 'item' }> => i.kind === 'item'),
    [items]
  );

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const maxLeft = Math.max(EDGE, window.innerWidth - rect.width - EDGE);
    const maxTop = Math.max(EDGE, window.innerHeight - rect.height - EDGE);
    setPos({
      left: Math.min(Math.max(EDGE, x), maxLeft),
      top: Math.min(Math.max(EDGE, y), maxTop),
      ready: true,
    });
    el.focus({ preventScroll: true });
  }, [x, y, items.length]);

  useEffect(() => {
    const onPointerDown = (e: MouseEvent) => {
      if (ref.current && e.target instanceof Node && ref.current.contains(e.target)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActiveIdx((i) => (actionable.length === 0 ? -1 : (i + 1) % actionable.length));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActiveIdx((i) =>
          actionable.length === 0 ? -1 : (i <= 0 ? actionable.length : i) - 1
        );
      } else if (e.key === 'Enter') {
        setActiveIdx((i) => {
          const item = actionable[i];
          if (item) {
            e.preventDefault();
            run(item);
          }
          return i;
        });
      }
    };
    const onBlur = () => onClose();
    document.addEventListener('mousedown', onPointerDown, true);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('blur', onBlur);
    return () => {
      document.removeEventListener('mousedown', onPointerDown, true);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('blur', onBlur);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [actionable, armedId]);

  const run = (item: Extract<MenuItem, { kind: 'item' }>) => {
    if (item.confirmLabel && armedId !== item.id) {
      setArmedId(item.id);
      return;
    }
    onClose();
    try {
      item.onSelect();
    } catch {
      // action failures are surfaced by the caller
    }
  };

  const colorScheme = document.documentElement.classList.contains('light') ? 'light' : 'dark';

  return createPortal(
    <div
      ref={ref}
      className="ag-context-menu"
      role="menu"
      tabIndex={-1}
      data-color-scheme={colorScheme}
      style={{
        top: pos.top,
        left: pos.left,
        visibility: pos.ready ? 'visible' : 'hidden',
        outline: 'none',
      }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {items.map((item) => {
        if (item.kind === 'divider') {
          return <div key={item.id} className="ag-context-divider" role="separator" />;
        }
        const idx = actionable.findIndex((a) => a.id === item.id);
        const armed = armedId === item.id;
        return (
          <button
            key={item.id}
            type="button"
            role="menuitem"
            data-active={idx === activeIdx}
            className={`ag-popover-item ${item.danger ? 'danger' : ''}`}
            onMouseEnter={() => setActiveIdx(idx)}
            onClick={() => run(item)}
          >
            <span>{armed && item.confirmLabel ? item.confirmLabel : item.label}</span>
            {item.hint && <span className="ag-popover-hint">{item.hint}</span>}
          </button>
        );
      })}
    </div>,
    document.body
  );
}
