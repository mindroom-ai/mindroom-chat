import { MAX_XLSX_PREVIEW_BYTES } from '../content/fileTextPreview';
import {
  columnLetter,
  MAX_TABLE_CELLS,
  MAX_TABLE_COLUMNS,
  MAX_TABLE_ROWS,
  MAX_TABLE_TEXT_CHARS,
  type TableData,
} from './tableData';
import { isSafeZipPath, openZip, ZipError, type ZipReader } from './zipReader';

const MAX_SHEETS = 50;
const MAX_SHARED_STRINGS = 200_000;
const MAX_CUSTOM_FORMATS = 1_024;
const MAX_FORMAT_CHARS = 1_024;
const MAX_CELL_STYLES = 65_536;
const XML_DECODER = new TextDecoder('utf-8', { fatal: true });
const INVALID = () => new ZipError('invalid');

export type XlsxWorkbook = {
  sheets: readonly { name: string }[];
  readSheet: (index: number, signal: AbortSignal) => Promise<TableData>;
};

function* elements(parent: Element | undefined, name: string): Generator<Element> {
  for (let el = parent?.firstElementChild; el; el = el.nextElementSibling) {
    if (el.localName === name) yield el;
  }
}

function child(parent: Element, name: string): Element | undefined {
  for (const el of elements(parent, name)) return el;
  return undefined;
}
const childText = (parent: Element, name: string): string | undefined =>
  child(parent, name)?.textContent ?? undefined;

async function optionalXml(
  zip: ZipReader,
  path: string,
  rootName: string,
  signal: AbortSignal
): Promise<Element | undefined> {
  const bytes = await zip.read(path, signal);
  signal.throwIfAborted();
  if (!bytes) return undefined;
  let source: string;
  try {
    source = XML_DECODER.decode(bytes);
  } catch {
    throw INVALID();
  }
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(source)) throw INVALID();
  const doc = new DOMParser().parseFromString(source, 'application/xml');
  if (
    doc.documentElement.localName !== rootName ||
    doc.getElementsByTagNameNS('*', 'parsererror').length
  )
    throw INVALID();
  return doc.documentElement;
}

async function xml(
  zip: ZipReader,
  path: string,
  rootName: string,
  signal: AbortSignal
): Promise<Element> {
  const root = await optionalXml(zip, path, rootName, signal);
  if (!root) throw INVALID();
  return root;
}

function richText(parent: Element): string {
  const runs: string[] = [];
  for (let part = parent.firstElementChild; part; part = part.nextElementSibling) {
    if (part.localName === 't') runs.push(part.textContent ?? '');
    if (part.localName === 'r') runs.push(childText(part, 't') ?? '');
  }
  return runs.join('');
}

function relatedPartPath(target: string, directory: string): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(target);
  } catch {
    return undefined;
  }
  const path = decoded.startsWith('/') ? decoded.slice(1) : `${directory}${decoded}`;
  return /[#?]/.test(path) || path.endsWith('/') || !isSafeZipPath(path) ? undefined : path;
}

async function workbookPath(zip: ZipReader, signal: AbortSignal): Promise<string> {
  const root = await optionalXml(zip, '_rels/.rels', 'Relationships', signal);
  for (const rel of elements(root, 'Relationship')) {
    if (
      !rel.getAttribute('Type')?.endsWith('/officeDocument') ||
      rel.getAttribute('TargetMode')?.toLowerCase() === 'external'
    )
      continue;
    const target = rel.getAttribute('Target');
    const path = target && relatedPartPath(target, '');
    if (path) return path;
  }
  return 'xl/workbook.xml';
}

function isBuiltInDateFormat(id: number): boolean {
  return (
    (id >= 14 && id <= 22) ||
    (id >= 27 && id <= 36) ||
    (id >= 45 && id <= 47) ||
    (id >= 50 && id <= 58)
  );
}

function isCustomDateFormat(format: string): boolean {
  for (let i = 0; i < format.length; i += 1) {
    const token = format.charAt(i);
    if (token === '\\' || token === '_' || token === '*') {
      i += 1;
    } else if (token === '"' || token === '[') {
      const end = format.indexOf(token === '[' ? ']' : '"', i + 1);
      if (end === -1) return false;
      // Brackets usually hold conditions or colors; [h], [mm], etc. mean elapsed time.
      if (token === '[' && /^(?:h+|m+|s+)$/i.test(format.slice(i + 1, end))) return true;
      i = end;
    } else if (/[ymdhs]/i.test(token)) return true;
  }
  return false;
}

function readDateStyles(root: Element | undefined): boolean[] {
  if (!root) return [];
  const formats = new Map<number, boolean>();
  const numFmts = child(root, 'numFmts');
  let count = 0;
  for (const fmt of elements(numFmts, 'numFmt')) {
    if (++count > MAX_CUSTOM_FORMATS) throw new ZipError('tooLarge');
    const id = Number(fmt.getAttribute('numFmtId')?.trim() || NaN);
    if (!Number.isFinite(id)) continue;
    const format = fmt.getAttribute('formatCode') ?? '';
    if (format.length > MAX_FORMAT_CHARS) throw new ZipError('tooLarge');
    formats.set(id, isCustomDateFormat(format));
  }
  const cellXfs = child(root, 'cellXfs');
  const dates: boolean[] = [];
  for (const xf of elements(cellXfs, 'xf')) {
    if (dates.length >= MAX_CELL_STYLES) throw new ZipError('tooLarge');
    const id = Number(xf.getAttribute('numFmtId'));
    dates.push(isBuiltInDateFormat(id) || formats.get(id) === true);
  }
  return dates;
}

const DAY_MS = 86_400_000;
function serialDate(serial: number, date1904: boolean): string | undefined {
  // Excel pretends 1900 had a Feb 29. Map that unrepresentable day back to Feb 28.
  const days = serial - Number(!date1904 && serial >= 60);
  const date = new Date(
    Date.UTC(date1904 ? 1904 : 1899, date1904 ? 0 : 11, date1904 ? 1 : 31) +
      Math.round(days * DAY_MS)
  );
  if (!Number.isFinite(date.getTime())) return undefined;
  const iso = date.toISOString();
  return Number.isInteger(serial) ? iso.split('T')[0] : iso;
}

function readCell(
  cell: Element,
  strings: readonly string[],
  dates: readonly boolean[],
  date1904: boolean
): string {
  const type = cell.getAttribute('t');
  if (type === 'inlineStr') {
    const inline = child(cell, 'is');
    return inline ? richText(inline) : '';
  }
  // In particular, ignore the formula element and use its cached value if present.
  const value = childText(cell, 'v');
  if (!value) return '';
  if (type === 's') return strings[Number(value)] ?? '';
  if (type === 'b') return value === '1' ? 'TRUE' : 'FALSE';
  if (type === 'e' || type === 'str' || type === 'd') return value;
  const number = Number(value);
  if (!Number.isFinite(number)) return value;
  if (dates[Number(cell.getAttribute('s'))]) return serialDate(number, date1904) ?? value;
  return String(Number(number.toPrecision(15)));
}

function columnIndex(letters: string): number {
  let n = 0;
  for (const letter of letters) {
    n = 26 * n + letter.charCodeAt(0) - 64;
    if (n > MAX_TABLE_COLUMNS) break;
  }
  return n - 1;
}

function parseSheet(
  root: Element,
  strings: readonly string[],
  dates: readonly boolean[],
  date1904: boolean
): TableData {
  const sheetData = child(root, 'sheetData');
  const cells: [row: number, column: number, value: string][] = [];
  let rowNumber = 0;
  let height = 0;
  let width = 0;
  let textChars = 0;
  let truncated = false;
  rows: for (const row of elements(sheetData, 'row')) {
    rowNumber = Number(row.getAttribute('r') ?? rowNumber + 1);
    if (!Number.isSafeInteger(rowNumber) || rowNumber < 1) throw INVALID();
    if (rowNumber > MAX_TABLE_ROWS) {
      truncated = true;
      break;
    }
    let column = -1;
    for (const cell of elements(row, 'c')) {
      const ref = cell.getAttribute('r');
      let y = rowNumber;
      if (ref !== null) {
        const coordinate = /^([A-Z]+)([1-9][0-9]*)$/.exec(ref);
        if (!coordinate?.[1] || !coordinate[2]) throw INVALID();
        column = columnIndex(coordinate[1]);
        y = Number(coordinate[2]);
      } else column += 1;
      const value = readCell(cell, strings, dates, date1904);
      if (!value) continue;
      if (column >= MAX_TABLE_COLUMNS) {
        truncated = true;
        continue;
      }
      const nextWidth = Math.max(width, column + 1);
      const nextHeight = Math.max(height, y);
      // A shared string costs its full length each time it appears in the table.
      if (
        y > MAX_TABLE_ROWS ||
        cells.length >= MAX_TABLE_CELLS ||
        nextWidth * nextHeight > MAX_TABLE_CELLS ||
        textChars + value.length > MAX_TABLE_TEXT_CHARS
      ) {
        truncated = true;
        break rows;
      }
      width = nextWidth;
      height = nextHeight;
      textChars += value.length;
      cells.push([y - 1, column, value]);
    }
  }
  const rows = Array.from({ length: height }, () => Array<string>(width).fill(''));
  for (const [row, column, value] of cells) {
    const target = rows[row];
    if (target) target[column] = value;
  }
  return { headers: Array.from({ length: width }, (_, i) => columnLetter(i)), rows, truncated };
}

export async function readXlsx(blob: Blob, signal: AbortSignal): Promise<XlsxWorkbook> {
  signal.throwIfAborted();
  if (blob.size > MAX_XLSX_PREVIEW_BYTES) throw new ZipError('tooLarge');
  const bytes = await blob.arrayBuffer();
  signal.throwIfAborted();
  const zip = openZip(bytes);
  const workbookFile = await workbookPath(zip, signal);
  const dirEnd = workbookFile.lastIndexOf('/') + 1;
  const directory = workbookFile.slice(0, dirEnd);
  const workbook = await xml(zip, workbookFile, 'workbook', signal);
  const relsFile = `${directory}_rels/${workbookFile.slice(dirEnd)}.rels`;
  const rels = await xml(zip, relsFile, 'Relationships', signal);
  const sheetRoot = child(workbook, 'sheets');
  if (!sheetRoot) throw INVALID();
  const epoch = child(workbook, 'workbookPr')?.getAttribute('date1904');
  const date1904 = epoch === '1' || epoch === 'true';
  const paths = new Map<string, string>();
  let stringsPath = `${directory}sharedStrings.xml`;
  let stylesPath = `${directory}styles.xml`;
  for (const rel of elements(rels, 'Relationship')) {
    if (rel.getAttribute('TargetMode')?.toLowerCase() === 'external') continue;
    const type = rel.getAttribute('Type');
    const part = type?.slice(type.lastIndexOf('/'));
    if (part !== '/worksheet' && part !== '/sharedStrings' && part !== '/styles') continue;
    const target = rel.getAttribute('Target');
    const path = target && relatedPartPath(target, directory);
    if (part === '/worksheet') {
      const id = rel.getAttribute('Id');
      if (!id || !path || paths.has(id)) throw INVALID();
      paths.set(id, path);
    } else if (path) {
      if (part === '/sharedStrings') stringsPath = path;
      else stylesPath = path;
    }
  }
  const sheets: { name: string; path: string }[] = [];
  let count = 0;
  for (const sheet of elements(sheetRoot, 'sheet')) {
    if (++count > MAX_SHEETS) throw new ZipError('tooLarge');
    const id = Array.from(sheet.attributes).find((attr) => attr.localName === 'id')?.value;
    const path = id && paths.get(id);
    if (path) sheets.push({ name: sheet.getAttribute('name') ?? '', path });
  }
  if (!sheets.length) throw INVALID();
  const shared = await optionalXml(zip, stringsPath, 'sst', signal);
  const strings: string[] = [];
  for (const str of elements(shared, 'si')) {
    if (strings.length >= MAX_SHARED_STRINGS) throw new ZipError('tooLarge');
    strings.push(richText(str));
  }
  const dates = readDateStyles(await optionalXml(zip, stylesPath, 'styleSheet', signal));
  return {
    sheets,
    async readSheet(index, sheetSignal) {
      const sheet = sheets[index];
      if (!sheet) throw INVALID();
      const root = await xml(zip, sheet.path, 'worksheet', sheetSignal);
      return parseSheet(root, strings, dates, date1904);
    },
  };
}
