import { useEffect, useRef, useState, type ReactNode } from 'react';

type Props = {
  topPane: ReactNode;
  bottomPane: ReactNode;
};

export function SplitContainer({ topPane, bottomPane }: Props) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [isHorizontal, setIsHorizontal] = useState(false);
  const [ratio, setRatio] = useState(() => {
    const saved = localStorage.getItem('ag-live-explorer-split');
    const parsed = saved ? Number(saved) : 0.45;
    return Number.isFinite(parsed) && parsed > 0.15 && parsed < 0.85 ? parsed : 0.45;
  });
  const [collapsed, setCollapsed] = useState<'none' | 'first' | 'second'>('none');

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        setIsHorizontal(entry.contentRect.width >= 480);
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const startDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    const el = containerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();

    const onMove = (moveEvent: MouseEvent) => {
      const nextRatio = isHorizontal
        ? (moveEvent.clientX - rect.left) / rect.width
        : (moveEvent.clientY - rect.top) / rect.height;
      const clamped = Math.min(0.82, Math.max(0.18, nextRatio));
      setRatio(clamped);
      localStorage.setItem('ag-live-explorer-split', String(clamped));
    };

    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const firstPercent = collapsed === 'first' ? 0 : collapsed === 'second' ? 100 : ratio * 100;
  const secondPercent = 100 - firstPercent;

  return (
    <div
      ref={containerRef}
      className={`ag-split ${isHorizontal ? 'horizontal' : 'vertical'}`}
    >
      {collapsed !== 'first' && (
        <div
          className="ag-pane"
          style={{
            flexBasis: `${firstPercent}%`,
            flexGrow: 0,
            flexShrink: 0,
          }}
        >
          {topPane}
        </div>
      )}

      {collapsed === 'none' && (
        <div
          className="ag-splitter"
          onMouseDown={startDrag}
          onDoubleClick={() => setCollapsed('none')}
          title="Drag to resize"
        />
      )}

      {collapsed !== 'second' && (
        <div
          className="ag-pane"
          style={{
            flexBasis: `${secondPercent}%`,
            flexGrow: 1,
            flexShrink: 1,
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'flex-end', padding: '2px 6px', gap: 4 }}>
            <button
              type="button"
              className="ag-btn"
              onClick={() => setCollapsed((c) => (c === 'first' ? 'none' : 'first'))}
              title="Toggle File Tree"
            >
              {collapsed === 'first' ? 'Show Tree' : 'Expand Code'}
            </button>
          </div>
          {bottomPane}
        </div>
      )}
    </div>
  );
}
