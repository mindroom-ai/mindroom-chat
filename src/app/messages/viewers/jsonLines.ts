import { exceedsTreeNodeLimit } from './jsonSourceTree';
import {
  MAX_TABLE_CELLS,
  MAX_TABLE_COLUMNS,
  MAX_TABLE_ROWS,
  MAX_TABLE_TEXT_CHARS,
  type TableData,
} from './tableData';

const MAX_NESTED_CHARS = 1_000;

type ParseResult =
  { status: 'ok'; data: TableData; invalidLines: number } | { status: 'tooLarge' | 'noObjects' };

function formatCell(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value !== null && typeof value === 'object') {
    if (exceedsTreeNodeLimit(value)) return Array.isArray(value) ? '[…]' : '{…}';
    const json = JSON.stringify(value);
    return json.length > MAX_NESTED_CHARS
      ? `${json.slice(0, MAX_NESTED_CHARS).replace(/[\uD800-\uDBFF]$/u, '')}…`
      : json;
  }
  return String(value);
}

/** First-seen keys determine columns; never look up or assign user keys on a prototype. */
export function parseJsonLines(text: string, valueLabel = 'value'): ParseResult {
  if (text.length > MAX_TABLE_TEXT_CHARS) return { status: 'tooLarge' };
  const keys = new Map<string, number>();
  const rows: string[][] = [];
  const scalarRows: [row: string[], value: string][] = [];
  let invalidLines = 0;
  let lineNumber = 0;
  let start = text.startsWith('\ufeff') ? 1 : 0;
  while (start < text.length) {
    const newline = text.indexOf('\n', start);
    const end = newline < 0 ? text.length : newline;
    const line = text.slice(start, end).trim();
    start = end + 1;
    lineNumber += 1;
    if (!line) continue;
    if (rows.length + invalidLines >= MAX_TABLE_ROWS) return { status: 'tooLarge' };
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      invalidLines += 1;
      continue;
    }
    const row = [String(lineNumber)];
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      for (const [key, cell] of Object.entries(value)) {
        let column = keys.get(key);
        if (column === undefined) {
          if (keys.size >= MAX_TABLE_COLUMNS) return { status: 'tooLarge' };
          column = keys.size + 1;
          keys.set(key, column);
        }
        row[column] = formatCell(cell);
      }
    } else {
      scalarRows.push([row, formatCell(value)]);
    }
    rows.push(row);
    if (rows.length * (keys.size + 1 + Number(scalarRows.length > 0)) > MAX_TABLE_CELLS)
      return { status: 'tooLarge' };
  }
  if (rows.length === scalarRows.length) return { status: 'noObjects' };
  const headers = ['#', ...keys.keys()];
  if (scalarRows.length) {
    const scalarColumn = headers.length;
    let label = valueLabel;
    while (keys.has(label)) label = `(${label})`;
    headers.push(label);
    for (const [row, value] of scalarRows) row[scalarColumn] = value;
  }
  return { status: 'ok', invalidLines, data: { headers, rows } };
}
