import type { FileActivityState } from '../../shared/types.ts';

export function ChevronIcon({ expanded }: { expanded: boolean }) {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      className={`ag-chevron ${expanded ? 'expanded' : ''}`}
      aria-hidden="true"
    >
      <path
        d="M6 4l4 4-4 4"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function FolderIcon({
  expanded,
  activeState,
  isGuarded,
}: {
  expanded: boolean;
  activeState?: FileActivityState;
  isGuarded?: boolean;
}) {
  let color = '#8b949e';
  if (isGuarded) color = '#dc2626';
  else if (activeState === 'writing' || activeState === 'creating') color = '#d97757';
  else if (activeState === 'reading') color = '#9ca3af';
  else if (activeState === 'recently_modified') color = '#a1a1aa';
  else if (expanded) color = '#9ca3af';

  if (expanded) {
    return (
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
          d="M1.5 3.5A1.5 1.5 0 0 1 3 2h2.7a1 1 0 0 1 .76.35L7.6 3.7H13A1.5 1.5 0 0 1 14.5 5.2V6H3.2a1.2 1.2 0 0 0-1.15.87L1.5 9V3.5z"
          fill={color}
          fillOpacity="0.25"
          stroke={color}
          strokeWidth="1.2"
        />
        <path
          d="M2.2 7.2A1.2 1.2 0 0 1 3.35 6.3H14.2a1 1 0 0 1 .96 1.28l-1.2 4.3A1.5 1.5 0 0 1 12.5 13H2.8a1.3 1.3 0 0 1-1.26-1.64l.66-4.16z"
          fill={color}
          fillOpacity="0.35"
          stroke={color}
          strokeWidth="1.2"
        />
      </svg>
    );
  }

  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M1.5 4A1.5 1.5 0 0 1 3 2.5h2.7a1 1 0 0 1 .76.35L7.6 4.2H13A1.5 1.5 0 0 1 14.5 5.7v6.3A1.5 1.5 0 0 1 13 13.5H3A1.5 1.5 0 0 1 1.5 12V4z"
        fill={color}
        fillOpacity="0.22"
        stroke={color}
        strokeWidth="1.2"
      />
    </svg>
  );
}

function resolveFileBadge(
  fileName: string,
  isSecret?: boolean
): { color: string; label: string; kind: 'lock' | 'archive' | 'code' } {
  const lower = fileName.toLowerCase();
  if (isSecret || lower.startsWith('.env') || lower.endsWith('.pem') || lower.endsWith('.key')) {
    return { color: '#ef4444', label: 'KEY', kind: 'lock' };
  }
  if (lower.endsWith('.ts') || lower.endsWith('.mts') || lower.endsWith('.cts')) {
    return { color: '#3178c6', label: 'TS', kind: 'code' };
  }
  if (lower.endsWith('.tsx')) {
    return { color: '#38bdf8', label: 'TSX', kind: 'code' };
  }
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) {
    return { color: '#eab308', label: 'JS', kind: 'code' };
  }
  if (lower.endsWith('.jsx')) {
    return { color: '#facc15', label: 'JSX', kind: 'code' };
  }
  if (lower.endsWith('.py') || lower.endsWith('.rpy') || lower.endsWith('.rpyc')) {
    return { color: '#4ade80', label: 'PY', kind: 'code' };
  }
  if (lower.endsWith('.json')) {
    return { color: '#f59e0b', label: '{}', kind: 'code' };
  }
  if (lower.endsWith('.md') || lower.endsWith('.txt') || lower.endsWith('.log')) {
    return { color: '#60a5fa', label: 'MD', kind: 'code' };
  }
  if (lower.endsWith('.css') || lower.endsWith('.scss')) {
    return { color: '#a855f7', label: 'CSS', kind: 'code' };
  }
  if (lower.endsWith('.html') || lower.endsWith('.htm')) {
    return { color: '#f97316', label: '<>', kind: 'code' };
  }
  if (
    lower.endsWith('.sql') ||
    lower.endsWith('.yaml') ||
    lower.endsWith('.yml') ||
    lower.endsWith('.toml')
  ) {
    return { color: '#14b8a6', label: 'CFG', kind: 'code' };
  }
  if (lower.endsWith('.rpa') || lower.endsWith('.zip') || lower.endsWith('.tar')) {
    return { color: '#f59e0b', label: 'ARC', kind: 'archive' };
  }
  return { color: '#8b949e', label: '', kind: 'code' };
}

export function FileTypeIcon({
  fileName,
  isSecret,
  activeState,
  isGuarded,
}: {
  fileName: string;
  isSecret?: boolean;
  activeState?: FileActivityState;
  isGuarded?: boolean;
}) {
  const { kind } = resolveFileBadge(fileName, isSecret);
  let color = '#8b949e';
  if (isGuarded || kind === 'lock') color = '#dc2626';
  else if (activeState === 'writing' || activeState === 'creating') color = '#d97757';
  else if (activeState === 'reading') color = '#cbd5e1';

  if (kind === 'lock') {
    return (
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect
          x="3"
          y="7"
          width="10"
          height="7"
          rx="1.5"
          fill={color}
          fillOpacity="0.22"
          stroke={color}
          strokeWidth="1.2"
        />
        <path
          d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2"
          stroke={color}
          strokeWidth="1.2"
          strokeLinecap="round"
        />
      </svg>
    );
  }

  if (kind === 'archive') {
    return (
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect
          x="2.5"
          y="2.5"
          width="11"
          height="11"
          rx="1.5"
          fill={color}
          fillOpacity="0.18"
          stroke={color}
          strokeWidth="1.2"
        />
        <path d="M8 3v10M6.5 5.5h3M6.5 8.5h3" stroke={color} strokeWidth="1.2" />
      </svg>
    );
  }

  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M3.5 2h5.8L12.5 5.2V13.5a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1z"
        fill={color}
        fillOpacity="0.18"
        stroke={color}
        strokeWidth="1.2"
        strokeLinejoin="round"
      />
      <path d="M9 2v3.5h3.5" stroke={color} strokeWidth="1.1" strokeLinejoin="round" />
    </svg>
  );
}
