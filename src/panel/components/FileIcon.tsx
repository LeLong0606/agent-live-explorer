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
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function CopyIcon({ size = 13 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect
        x="5.5"
        y="5.5"
        width="8"
        height="8"
        rx="1.5"
        stroke="currentColor"
        strokeWidth="1.4"
      />
      <path
        d="M10.5 5.5V4a1.5 1.5 0 0 0-1.5-1.5H4A1.5 1.5 0 0 0 2.5 4v5A1.5 1.5 0 0 0 4 10.5h1.5"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function CheckIcon({ size = 13 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M3.5 8.5l3 3 6-6.5"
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
  let color = 'var(--ag-icon)';
  if (isGuarded || activeState === 'deleting') color = 'var(--ag-red-text)';
  else if (activeState === 'creating') color = 'var(--ag-green-text)';
  else if (activeState === 'writing') color = 'var(--ag-accent)';
  else if (activeState === 'reading') color = 'var(--ag-blue-text)';
  else if (activeState === 'recently_modified') color = 'var(--ag-green-text)';
  else if (expanded) color = 'var(--ag-text)';

  if (expanded) {
    return (
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
          d="M2 12.5V4a1.2 1.2 0 0 1 1.2-1.2h3l1.3 1.5h5.3A1.2 1.2 0 0 1 14 5.5v1.3"
          stroke={color}
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M2.2 12.5l1.2-4.8A1 1 0 0 1 4.4 7h9.8a.8.8 0 0 1 .78 1l-1.1 4.5a1 1 0 0 1-.97.76H3a1 1 0 0 1-.8-.76z"
          stroke={color}
          strokeWidth="1.4"
          strokeLinejoin="round"
        />
      </svg>
    );
  }

  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M2 4.2A1.2 1.2 0 0 1 3.2 3h2.9l1.3 1.5h5.4A1.2 1.2 0 0 1 14 5.7v6.1a1.2 1.2 0 0 1-1.2 1.2H3.2A1.2 1.2 0 0 1 2 11.8V4.2z"
        stroke={color}
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function classifyFileKind(fileName: string, isSecret?: boolean): 'lock' | 'archive' | 'file' {
  const lower = fileName.toLowerCase();
  if (isSecret || lower.startsWith('.env') || lower.endsWith('.pem') || lower.endsWith('.key')) {
    return 'lock';
  }
  if (lower.endsWith('.rpa') || lower.endsWith('.zip') || lower.endsWith('.tar')) {
    return 'archive';
  }
  return 'file';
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
  const kind = classifyFileKind(fileName, isSecret);
  let color = 'var(--ag-icon)';
  if (isGuarded || kind === 'lock' || activeState === 'deleting') color = 'var(--ag-red-text)';
  else if (activeState === 'creating') color = 'var(--ag-green-text)';
  else if (activeState === 'writing') color = 'var(--ag-accent)';
  else if (activeState === 'reading') color = 'var(--ag-blue-text)';

  if (kind === 'lock') {
    return (
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect
          x="3.2"
          y="7.2"
          width="9.6"
          height="6.4"
          rx="1.4"
          stroke={color}
          strokeWidth="1.4"
        />
        <path
          d="M5.5 7.2V5.1a2.5 2.5 0 0 1 5 0v2.1"
          stroke={color}
          strokeWidth="1.4"
          strokeLinecap="round"
        />
      </svg>
    );
  }

  if (kind === 'archive') {
    return (
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect
          x="2.8"
          y="2.8"
          width="10.4"
          height="10.4"
          rx="1.4"
          stroke={color}
          strokeWidth="1.4"
        />
        <path
          d="M8 3.2v9.6M6.5 5.6h3M6.5 8.4h3"
          stroke={color}
          strokeWidth="1.3"
          strokeLinecap="round"
        />
      </svg>
    );
  }

  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M3.8 2.2h5.4l3.3 3.3v8a1 1 0 0 1-1 1H3.8a1 1 0 0 1-1-1V3.2a1 1 0 0 1 1-1z"
        stroke={color}
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
      <path
        d="M9 2.4v3.3h3.3"
        stroke={color}
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
