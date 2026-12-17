import {
  MAX_TABLE_CELLS,
  MAX_TABLE_COLUMNS,
  MAX_TABLE_ROWS,
  MAX_TABLE_TEXT_CHARS,
  type TableData,
} from './tableData';

type Delimiter = ',' | ';' | '\t';
type ParseResult = { status: 'ok'; data: TableData } | { status: 'tooLarge' | 'invalid' };
const DELIMITERS = [',', ';', '\t'] as const;
const SNIFF_CHARS = 65_536;

function sniffDelimiters(text: string): { preferred: Delimiter; consistent: Delimiter[] } {
  const records: number[][] = [];
  let counts = [0, 0, 0];
  let quoted = false;
  let fieldStart = true;
  let recordStart = 0;
  const end = Math.min(text.length, SNIFF_CHARS);
  for (let i = 0; i < end && records.length < 20; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') i += 1;
        else quoted = false;
      }
      continue;
    }
    if (ch === '"' && fieldStart) {
      quoted = true;
      fieldStart = false;
    } else if (ch === '\r' || ch === '\n') {
      if (i > recordStart) records.push(counts);
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      counts = [0, 0, 0];
      fieldStart = true;
      recordStart = i + 1;
    } else {
      const column = ch === ',' ? 0 : ch === ';' ? 1 : ch === '\t' ? 2 : -1;
      if (column >= 0) counts[column] = (counts[column] ?? 0) + 1;
      fieldStart = column >= 0;
    }
  }
  if (!quoted && end === text.length && recordStart < end && records.length < 20)
    records.push(counts);
  const header = records[0];
  if (!header || records.length < 2) return { preferred: ',', consistent: [] };
  const consistent = DELIMITERS.filter(
    (_, i) => (header[i] ?? 0) > 0 && records.every((record) => record[i] === header[i])
  );
  // Keep ragged comma CSVs when every record uses commas; incidental commas may still fail parsing.
  const preferred =
    consistent.includes(',') || records.every((record) => (record[0] ?? 0) > 0)
      ? ','
      : (consistent[0] ?? ',');
  return { preferred, consistent };
}

/** Samples the delimiter before parsing records. The first record supplies headers. */
export function parseDelimitedText(source: string, kind: 'csv' | 'tsv'): ParseResult {
  if (source.length > MAX_TABLE_TEXT_CHARS) return { status: 'tooLarge' };
  let text = source.startsWith('\ufeff') ? source.slice(1) : source;
  const directive = /^sep=([,;\t])(?:\r\n?|\n|$)/i.exec(text);
  const declared = directive?.[1];
  if (directive) text = text.slice(directive[0].length);
  if (kind === 'tsv') return parseRecords(text, '\t');
  if (declared) return parseRecords(text, declared);
  const { preferred, consistent } = sniffDelimiters(text);
  const parsed = parseRecords(text, preferred);
  if (parsed.status !== 'invalid') return parsed;
  const alternative = consistent.find((delimiter) => delimiter !== preferred);
  return alternative ? parseRecords(text, alternative) : parsed;
}

function parseRecords(text: string, delimiter: string): ParseResult {
  const records: string[][] = [];
  let width = 0;
  let row: string[] = [];
  let cursor = 0;
  let truncated = false;
  while (cursor < text.length) {
    const keepField = row.length < MAX_TABLE_COLUMNS;
    let field = '';
    if (text[cursor] === '"') {
      const parts: string[] | undefined = keepField ? [] : undefined;
      let start = cursor + 1;
      for (;;) {
        const quote = text.indexOf('"', start);
        if (quote < 0) return { status: 'invalid' };
        if (text[quote + 1] !== '"') {
          parts?.push(text.slice(start, quote));
          cursor = quote + 1;
          break;
        }
        parts?.push(text.slice(start, quote + 1));
        start = quote + 2;
      }
      field = parts?.join('') ?? '';
      // Accept padding after a closed field, but never consume the TSV delimiter as padding.
      while (text[cursor] === ' ' || (delimiter !== '\t' && text[cursor] === '\t')) cursor += 1;
      const boundary = text[cursor];
      if (
        boundary !== undefined &&
        boundary !== delimiter &&
        boundary !== '\r' &&
        boundary !== '\n'
      )
        return { status: 'invalid' };
    } else {
      const start = cursor;
      while (
        cursor < text.length &&
        text[cursor] !== delimiter &&
        text[cursor] !== '\r' &&
        text[cursor] !== '\n'
      )
        cursor += 1;
      if (keepField) field = text.slice(start, cursor);
    }
    if (keepField) row.push(field);
    else truncated = true;
    if (text[cursor] === delimiter) {
      cursor += 1;
      if (cursor < text.length) continue;
      if (row.length < MAX_TABLE_COLUMNS) row.push('');
      else truncated = true;
    }
    const nextWidth = Math.max(width, row.length);
    if ((records.length + 1) * nextWidth > MAX_TABLE_CELLS) {
      truncated = true;
      break;
    }
    width = nextWidth;
    records.push(row);
    if (text[cursor] === '\r' && text[cursor + 1] === '\n') cursor += 1;
    cursor += 1;
    if (
      cursor < text.length &&
      (records.length > MAX_TABLE_ROWS || (records.length + 1) * width > MAX_TABLE_CELLS)
    ) {
      truncated = true;
      break;
    }
    row = [];
  }

  for (const record of records) while (record.length < width) record.push('');
  const [headers = [], ...rows] = records;
  return { status: 'ok', data: { headers, rows, truncated } };
}
