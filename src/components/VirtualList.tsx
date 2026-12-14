import React, { useEffect, useMemo, useRef, useState } from 'react';

export interface VirtualListProps<T> {
  items: T[];
  itemHeight: number;
  height: number;
  overscan?: number;
  getKey: (item: T, index: number) => string | number;
  renderItem: (item: T, index: number) => React.ReactNode;
  onVisibleRangeChange?: (startIndex: number, endIndex: number) => void;
  role?: string;
  ariaLabel?: string;
  className?: string;
  scrollRef?: React.RefObject<HTMLDivElement | null>;
}

/**
 * Fixed-height windowed virtualizer keeping DOM nodes constant for large lists.
 * Optionally emits [startIndex, endIndex] so features like Friends Presence can
 * subscribe strictly to visible items.
 */
export function VirtualList<T>({
  items,
  itemHeight,
  height,
  overscan = 4,
  getKey,
  renderItem,
  onVisibleRangeChange,
  role,
  ariaLabel,
  className = '',
  scrollRef,
}: VirtualListProps<T>) {
  const internalRef = useRef<HTMLDivElement | null>(null);
  const containerRef = scrollRef ?? internalRef;
  const [scrollTop, setScrollTop] = useState(0);

  const totalHeight = items.length * itemHeight;

  const { startIndex, endIndex } = useMemo(() => {
    if (items.length === 0) return { startIndex: 0, endIndex: -1 };
    const start = Math.max(0, Math.floor(scrollTop / itemHeight) - overscan);
    const visibleCount = Math.ceil(height / itemHeight);
    const end = Math.min(items.length - 1, start + visibleCount + overscan * 2);
    return { startIndex: start, endIndex: end };
  }, [items.length, scrollTop, itemHeight, height, overscan]);

  useEffect(() => {
    if (onVisibleRangeChange && endIndex >= startIndex) {
      onVisibleRangeChange(startIndex, endIndex);
    }
  }, [startIndex, endIndex, onVisibleRangeChange]);

  const visibleSlice = useMemo(() => {
    if (endIndex < startIndex) return [];
    const nodes: React.ReactNode[] = [];
    for (let i = startIndex; i <= endIndex; i++) {
      const item = items[i];
      nodes.push(
        <div
          key={getKey(item, i)}
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            right: 0,
            height: `${itemHeight}px`,
            transform: `translateY(${i * itemHeight}px)`,
          }}
        >
          {renderItem(item, i)}
        </div>,
      );
    }
    return nodes;
  }, [items, startIndex, endIndex, itemHeight, getKey, renderItem]);

  return (
    <div
      ref={containerRef}
      role={role}
      aria-label={ariaLabel}
      className={`virtual-list ${className}`.trim()}
      style={{ height: `${height}px`, overflowY: 'auto', position: 'relative' }}
      onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
    >
      <div style={{ height: `${totalHeight}px`, position: 'relative' }}>{visibleSlice}</div>
    </div>
  );
}
