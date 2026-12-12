import { useEffect, useRef, useState, type ReactNode } from 'react';

type Props = {
  topPane: ReactNode;
  bottomPane: ReactNode;
  collapsed?: boolean;
};

export function SplitContainer({ topPane, bottomPane, collapsed = false }: Props) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [isHorizontal, setIsHorizontal] = useState(false);
  const [ratio, setRatio] = useState(() => {
    const saved = localStorage.getItem('ag-live-explorer-split');
    const parsed = saved ? Number(saved) : 0.42;
    return Number.isFinite(parsed) && parsed > 0.15 && parsed < 0.85 ? parsed : 0.42;
  });

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        setIsHorizontal(entry.contentRect.width >= 640);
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
      const total = isHorizontal ? rect.width : rect.height;
      if (total <= 0) return;
      const minPx = isHorizontal ? 180 : 120;
      const minRatio = Math.min(0.4, minPx / total);
      const maxRatio = 1 - minRatio;
      const nextRatio = isHorizontal
        ? (moveEvent.clientX - rect.left) / total
        : (moveEvent.clientY - rect.top) / total;
      const clamped = Math.min(maxRatio, Math.max(minRatio, nextRatio));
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

  const firstPercent = collapsed ? 0 : ratio * 100;
  const secondPercent = 100 - firstPercent;

  return (
    <div
      ref={containerRef}
      className={`ag-split ${isHorizontal ? 'horizontal' : 'vertical'}`}
    >
      {!collapsed && (
        <div
          className="ag-pane ag-pane-first"
          style={{
            flexBasis: `${firstPercent}%`,
            flexGrow: 0,
            flexShrink: 0,
          }}
        >
          {topPane}
        </div>
      )}

      {!collapsed && (
        <div
          className="ag-splitter"
          onMouseDown={startDrag}
          title="Drag to resize"
        />
      )}

      <div
        className="ag-pane ag-pane-second"
        style={{
          flexBasis: `${secondPercent}%`,
          flexGrow: 1,
          flexShrink: 1,
        }}
      >
        {bottomPane}
      </div>
    </div>
  );
}
