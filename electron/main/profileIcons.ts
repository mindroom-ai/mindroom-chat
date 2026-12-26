import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { nativeImage, type NativeImage } from 'electron';
import type { DesktopProfilePreset, DesktopProfileRecord } from '../../src/app/lib/desktopBridge';
import { atomicWrite, checkDirectory, containedPath, missing } from './profiles';

const clamp = (n: number, max = 1) => Math.max(0, Math.min(max, n));
const smooth = (min: number, max: number, n: number) => {
  const x = clamp((n - min) / (max - min));
  return x * x * (3 - 2 * x);
};
const hueShift = { cobalt: 44, emerald: -66, violet: 94, crimson: 166, graphite: 0 };

export function shiftBgraBuffer(
  buf: Buffer,
  order: 'bgra' | 'rgba',
  preset: DesktopProfilePreset
): Buffer {
  const out = Buffer.from(buf);
  if (preset === 'teal') return out;
  const red = order === 'bgra' ? 2 : 0;
  const blue = 2 - red;
  for (let i = 0; i < out.length; i += 4) {
    const a = buf[i + 3] ?? 0;
    if (!a) continue;
    const r = (buf[i + red] ?? 0) / a;
    const g = (buf[i + 1] ?? 0) / a;
    const b = (buf[i + blue] ?? 0) / a;
    const max = Math.max(r, g, b);
    const chroma = max - Math.min(r, g, b);
    if (!chroma) continue;
    const h =
      (60 *
        (max === r ? (g - b) / chroma : max === g ? 2 + (b - r) / chroma : 4 + (r - g) / chroma) +
        360) %
      360;
    // The real artwork peaks at 190–209°; even its bright cool reflections sit at 160–179°.
    // Gold peaks at 30–49°. Leave it (and neutral reflections) entirely unchanged.
    const weight =
      smooth(142, 171, h) * (1 - smooth(211, 235, h)) * smooth(0.06, 0.38, chroma / max);
    if (!weight) continue;
    const hue = (h + hueShift[preset] * weight + 360) % 360;
    const c = chroma * (preset === 'graphite' ? 1 - 0.91 * weight : 1);
    const channel = (n: number) => {
      const k = (n + hue / 60) % 6;
      return Math.round(clamp((max - c * Math.max(0, Math.min(k, 4 - k, 1))) * a, a));
    };
    out[i + red] = channel(5);
    out[i + 1] = channel(3);
    out[i + blue] = channel(1);
  }
  return out;
}

export const ART_SIZE = 412;
const ICON_SIZE = 512;
export function roundedRectCoverage(x: number, y: number): number {
  const half = ART_SIZE / 2;
  const radius = (ART_SIZE * 185) / 824;
  const dx = Math.abs(x + 0.5 - half) - (half - radius);
  const dy = Math.abs(y + 0.5 - half) - (half - radius);
  const sdf = Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - radius;
  return clamp(0.5 - sdf);
}

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const PNG_MAGIC = Buffer.from('89504e470d0a1a0a', 'hex');
function encodedDimensions(bytes: Buffer): [number, number] | undefined {
  if (
    bytes.length >= 24 &&
    bytes.subarray(0, 8).equals(PNG_MAGIC) &&
    bytes.toString('ascii', 12, 16) === 'IHDR'
  ) {
    return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
  }
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
  // Read JPEG's frame dimensions before handing potentially compressed large images to the decoder.
  for (let i = 2; i + 4 <= bytes.length && bytes[i] === 0xff;) {
    const marker = bytes[i + 1] ?? 0;
    if (marker === 0xff) {
      i += 1;
      continue;
    }
    if (marker === 0xda || marker === 0xd9) break;
    const length = bytes.readUInt16BE(i + 2);
    if (length < 2 || i + 2 + length > bytes.length) break;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker) && length >= 8) {
      return [bytes.readUInt16BE(i + 7), bytes.readUInt16BE(i + 5)];
    }
    i += 2 + length;
  }
  return undefined;
}
const validSize = (w: number, h: number) => w >= 64 && h >= 64 && w <= 8192 && h <= 8192;
export function readCustomImage(file: string): NativeImage {
  if (!/\.(png|jpe?g)$/i.test(file)) throw new Error('Invalid image file');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  let bytes: Buffer;
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.size > MAX_IMAGE_BYTES) throw new Error('Invalid image file');
    bytes = Buffer.alloc(info.size);
    if (fs.readSync(fd, bytes) !== bytes.length) throw new Error('Could not read image file');
  } finally {
    fs.closeSync(fd);
  }
  return decodeCustomImage(bytes);
}
function decodeCustomImage(bytes: Buffer): NativeImage {
  if (bytes.length > MAX_IMAGE_BYTES) throw new Error('Invalid image size');
  const size = encodedDimensions(bytes);
  if (!size || !validSize(...size)) throw new Error('Invalid image dimensions');
  const image = nativeImage.createFromBuffer(bytes);
  const { width, height } = image.getSize();
  if (image.isEmpty() || !validSize(width, height)) throw new Error('Cannot decode image');
  return image;
}
function prepareCustomIcon(image: NativeImage): NativeImage {
  const { width, height } = image.getSize();
  const side = Math.min(width, height);
  const crop = image.crop({
    x: Math.floor((width - side) / 2),
    y: Math.floor((height - side) / 2),
    width: side,
    height: side,
  });
  const pixels = crop.resize({ width: ART_SIZE, height: ART_SIZE, quality: 'best' }).toBitmap();
  const canvas = Buffer.alloc(ICON_SIZE * ICON_SIZE * 4);
  const margin = (ICON_SIZE - ART_SIZE) / 2;
  for (let y = 0; y < ART_SIZE; y += 1) {
    for (let x = 0; x < ART_SIZE; x += 1) {
      const coverage = roundedRectCoverage(x, y);
      const src = (y * ART_SIZE + x) * 4;
      const dest = ((y + margin) * ICON_SIZE + x + margin) * 4;
      for (let channel = 0; channel < 4; channel += 1) {
        canvas[dest + channel] = Math.round((pixels[src + channel] ?? 0) * coverage);
      }
    }
  }
  return nativeImage.createFromBitmap(canvas, { width: ICON_SIZE, height: ICON_SIZE });
}

export const validStageToken = (token: unknown): token is string =>
  typeof token === 'string' && /^[a-f0-9]{32}$/.test(token);

export function createProfileIcons(profilesDir: string, basePath: string) {
  const dir = path.join(profilesDir, 'icons');
  type Preview = { image: NativeImage; previewDataUrl: string };
  const cache = new Map<string, { preview: Preview; stamp?: string }>();
  const customSource = (fileName: string) => {
    try {
      checkDirectory(dir);
      const file = containedPath(dir, fileName);
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (stat?.isFile()) {
        return { file, stamp: `${stat.ino}:${stat.ctimeMs}:${stat.mtimeMs}:${stat.size}` };
      }
    } catch {
      // Unavailable or unsafe icon paths use the default preset.
    }
    return undefined;
  };
  const previewOf = (image: NativeImage): Preview => ({
    image,
    previewDataUrl: image.resize({ width: 128, height: 128, quality: 'best' }).toDataURL(),
  });
  const get = (icon: DesktopProfileRecord['icon']): Preview => {
    const key = icon.kind === 'preset' ? icon.preset : icon.fileName;
    const saved = cache.get(key);
    if (saved) return saved.preview;
    if (icon.kind === 'custom') {
      const source = customSource(icon.fileName);
      let preview = getPresetTeal();
      if (source) {
        try {
          const image = readCustomImage(source.file);
          if (!image.isEmpty()) preview = previewOf(image);
        } catch {
          // Keep the fallback until the file changes.
        }
      }
      // Cache the fallback too so a missing file becoming available triggers a refresh.
      cache.set(key, { preview, stamp: source?.stamp ?? '' });
      return preview;
    }
    const preview = previewOf(
      icon.preset === 'teal'
        ? nativeImage
            .createFromPath(basePath)
            .resize({ width: ICON_SIZE, height: ICON_SIZE, quality: 'best' })
        : nativeImage.createFromBitmap(
            shiftBgraBuffer(getPresetTeal().image.toBitmap(), 'bgra', icon.preset),
            { width: ICON_SIZE, height: ICON_SIZE }
          )
    );
    cache.set(key, { preview });
    return preview;
  };
  const getPresetTeal = (): Preview => get({ kind: 'preset', preset: 'teal' });
  const stagedFile = (token: string): string => {
    if (!validStageToken(token)) throw new Error('Invalid image token');
    checkDirectory(profilesDir);
    checkDirectory(dir);
    return containedPath(dir, `.staged-${token}.png`);
  };
  const prune = (profiles?: DesktopProfileRecord[]): void => {
    const referenced =
      profiles &&
      new Set(profiles.flatMap(({ icon }) => (icon.kind === 'custom' ? [icon.fileName] : [])));
    try {
      checkDirectory(dir);
      for (const file of fs.readdirSync(dir)) {
        const target = containedPath(dir, file);
        const oldStage =
          /^\.staged-[a-f0-9]{32}\.png$/.test(file) &&
          Date.now() - fs.lstatSync(target).mtimeMs > 86_400_000;
        if (
          oldStage ||
          (referenced &&
            /^[a-z0-9][a-z0-9_-]{0,47}-[a-f0-9]{16}\.png$/.test(file) &&
            !referenced.has(file))
        ) {
          fs.rmSync(target, { force: true });
          cache.delete(file);
        }
      }
    } catch (error) {
      if (!missing(error)) console.warn('Could not clean up desktop profile icons');
    }
  };
  const writeIcon = (id: string, png: Buffer): string => {
    const hash = createHash('sha256').update(png).digest('hex').slice(0, 16);
    const fileName = `${id}-${hash}.png`;
    checkDirectory(dir);
    fs.mkdirSync(dir, { recursive: true });
    atomicWrite(containedPath(dir, fileName), png);
    return fileName;
  };
  return {
    get,
    prune,
    refresh: (): boolean => {
      let changed = false;
      for (const [key, { stamp }] of cache) {
        if (stamp !== undefined && stamp !== (customSource(key)?.stamp ?? '')) {
          cache.delete(key);
          changed = true;
        }
      }
      return changed;
    },
    savePng: (id: string, png: Uint8Array) => {
      const bytes = Buffer.from(png.buffer, png.byteOffset, png.byteLength);
      if (!bytes.subarray(0, 8).equals(PNG_MAGIC)) throw new Error('Expected a PNG');
      return writeIcon(id, prepareCustomIcon(decodeCustomImage(bytes)).toPNG());
    },
    stage: (file: string) => {
      const image = prepareCustomIcon(readCustomImage(file));
      const stageToken = randomUUID().replaceAll('-', '');
      const target = stagedFile(stageToken);
      fs.mkdirSync(dir, { recursive: true });
      prune();
      atomicWrite(target, image.toPNG());
      return { stageToken, previewDataUrl: image.resize({ width: 128, height: 128 }).toDataURL() };
    },
    promote: (id: string, token: string) => {
      const staged = stagedFile(token);
      if (!fs.lstatSync(staged).isFile()) throw new Error('Invalid staged icon');
      const fileName = writeIcon(id, fs.readFileSync(staged));
      const consume = (): void => {
        try {
          fs.rmSync(staged, { force: true });
        } catch (error) {
          console.warn('Could not clean up staged desktop profile icon:', error);
        }
      };
      return { fileName, consume };
    },
  };
}
