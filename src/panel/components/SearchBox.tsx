import type { ChangeEvent, KeyboardEvent, RefObject } from 'react';

type Props = {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  ariaLabel: string;
  className?: string;
  onKeyDown?: (ev: KeyboardEvent<HTMLInputElement>) => void;
  inputRef?: RefObject<HTMLInputElement | null>;
  role?: 'combobox' | 'searchbox';
  ariaAutocomplete?: 'list' | 'none';
  ariaActiveDescendant?: string;
  ariaExpanded?: boolean;
  ariaControls?: string;
};

/** Compact search input (reuses the file-tree search styling); shrinks safely down to ~220px. */
export function SearchBox({
  value,
  onChange,
  placeholder,
  ariaLabel,
  className,
  onKeyDown,
  inputRef,
  role,
  ariaAutocomplete,
  ariaActiveDescendant,
  ariaExpanded,
  ariaControls,
}: Props) {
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
        ref={inputRef}
        type="text"
        role={role}
        className="ag-tree-filter"
        value={value}
        placeholder={placeholder}
        aria-label={ariaLabel}
        aria-autocomplete={ariaAutocomplete}
        aria-activedescendant={ariaActiveDescendant}
        aria-expanded={ariaExpanded}
        aria-controls={ariaControls}
        spellCheck={false}
        onChange={(ev: ChangeEvent<HTMLInputElement>) => onChange(ev.target.value)}
        onKeyDown={onKeyDown}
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