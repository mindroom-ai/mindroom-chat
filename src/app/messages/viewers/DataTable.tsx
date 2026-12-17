import {
  useDeferredValue,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual';
import { Icon, Icons } from 'folds';
import { isComposingKey } from '../../lib/keyboard';
import { documentIsRightToLeft, revealDirectionControls } from '../../ui/directional';
import { IconButton } from '../../ui/glass/GlassPrimitives';
import { TextField } from '../../ui/kit/TextField';
import { useCopyFeedback } from './useViewerCopyFeedback';
import { columnLetter, type TableData } from './tableData';
import * as css from './DataTable.css';

type Sort = { column: number; direction: 'ascending' | 'descending' };
type Cell = { row: number; column: number };
const cellId = (cell: Cell) => `${cell.row}:${cell.column}`;
const MAX_CELL_DISPLAY_CHARS = 4_096;

function displayCellText(value: string): string {
  const clipped = value.length > MAX_CELL_DISPLAY_CHARS;
  const preview = clipped
    ? value.slice(0, MAX_CELL_DISPLAY_CHARS).replace(/[\uD800-\uDBFF]$/u, '')
    : value;
  const singleLine = revealDirectionControls(preview).replace(/\r\n|[\r\n\u2028\u2029]/g, ' ↵ ');
  return clipped ? `${singleLine}…` : singleLine;
}

function visibleIndices(
  rows: TableData['rows'],
  query: string,
  sort: Sort | undefined,
  collator: Intl.Collator
): number[] {
  const order: number[] = [];
  rows.forEach((row, index) => {
    if (!query || row.some((cell) => revealDirectionControls(cell).toLowerCase().includes(query)))
      order.push(index);
  });
  if (!sort) return order;
  const values = rows.map((row) => (row[sort.column] ?? '').trim());
  const numeric = values.every((value) => !value || Number.isFinite(Number(value)));
  const direction = sort.direction === 'ascending' ? 1 : -1;
  return order.sort((a, b) => {
    const left = values[a] ?? '';
    const right = values[b] ?? '';
    if (!left || !right) return Number(!left) - Number(!right);
    return direction * (numeric ? Number(left) - Number(right) : collator.compare(left, right));
  });
}

function columnTracks(data: TableData, showRowNumbers: boolean): string {
  const sample = data.rows.slice(0, 40);
  const tracks = data.headers.map((header, index) => {
    const chars = Math.max(
      6,
      displayCellText(header).length,
      ...sample.map((row) => row[index]?.length ?? 0)
    );
    const width = Math.min(40, chars);
    return `minmax(clamp(6ch, calc(${width}ch + 1.5rem), 40ch), ${width}fr)`;
  });
  if (showRowNumbers) tracks.unshift('7ch');
  return tracks.join(' ');
}

/** A read-only table; only visible rows (and at most one focused row) are mounted. */
export function DataTable({
  name,
  data,
  showRowNumbers = false,
}: {
  name: string;
  data: TableData;
  showRowNumbers?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const viewport = useRef<HTMLDivElement>(null);
  const header = useRef<HTMLDivElement>(null);
  const [rowSize, setRowSize] = useState(32);
  const [query, setQuery] = useState('');
  const filter = useDeferredValue(query.trim().toLowerCase());
  const [sort, setSort] = useState<Sort>();
  const [headerColumn, setHeaderColumn] = useState(0);
  const [active, setActive] = useState<Cell>();
  const [hovered, setHovered] = useState<string>();
  const pendingFocus = useRef<Cell | undefined>(undefined);
  const collator = useMemo(
    () => new Intl.Collator(i18n.language || undefined, { numeric: true, sensitivity: 'base' }),
    [i18n.language]
  );
  const order = useMemo(
    () => visibleIndices(data.rows, filter, sort, collator),
    [data.rows, filter, sort, collator]
  );
  const { copiedId, copy } = useCopyFeedback('table');
  const tracks = useMemo(() => columnTracks(data, showRowNumbers), [data, showRowNumbers]);

  // All rows share the header's fixed rem height. Observing it also handles an in-place Page Zoom.
  useLayoutEffect(() => {
    const el = header.current;
    if (!el) return undefined;
    const measure = () => {
      const size = el.getBoundingClientRect().height;
      if (size > 0) setRowSize(size);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const focusedIndex = active?.row;
  const virtualizer = useVirtualizer({
    count: order.length,
    getScrollElement: () => viewport.current,
    estimateSize: () => rowSize,
    scrollMargin: rowSize,
    scrollPaddingStart: rowSize,
    overscan: 5,
    rangeExtractor: (range) => {
      const indices = defaultRangeExtractor(range);
      if (
        focusedIndex === undefined ||
        focusedIndex >= range.count ||
        indices.includes(focusedIndex)
      )
        return indices;
      return focusedIndex < range.startIndex
        ? [focusedIndex, ...indices]
        : [...indices, focusedIndex];
    },
  });
  useLayoutEffect(() => {
    virtualizer.measure();
  }, [rowSize, virtualizer]);
  useLayoutEffect(() => {
    virtualizer.scrollToOffset(0);
  }, [order, virtualizer]);
  const virtualRows = virtualizer.getVirtualItems();
  const tabCell = active ?? {
    row: virtualizer.range?.startIndex ?? virtualRows[0]?.index ?? 0,
    column: 0,
  };

  useLayoutEffect(() => {
    const next = pendingFocus.current;
    if (!next) return;
    const node = viewport.current?.querySelector<HTMLElement>(`[data-cell="${cellId(next)}"]`);
    if (!node) return;
    pendingFocus.current = undefined;
    node.focus({ preventScroll: true });
    node.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  });

  const lateralStep = (key: string) => {
    if (key !== 'ArrowLeft' && key !== 'ArrowRight') return 0;
    return (key === 'ArrowRight' ? 1 : -1) * (documentIsRightToLeft() ? -1 : 1);
  };
  const cellKeys = (event: KeyboardEvent<HTMLDivElement>, cell: Cell, value: string) => {
    if (
      event.target !== event.currentTarget ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      isComposingKey(event)
    )
      return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      copy(cellId(cell), value, event.currentTarget);
      return;
    }
    const dx = lateralStep(event.key);
    const dy = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    if (!dx && !dy && event.key !== 'Home' && event.key !== 'End') return;
    event.preventDefault();
    const row = Math.max(0, Math.min(order.length - 1, cell.row + dy));
    const column =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? data.headers.length - 1
          : Math.max(0, Math.min(data.headers.length - 1, cell.column + dx));
    if (row === cell.row && column === cell.column) return;
    pendingFocus.current = { row, column };
    setActive({ row, column });
  };

  const filterLabel = t('sharedUi.attachmentViewer.filterTable');
  const copyLabel = t('sharedUi.eventSourceViewer.copyValue');
  return (
    <div className={css.DataTable}>
      <div className={css.Toolbar}>
        <div className={css.Search}>
          <TextField
            type="search"
            className={css.FilterField}
            ariaLabel={filterLabel}
            placeholder={filterLabel}
            value={query}
            clear={
              query
                ? { label: t('commandPalette.clearSearch'), onClear: () => setQuery('') }
                : undefined
            }
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Escape' || !query || isComposingKey(event)) return;
              event.preventDefault();
              event.stopPropagation();
              setQuery('');
            }}
          />
        </div>
        <span role="status" className={css.Count}>
          {t('sharedUi.attachmentViewer.tableCounts', {
            rows: data.rows.length,
            columns: data.headers.length,
            matches: order.length,
          })}
        </span>
      </div>
      {data.truncated && (
        <div className={css.Banner}>{t('sharedUi.attachmentViewer.tableTruncated')}</div>
      )}
      <div ref={viewport} className={css.Viewport}>
        <div
          role="table"
          aria-label={revealDirectionControls(name)}
          aria-rowcount={order.length + 1}
          aria-colcount={data.headers.length + Number(showRowNumbers)}
          className={css.Table}
        >
          <div
            ref={header}
            role="row"
            aria-rowindex={1}
            className={css.StickyHeader}
            style={{ gridTemplateColumns: tracks }}
          >
            {showRowNumbers && (
              <div role="columnheader" className={css.Cell}>
                #
              </div>
            )}
            {data.headers.map((label, column) => {
              const direction = sort?.column === column ? sort.direction : 'none';
              return (
                <div key={column} role="columnheader" aria-sort={direction} className={css.Cell}>
                  <button
                    type="button"
                    className={css.SortButton}
                    data-sort-column={column}
                    tabIndex={headerColumn === column ? 0 : -1}
                    onFocus={() => setHeaderColumn(column)}
                    onClick={() =>
                      setSort(
                        direction === 'descending'
                          ? undefined
                          : {
                              column,
                              direction: direction === 'ascending' ? 'descending' : 'ascending',
                            }
                      )
                    }
                    onKeyDown={(event) => {
                      const step = lateralStep(event.key);
                      if (!step && event.key !== 'Home' && event.key !== 'End') return;
                      event.preventDefault();
                      const next =
                        event.key === 'Home'
                          ? 0
                          : event.key === 'End'
                            ? data.headers.length - 1
                            : (column + step + data.headers.length) % data.headers.length;
                      header.current
                        ?.querySelector<HTMLButtonElement>(`[data-sort-column="${next}"]`)
                        ?.focus();
                    }}
                  >
                    <span dir="auto" className={css.CellText}>
                      {displayCellText(label || columnLetter(column))}
                    </span>
                    <span aria-hidden="true">
                      {direction === 'ascending' ? '↑' : direction === 'descending' ? '↓' : ''}
                    </span>
                  </button>
                </div>
              );
            })}
          </div>
          <div
            role="rowgroup"
            className={css.Rows}
            style={{ blockSize: virtualizer.getTotalSize() }}
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget)) setActive(undefined);
            }}
          >
            {virtualRows.map(({ index, start }) => {
              const sourceIndex = order[index];
              const row = sourceIndex === undefined ? undefined : data.rows[sourceIndex];
              if (!row) return null;
              return (
                <div
                  key={index}
                  role="row"
                  aria-rowindex={index + 2}
                  className={css.VirtualRow}
                  style={{
                    gridTemplateColumns: tracks,
                    transform: `translateY(${start - rowSize}px)`,
                  }}
                >
                  {showRowNumbers && (
                    <div role="rowheader" className={css.Cell}>
                      {(sourceIndex ?? 0) + 1}
                    </div>
                  )}
                  {data.headers.map((_, column) => {
                    const cell = { row: index, column };
                    const id = cellId(cell);
                    const value = row[column] ?? '';
                    return (
                      // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- The roving cell handles keyboard navigation and copy.
                      <div
                        key={column}
                        role="cell"
                        data-cell={id}
                        className={css.Cell}
                        tabIndex={tabCell.row === index && tabCell.column === column ? 0 : -1}
                        onFocus={() => setActive(cell)}
                        onKeyDown={(event) => cellKeys(event, cell, value)}
                        onPointerEnter={() => setHovered(id)}
                        onPointerLeave={() => setHovered(undefined)}
                        aria-keyshortcuts="Enter Space"
                      >
                        <span dir="auto" className={css.CellText}>
                          {displayCellText(value)}
                        </span>
                        {(hovered === id ||
                          (active?.row === index && active.column === column)) && (
                          <IconButton
                            type="button"
                            size="300"
                            className={css.Copy}
                            tabIndex={-1}
                            aria-label={copyLabel}
                            title={copyLabel}
                            onPointerDown={(event) => event.preventDefault()}
                            onClick={(event) => copy(id, value, event.currentTarget)}
                          >
                            {copiedId === id ? (
                              <Icon size="50" src={Icons.Check} />
                            ) : (
                              <svg
                                width="0.75rem"
                                height="0.75rem"
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth={2}
                                aria-hidden="true"
                              >
                                <rect width="14" height="14" x="8" y="8" rx="2" />
                                <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
                              </svg>
                            )}
                          </IconButton>
                        )}
                      </div>
                    );
                  })}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
