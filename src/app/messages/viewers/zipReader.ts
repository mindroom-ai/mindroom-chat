import { MAX_XLSX_PREVIEW_BYTES } from '../content/fileTextPreview';

const MIB = 1024 * 1024;
const MAX_ENTRY_BYTES = 25 * MIB;
const MAX_EXPANDED_BYTES = 50 * MIB;
const MAX_ENTRIES = 500;
const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const DESCRIPTOR = 0x08074b50;
const ZIP64_LOCATOR = 0x07064b50;
const ZIP64_SENTINEL = 0xffffffff;
const ENCRYPTED_FLAGS = 0x2041;
const DESCRIPTOR_FLAG = 0x08;

export type ZipErrorCode = 'invalid' | 'unsupported' | 'encrypted' | 'tooLarge';
export class ZipError extends Error {
  readonly code: ZipErrorCode;

  constructor(code: ZipErrorCode) {
    super(code);
    this.name = 'ZipError';
    this.code = code;
  }
}

type Entry = { offset: number; size: number; expanded: number; method: number; crc: number };
export type ZipReader = {
  read: (path: string, signal: AbortSignal) => Promise<Uint8Array | undefined>;
};

function check(condition: unknown, code: ZipErrorCode = 'invalid'): asserts condition {
  if (!condition) throw new ZipError(code);
}

export function isSafeZipPath(path: string): boolean {
  if (/[:\\]/.test(path)) return false;
  for (let i = 0; i < path.length; i += 1) if (path.charCodeAt(i) < 32) return false;
  return path
    .replace(/\/$/, '')
    .split('/')
    .every((part) => part && part !== '..' && part !== '.');
}

const crcTable = Uint32Array.from({ length: 256 }, (_, i) => {
  let value = i;
  for (let bit = 0; bit < 8; bit += 1) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  return value;
});

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crc >>> 8) ^ (crcTable[(crc ^ byte) & 0xff] ?? 0);
  return (crc ^ 0xffffffff) >>> 0;
}

async function inflate(
  compressed: Uint8Array<ArrayBuffer>,
  size: number,
  signal: AbortSignal
): Promise<Uint8Array> {
  let inflater: DecompressionStream;
  try {
    inflater = new globalThis.DecompressionStream('deflate-raw');
  } catch {
    throw new ZipError('unsupported');
  }
  const reader = new Blob([compressed]).stream().pipeThrough(inflater).getReader();
  const abort = () => {
    void reader.cancel(signal.reason).catch(() => undefined);
  };
  signal.addEventListener('abort', abort, { once: true });
  let offset = 0;
  const output = new Uint8Array(size);
  try {
    for (;;) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) break;
      check(offset + chunk.value.byteLength <= size, 'tooLarge');
      output.set(chunk.value, offset);
      offset += chunk.value.byteLength;
    }
    check(offset === size);
    return output;
  } catch (error) {
    if (signal.aborted || error instanceof ZipError) throw error;
    throw new ZipError('invalid');
  } finally {
    signal.removeEventListener('abort', abort);
    void reader.cancel().catch(() => undefined);
  }
}

/** Validate the whole archive directory without expanding anything, then read only requested parts. */
export function openZip(buffer: ArrayBuffer): ZipReader {
  check(buffer.byteLength <= MAX_XLSX_PREVIEW_BYTES, 'tooLarge');
  const view = new DataView(buffer);
  const u16 = (offset: number) => view.getUint16(offset, true);
  const u32 = (offset: number) => view.getUint32(offset, true);
  if (view.byteLength >= 4 && view.getUint32(0) === 0xd0cf11e0) throw new ZipError('encrypted');
  let end = view.byteLength - 22;
  while (end >= Math.max(0, view.byteLength - 22 - 0xffff)) {
    if (u32(end) === EOCD && end + 22 + u16(end + 20) === view.byteLength) break;
    end -= 1;
  }
  check(end >= Math.max(0, view.byteLength - 22 - 0xffff));
  check(end < 20 || u32(end - 20) !== ZIP64_LOCATOR, 'unsupported');
  const count = u16(end + 10);
  const directory = u32(end + 16);
  const directorySize = u32(end + 12);
  check(
    count !== 0xffff && directory !== ZIP64_SENTINEL && directorySize !== ZIP64_SENTINEL,
    'unsupported'
  );
  check(u16(end + 4) === 0 && u16(end + 6) === 0 && u16(end + 8) === count);
  check(count <= MAX_ENTRIES, 'tooLarge');
  check(directory + directorySize === end);

  const checkExtras = (start: number, length: number) => {
    const stop = start + length;
    let pos = start;
    while (pos < stop) {
      check(pos + 4 <= stop);
      const tag = u16(pos);
      check(tag !== 1, 'unsupported');
      check(tag !== 0x9901, 'encrypted');
      pos += 4 + u16(pos + 2);
      check(pos <= stop);
    }
  };
  const spans: { start: number; end: number }[] = [];
  const names = new Set<string>();
  const entries = new Map<string, Entry>();
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let cursor = directory;
  let total = 0;
  for (let i = 0; i < count; i += 1) {
    check(cursor + 46 <= end && u32(cursor) === CENTRAL);
    const flags = u16(cursor + 8);
    const method = u16(cursor + 10);
    const crc = u32(cursor + 16);
    const size = u32(cursor + 20);
    const expanded = u32(cursor + 24);
    const nameLength = u16(cursor + 28);
    const extraLength = u16(cursor + 30);
    const local = u32(cursor + 42);
    const nameStart = cursor + 46;
    const next = nameStart + nameLength + extraLength + u16(cursor + 32);
    check(next <= end && u16(cursor + 34) === 0);
    check(!(flags & ENCRYPTED_FLAGS), 'encrypted');
    check(method === 0 || method === 8, 'unsupported');
    check(
      size !== ZIP64_SENTINEL && expanded !== ZIP64_SENTINEL && local !== ZIP64_SENTINEL,
      'unsupported'
    );
    check(expanded <= MAX_ENTRY_BYTES && (total += expanded) <= MAX_EXPANDED_BYTES, 'tooLarge');
    check(expanded <= 256 * 1024 || expanded <= size * 100, 'tooLarge');
    check(method !== 0 || size === expanded);
    checkExtras(nameStart + nameLength, extraLength);
    const nameBytes = new Uint8Array(buffer, nameStart, nameLength);
    let path: string;
    try {
      path = decoder.decode(nameBytes);
    } catch {
      throw new ZipError('invalid');
    }
    check(isSafeZipPath(path) && !names.has(path));
    names.add(path);

    check(local + 30 <= directory && u32(local) === LOCAL);
    check(u16(local + 6) === flags && u16(local + 8) === method && u16(local + 26) === nameLength);
    const localExtraLength = u16(local + 28);
    const offset = local + 30 + nameLength + localExtraLength;
    let entryEnd = offset + size;
    check(entryEnd <= directory);
    check(nameBytes.every((byte, index) => byte === view.getUint8(local + 30 + index)));
    checkExtras(local + 30 + nameLength, localExtraLength);
    const hasDescriptor = !!(flags & DESCRIPTOR_FLAG);
    for (const [position, expected] of [
      [14, crc],
      [18, size],
      [22, expanded],
    ] as const) {
      const value = u32(local + position);
      check(value === expected || (hasDescriptor && value === 0));
    }
    if (hasDescriptor) {
      const matches = (position: number) =>
        position + 12 <= directory &&
        u32(position) === crc &&
        u32(position + 4) === size &&
        u32(position + 8) === expanded;
      if (entryEnd + 16 <= directory && u32(entryEnd) === DESCRIPTOR && matches(entryEnd + 4))
        entryEnd += 16;
      else {
        check(matches(entryEnd));
        entryEnd += 12;
      }
    }
    spans.push({ start: local, end: entryEnd });

    const lowerPath = path.toLowerCase();
    if (
      !path.endsWith('/') &&
      !lowerPath.startsWith('xl/media/') &&
      !lowerPath.endsWith('/vbaproject.bin') &&
      lowerPath !== 'vbaproject.bin'
    ) {
      entries.set(path, { size, expanded, method, offset, crc });
    }
    cursor = next;
  }
  check(cursor === end);
  let previousEnd = 0;
  for (const span of spans.sort((a, b) => a.start - b.start)) {
    check(span.start >= previousEnd);
    previousEnd = span.end;
  }

  return {
    async read(path, signal) {
      signal.throwIfAborted();
      const entry = entries.get(path);
      if (!entry) return undefined;
      const compressed = new Uint8Array(buffer, entry.offset, entry.size);
      const bytes =
        entry.method === 0 ? compressed : await inflate(compressed, entry.expanded, signal);
      signal.throwIfAborted();
      check(crc32(bytes) === entry.crc);
      return bytes;
    },
  };
}
