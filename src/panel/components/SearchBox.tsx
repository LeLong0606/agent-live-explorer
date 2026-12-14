import type { ChangeEvent } from 'react';

type Props = {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  ariaLabel: string;
  className?: string;
};

/** Compact search input (reuses the file-tree search styling); shrinks safely down to ~220px. */
export function SearchBox({ value, onChange, placeholder, ariaLabel, className }: Props) {
  return (
    <div className={`ag-tree-search ag-search-box ${className ?? ''}`.trim()}>
      <svg
        className="ag-search-icon"
        width="12"
        height="12"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        aria-hidden="true"
      >
        <circle cx="7" cy="7" r="4.5" />
        <path d="M10.5 10.5L14 14" strokeLinecap="round" />
      </svg>
      <input
        type="text"
        className="ag-tree-filter"
        value={value}
        placeholder={placeholder}
        aria-label={ariaLabel}
        spellCheck={false}
        onChange={(ev: ChangeEvent<HTMLInputElement>) => onChange(ev.target.value)}
      />
      {value && (
        <button
          type="button"
          className="ag-icon-btn"
          aria-label="Clear search"
          title="Clear"
          onClick={() => onChange('')}
        >
          ×
        </button>
      )}
    </div>
  );
}