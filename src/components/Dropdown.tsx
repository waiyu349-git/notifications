import React, {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';

export interface DropdownOption<T = string> {
  value: T;
  label: string;
  description?: string;
  disabled?: boolean;
}

export interface DropdownProps<T = string> {
  label: string;
  options: DropdownOption<T>[];
  value?: T;
  defaultValue?: T;
  onChange?: (value: T, option: DropdownOption<T>) => void;
  placeholder?: string;
  disabled?: boolean;
  searchable?: boolean;
  renderOption?: (option: DropdownOption<T>, state: { selected: boolean; active: boolean }) => React.ReactNode;
  maxMenuHeight?: number;
  optionHeight?: number;
}

interface MenuPosition {
  top: number;
  left: number;
  width: number;
  maxHeight: number;
  placement: 'bottom' | 'top';
}

const VIRTUALIZE_THRESHOLD = 40;

/**
 * Reusable Accessible Dropdown:
 * - Controlled (`value`) and uncontrolled (`defaultValue`) modes
 * - Full WAI-ARIA Listbox (or Combobox when `searchable`) semantics
 * - Keyboard navigation: ArrowUp/Down (skipping disabled), Home/End, Enter/Space, Escape, type-ahead
 * - Portal rendering with viewport collision handling (auto-flips above trigger if clipped)
 * - Automatic list virtualization for large option sets (> 40 items) with aria-setsize / aria-posinset
 */
export function Dropdown<T = string>({
  label,
  options,
  value,
  defaultValue,
  onChange,
  placeholder = 'Select an option',
  disabled = false,
  searchable = false,
  renderOption,
  maxMenuHeight = 260,
  optionHeight = 40,
}: DropdownProps<T>) {
  const baseId = useId();
  const labelId = `${baseId}-label`;
  const triggerId = `${baseId}-trigger`;
  const listboxId = `${baseId}-listbox`;

  const isControlled = value !== undefined;
  const [internalValue, setInternalValue] = useState<T | undefined>(defaultValue);
  const selectedValue = isControlled ? value : internalValue;

  const [isOpen, setIsOpen] = useState(false);
  const [searchText, setSearchText] = useState('');
  const [activeIndex, setActiveIndex] = useState<number>(-1);
  const [scrollTop, setScrollTop] = useState(0);
  const [menuPos, setMenuPos] = useState<MenuPosition | null>(null);

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const listboxRef = useRef<HTMLDivElement | null>(null);
  const typeAheadRef = useRef<{ buffer: string; timer: ReturnType<typeof setTimeout> | null }>({
    buffer: '',
    timer: null,
  });

  const filteredOptions = useMemo(() => {
    if (!searchable || !searchText.trim()) return options;
    const q = searchText.trim().toLowerCase();
    return options.filter(
      (opt) =>
        opt.label.toLowerCase().includes(q) ||
        (opt.description?.toLowerCase().includes(q) ?? false),
    );
  }, [options, searchable, searchText]);

  const selectedOption = useMemo(
    () => options.find((o) => Object.is(o.value, selectedValue)),
    [options, selectedValue],
  );

  const findNextEnabled = useCallback(
    (start: number, direction: 1 | -1): number => {
      if (filteredOptions.length === 0) return -1;
      let idx = start;
      for (let step = 0; step < filteredOptions.length; step++) {
        idx = (idx + direction + filteredOptions.length) % filteredOptions.length;
        if (!filteredOptions[idx].disabled) return idx;
      }
      return -1;
    },
    [filteredOptions],
  );

  const closeMenu = useCallback((restoreFocus = true) => {
    setIsOpen(false);
    setSearchText('');
    setScrollTop(0);
    if (restoreFocus) {
      requestAnimationFrame(() => triggerRef.current?.focus());
    }
  }, []);

  const openMenu = useCallback(
    (initialDirection?: 1 | -1) => {
      if (disabled) return;
      setIsOpen(true);
      const selectedIdx = filteredOptions.findIndex(
        (o) => !o.disabled && Object.is(o.value, selectedValue),
      );
      if (selectedIdx >= 0) {
        setActiveIndex(selectedIdx);
      } else if (initialDirection === -1) {
        setActiveIndex(findNextEnabled(0, -1));
      } else {
        setActiveIndex(findNextEnabled(-1, 1));
      }
    },
    [disabled, filteredOptions, selectedValue, findNextEnabled],
  );

  const selectOption = useCallback(
    (opt: DropdownOption<T>) => {
      if (opt.disabled) return;
      if (!isControlled) {
        setInternalValue(opt.value);
      }
      onChange?.(opt.value, opt);
      closeMenu(true);
    },
    [isControlled, onChange, closeMenu],
  );

  // Compute portal position with viewport collision handling (flips block & clamps inline)
  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const viewportHeight = window.innerHeight;
    const viewportWidth = window.innerWidth;
    const gap = 6;
    const spaceBelow = viewportHeight - rect.bottom - gap - 8;
    const spaceAbove = rect.top - gap - 8;
    const desiredHeight = Math.min(
      maxMenuHeight,
      Math.max(optionHeight, filteredOptions.length * optionHeight + (searchable ? 46 : 8)),
    );

    const openAbove = spaceBelow < desiredHeight && spaceAbove > spaceBelow;
    const availableHeight = Math.max(120, Math.min(maxMenuHeight, openAbove ? spaceAbove : spaceBelow));
    const width = Math.max(rect.width, 200);
    const left = Math.max(8, Math.min(rect.left, viewportWidth - width - 8));
    const top = openAbove ? Math.max(8, rect.top - availableHeight - gap) : rect.bottom + gap;

    setMenuPos({
      top,
      left,
      width,
      maxHeight: availableHeight,
      placement: openAbove ? 'top' : 'bottom',
    });
  }, [filteredOptions.length, maxMenuHeight, optionHeight, searchable]);

  useLayoutEffect(() => {
    if (!isOpen) return;
    updatePosition();
    const handleReposition = () => updatePosition();
    window.addEventListener('resize', handleReposition);
    window.addEventListener('scroll', handleReposition, true);
    return () => {
      window.removeEventListener('resize', handleReposition);
      window.removeEventListener('scroll', handleReposition, true);
    };
  }, [isOpen, updatePosition]);

  // Focus search input or listbox on open
  useEffect(() => {
    if (!isOpen) return;
    if (searchable) {
      searchInputRef.current?.focus();
    } else {
      listboxRef.current?.focus();
    }
  }, [isOpen, searchable]);

  // Outside click dismissal
  useEffect(() => {
    if (!isOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target)) return;
      if (listboxRef.current?.parentElement?.contains(target)) return;
      closeMenu(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [isOpen, closeMenu]);

  // Keep active option scrolled into view
  useEffect(() => {
    if (!isOpen || activeIndex < 0 || !listboxRef.current) return;
    const container = listboxRef.current;
    const itemTop = activeIndex * optionHeight;
    const itemBottom = itemTop + optionHeight;
    if (itemTop < container.scrollTop) {
      container.scrollTop = itemTop;
    } else if (itemBottom > container.scrollTop + container.clientHeight) {
      container.scrollTop = itemBottom - container.clientHeight;
    }
  }, [activeIndex, isOpen, optionHeight]);

  const handleTypeAhead = (key: string) => {
    const state = typeAheadRef.current;
    if (state.timer) clearTimeout(state.timer);
    state.buffer += key.toLowerCase();
    state.timer = setTimeout(() => {
      state.buffer = '';
    }, 500);

    const start = activeIndex >= 0 ? activeIndex : 0;
    for (let offset = 0; offset < filteredOptions.length; offset++) {
      const idx = (start + offset) % filteredOptions.length;
      const opt = filteredOptions[idx];
      if (!opt.disabled && opt.label.toLowerCase().startsWith(state.buffer)) {
        setActiveIndex(idx);
        return;
      }
    }
  };

  const handleTriggerKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      openMenu(1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      openMenu(-1);
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (isOpen) closeMenu(true);
      else openMenu(1);
    }
  };

  const handleMenuKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeMenu(true);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex((prev) => findNextEnabled(prev, 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((prev) => findNextEnabled(prev < 0 ? 0 : prev, -1));
    } else if (e.key === 'Home') {
      e.preventDefault();
      setActiveIndex(findNextEnabled(-1, 1));
    } else if (e.key === 'End') {
      e.preventDefault();
      setActiveIndex(findNextEnabled(0, -1));
    } else if (e.key === 'Enter' || (!searchable && e.key === ' ')) {
      e.preventDefault();
      if (activeIndex >= 0 && filteredOptions[activeIndex]) {
        selectOption(filteredOptions[activeIndex]);
      }
    } else if (e.key === 'Tab') {
      closeMenu(false);
    } else if (!searchable && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      handleTypeAhead(e.key);
    }
  };

  const shouldVirtualize = filteredOptions.length > VIRTUALIZE_THRESHOLD;
  const listViewportHeight = Math.min(
    (menuPos?.maxHeight ?? maxMenuHeight) - (searchable ? 46 : 8),
    Math.max(optionHeight, filteredOptions.length * optionHeight),
  );

  const visibleRange = useMemo(() => {
    if (!shouldVirtualize) {
      return { start: 0, end: filteredOptions.length - 1 };
    }
    const overscan = 4;
    const start = Math.max(0, Math.floor(scrollTop / optionHeight) - overscan);
    const count = Math.ceil(listViewportHeight / optionHeight);
    const end = Math.min(filteredOptions.length - 1, start + count + overscan * 2);
    return { start, end };
  }, [shouldVirtualize, filteredOptions.length, scrollTop, optionHeight, listViewportHeight]);

  const activeOptionId =
    isOpen && activeIndex >= 0 && filteredOptions[activeIndex]
      ? `${baseId}-opt-${activeIndex}`
      : undefined;

  const renderOptionNode = (opt: DropdownOption<T>, idx: number) => {
    const selected = Object.is(opt.value, selectedValue);
    const active = idx === activeIndex;
    return (
      <div
        key={`${idx}-${String(opt.value)}`}
        id={`${baseId}-opt-${idx}`}
        role="option"
        aria-selected={selected}
        aria-disabled={opt.disabled || undefined}
        aria-setsize={filteredOptions.length}
        aria-posinset={idx + 1}
        className={`dropdown-option ${selected ? 'is-selected' : ''} ${active ? 'is-active' : ''} ${
          opt.disabled ? 'is-disabled' : ''
        }`.trim()}
        style={
          shouldVirtualize
            ? {
                position: 'absolute',
                top: 0,
                left: 0,
                right: 0,
                height: `${optionHeight}px`,
                transform: `translateY(${idx * optionHeight}px)`,
              }
            : { minHeight: `${optionHeight}px` }
        }
        onMouseEnter={() => {
          if (!opt.disabled) setActiveIndex(idx);
        }}
        onMouseDown={(e) => {
          e.preventDefault();
          selectOption(opt);
        }}
      >
        {renderOption ? (
          renderOption(opt, { selected, active })
        ) : (
          <div className="dropdown-option-default">
            <span>{opt.label}</span>
            {opt.description && <span className="dropdown-option-desc">{opt.description}</span>}
          </div>
        )}
        {selected && (
          <span className="dropdown-check" aria-hidden="true">
            ✓
          </span>
        )}
      </div>
    );
  };

  return (
    <div className="dropdown-field">
      <span id={labelId} className="dropdown-label">
        {label}
      </span>
      <button
        ref={triggerRef}
        id={triggerId}
        type="button"
        disabled={disabled}
        className="dropdown-trigger"
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        aria-controls={isOpen ? listboxId : undefined}
        aria-labelledby={`${labelId} ${triggerId}`}
        onClick={() => (isOpen ? closeMenu(true) : openMenu(1))}
        onKeyDown={handleTriggerKeyDown}
      >
        <span className="dropdown-value">
          {selectedOption ? selectedOption.label : placeholder}
        </span>
        <span className="dropdown-caret" aria-hidden="true">
          {isOpen ? '▲' : '▼'}
        </span>
      </button>

      {isOpen &&
        menuPos &&
        createPortal(
          <div
            className={`dropdown-portal placement-${menuPos.placement}`}
            style={{
              position: 'fixed',
              top: `${menuPos.top}px`,
              left: `${menuPos.left}px`,
              width: `${menuPos.width}px`,
              maxHeight: `${menuPos.maxHeight}px`,
            }}
            onKeyDown={handleMenuKeyDown}
          >
            {searchable && (
              <div className="dropdown-search-wrap">
                <input
                  ref={searchInputRef}
                  type="text"
                  role="combobox"
                  aria-expanded={isOpen}
                  aria-controls={listboxId}
                  aria-activedescendant={activeOptionId}
                  aria-label={`Filter ${label}`}
                  className="dropdown-search"
                  placeholder="Type to filter..."
                  value={searchText}
                  onChange={(e) => {
                    setSearchText(e.target.value);
                    setActiveIndex(0);
                    setScrollTop(0);
                  }}
                />
              </div>
            )}

            <div
              ref={listboxRef}
              id={listboxId}
              role="listbox"
              aria-labelledby={labelId}
              aria-activedescendant={!searchable ? activeOptionId : undefined}
              tabIndex={searchable ? -1 : 0}
              className="dropdown-listbox"
              style={{
                maxHeight: `${listViewportHeight}px`,
                overflowY: 'auto',
                position: 'relative',
              }}
              onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
            >
              {filteredOptions.length === 0 ? (
                <div className="dropdown-empty">No matching options</div>
              ) : shouldVirtualize ? (
                <div
                  style={{
                    height: `${filteredOptions.length * optionHeight}px`,
                    position: 'relative',
                  }}
                >
                  {Array.from(
                    { length: Math.max(0, visibleRange.end - visibleRange.start + 1) },
                    (_, offset) => {
                      const idx = visibleRange.start + offset;
                      return renderOptionNode(filteredOptions[idx], idx);
                    },
                  )}
                </div>
              ) : (
                filteredOptions.map((opt, idx) => renderOptionNode(opt, idx))
              )}
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
