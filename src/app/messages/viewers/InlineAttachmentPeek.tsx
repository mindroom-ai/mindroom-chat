import { useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, Text } from 'folds';
import { revealDirectionControls } from '../../ui/directional';
import type { StructuredTextKind } from '../content/fileTextPreview';
import { parseDelimitedText } from './delimitedText';
import { parseJsonLines } from './jsonLines';
import { readJson } from './readJson';
import { COMPACT_TREE_CONTEXT, JsonTreeView } from './JsonTreeView';
import { MarkdownPage } from './MarkdownViewer';
import { columnLetter, type TableData } from './tableData';
import { displayCellText } from './tableCellText';
import * as css from './InlineAttachmentPeek.css';

const PEEK_ROWS = 5;

export type InlineAttachmentPeekProps = {
  kind: StructuredTextKind | 'markdown';
  name: string;
  text: string;
  fallback: ReactNode;
  onOpenFull: (opener: RefObject<HTMLButtonElement | null>) => void;
};

function BoundedPage({ children }: { children: ReactNode }) {
  const viewport = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const [clipped, setClipped] = useState(false);
  useLayoutEffect(() => {
    const el = viewport.current;
    const inner = content.current;
    if (!el || !inner) return undefined;
    const measure = () => setClipped(el.scrollHeight > el.clientHeight);
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    observer.observe(inner);
    return () => observer.disconnect();
  }, []);
  return (
    <div className={css.Page} ref={viewport} data-clipped={clipped || undefined}>
      <div ref={content}>{children}</div>
    </div>
  );
}

function TablePeek({ name, data }: { name: string; data: TableData }) {
  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Focus lets keyboard users scroll wide tables.
    <div className={css.TableViewport} tabIndex={0} role="region" aria-label={name}>
      <table className={css.Table}>
        <thead>
          <tr>
            {data.headers.map((header, column) => (
              <th key={column} scope="col">
                <bdi>{displayCellText(header || columnLetter(column))}</bdi>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {data.rows.slice(0, PEEK_ROWS).map((row, index) => (
            <tr key={index}>
              {data.headers.map((_, column) => (
                <td key={column}>
                  <bdi>{displayCellText(row[column] ?? '')}</bdi>
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function InlineAttachmentPeek({
  kind,
  name,
  text,
  fallback,
  onOpenFull,
}: InlineAttachmentPeekProps) {
  const { t } = useTranslation();
  const opener = useRef<HTMLButtonElement>(null);
  const valueLabel = t('sharedUi.attachmentViewer.jsonLineValue');
  const parsed = useMemo(() => {
    if (kind === 'markdown') return undefined;
    if (kind === 'json') return readJson(text);
    if (kind === 'jsonl') {
      const result = parseJsonLines(text, valueLabel);
      return result.status === 'ok' && result.invalidLines === 0 && result.data.headers.length > 1
        ? result.data
        : 'invalid';
    }
    const result = parseDelimitedText(text, kind);
    if (result.status !== 'ok') return 'invalid';
    const { data } = result;
    if (data.truncated || !data.rows.some((row) => row.some((cell) => cell.trim())))
      return 'invalid';
    return data;
  }, [kind, text, valueLabel]);
  if (typeof parsed === 'string') return fallback;

  const shownName = revealDirectionControls(name);
  const fullViewLabel = t('sharedUi.fileContent.fullView');
  const table = parsed && 'headers' in parsed ? parsed : undefined;
  const rows = table?.rows.length ?? 0;
  return (
    <div className={css.Peek}>
      {table ? (
        <TablePeek name={shownName} data={table} />
      ) : (
        <BoundedPage>
          {parsed && 'value' in parsed ? (
            <JsonTreeView value={parsed.value} context={COMPACT_TREE_CONTEXT} />
          ) : (
            <MarkdownPage text={text} compact />
          )}
        </BoundedPage>
      )}
      <div className={css.Footer}>
        {table && (
          <Text as="span" size="T200" priority="300">
            {rows > PEEK_ROWS
              ? t('sharedUi.attachmentViewer.peekShownRows', { shown: PEEK_ROWS, rows })
              : t('sharedUi.attachmentViewer.peekTotalRows', { rows })}
          </Text>
        )}
        <Button
          ref={opener}
          type="button"
          size="300"
          radii="300"
          fill="None"
          variant="Secondary"
          className={css.FullView}
          aria-label={shownName ? `${fullViewLabel}: ${shownName}` : fullViewLabel}
          data-message-disclosure-toggle=""
          onClick={() => onOpenFull(opener)}
        >
          {fullViewLabel}
        </Button>
      </div>
    </div>
  );
}
