import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DESKTOP_PROFILE_PRESETS } from '../../src/app/lib/desktopBridge';
import {
  ART_SIZE,
  createProfileIcons,
  readCustomImage,
  roundedRectCoverage,
  shiftBgraBuffer,
} from './profileIcons';

const { nativeImage } = vi.hoisted(() => {
  const image = {
    getSize: () => ({ width: 1024, height: 512 }),
    isEmpty: () => false,
    toBitmap: () => Buffer.alloc(412 * 412 * 4, 128),
    toPNG: () => Buffer.from('encoded PNG'),
    toDataURL: () => 'data:image/png;base64,cHJldmlldw==',
    crop: vi.fn(() => image),
    resize: vi.fn(() => image),
  };
  return {
    nativeImage: {
      createFromBuffer: vi.fn(() => image),
      createFromBitmap: vi.fn(
        (_pixels: Buffer, _options: { width: number; height: number }) => image
      ),
      createFromPath: vi.fn(() => image),
    },
  };
});
vi.mock('electron', () => ({ nativeImage }));
let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'mindroom-profile-icons-'));
  vi.clearAllMocks();
});
afterEach(() => fs.rmSync(root, { force: true, recursive: true }));

const bgra = (rgba: Buffer): Buffer => {
  const out = Buffer.from(rgba);
  for (let i = 0; i < rgba.length; i += 4) {
    out[i] = rgba[i + 2]!;
    out[i + 2] = rgba[i]!;
  }
  return out;
};

it('recolors only cool glass in either byte order, preserving warm glow, alpha and grayscale', () => {
  const rgba = Buffer.from([
    10,
    78,
    120,
    128, // Cool edge, premultiplied alpha.
    250,
    151,
    45,
    255, // Gold glow.
    50,
    50,
    50,
    80, // Neutral reflection.
    0,
    0,
    0,
    0,
  ]);
  const original = Buffer.from(rgba);
  const colors = DESKTOP_PROFILE_PRESETS.map((preset) => {
    const shifted = shiftBgraBuffer(rgba, 'rgba', preset);
    expect(bgra(shifted)).toEqual(shiftBgraBuffer(bgra(rgba), 'bgra', preset));
    expect(shifted.subarray(4)).toEqual(rgba.subarray(4));
    expect(shifted[3]).toBe(128);
    expect(Math.max(...shifted.subarray(0, 3))).toBeLessThanOrEqual(128);
    return shifted.toString('hex');
  });
  expect(colors[0]).toBe(original.toString('hex'));
  expect(new Set(colors).size).toBe(DESKTOP_PROFILE_PRESETS.length);
  expect(rgba).toEqual(original);
});

it('rounds the correct corner radius with symmetric antialiasing', () => {
  expect(roundedRectCoverage(0, 0)).toBe(0);
  expect(roundedRectCoverage(0, ART_SIZE / 2)).toBe(1);
  const aa = roundedRectCoverage(26, 27);
  expect(aa).toBeGreaterThan(0);
  expect(aa).toBeLessThan(1);
  expect(roundedRectCoverage(ART_SIZE - 27, ART_SIZE - 28)).toBeCloseTo(aa);
});

const pngHeader = (w: number, h: number) => {
  const bytes = Buffer.alloc(24);
  Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(bytes);
  bytes.writeUInt32BE(w, 16);
  bytes.writeUInt32BE(h, 20);
  return bytes;
};
it('rejects non-PNG/JPEG, oversized files and invalid dimensions before decode', () => {
  const file = path.join(root, 'image.png');
  for (const bytes of [
    Buffer.from('RIFF....WEBP'),
    pngHeader(63, 64),
    pngHeader(8193, 64),
    pngHeader(64, 8193),
  ]) {
    fs.writeFileSync(file, bytes);
    expect(() => readCustomImage(file)).toThrow();
  }
  fs.truncateSync(file, 10 * 1024 * 1024 + 1);
  expect(() => readCustomImage(file)).toThrow();
  expect(nativeImage.createFromBuffer).not.toHaveBeenCalled();
});

it('passes a PNG header with two 8192-pixel sides to the decoder', () => {
  const file = path.join(root, 'image.png');
  const bytes = pngHeader(8192, 8192);
  fs.writeFileSync(file, bytes);
  expect(readCustomImage(file).isEmpty()).toBe(false);
  expect(nativeImage.createFromBuffer).toHaveBeenCalledExactlyOnceWith(bytes);
});

it('checks JPEG frame dimensions before passing the file to nativeImage', () => {
  const file = path.join(root, 'image.jpeg');
  const frame = Buffer.from('ffd8ffc0000b080100020001011100ffd9', 'hex');
  fs.writeFileSync(file, frame);
  expect(readCustomImage(file).isEmpty()).toBe(false);
  expect(nativeImage.createFromBuffer).toHaveBeenCalledOnce();
  frame.writeUInt16BE(8193, 9);
  fs.writeFileSync(file, frame);
  expect(() => readCustomImage(file)).toThrow();
  expect(nativeImage.createFromBuffer).toHaveBeenCalledOnce();
});

it('invalidates a cached fallback when a custom icon is restored and the image when it is removed', () => {
  const icons = createProfileIcons(root, '/base.png');
  const icon = { kind: 'custom', fileName: 'work-0123456789abcdef.png' } as const;
  const fallback = icons.get({ kind: 'preset', preset: 'teal' });
  expect(icons.get(icon)).toBe(fallback);
  expect(icons.refresh()).toBe(false);

  const dir = path.join(root, 'icons');
  fs.mkdirSync(dir);
  const file = path.join(dir, icon.fileName);
  fs.writeFileSync(file, pngHeader(512, 512));
  expect(icons.refresh()).toBe(true);
  const custom = icons.get(icon);
  expect(custom).not.toBe(fallback);
  expect(nativeImage.createFromBuffer).toHaveBeenCalledOnce();
  expect(icons.refresh()).toBe(false);
  expect(icons.get(icon)).toBe(custom);

  fs.rmSync(file);
  expect(icons.refresh()).toBe(true);
  expect(icons.get(icon)).toBe(fallback);
});

it('stages a centered transparent icon and atomically promotes only an opaque token', () => {
  const file = path.join(root, 'image.png');
  fs.writeFileSync(file, pngHeader(1024, 512));
  const dir = path.join(root, 'profiles');
  const icons = createProfileIcons(dir, '/base.png');
  const { stageToken, previewDataUrl } = icons.stage(file);
  const iconsDir = path.join(dir, 'icons');
  const created = nativeImage.createFromBitmap.mock.lastCall;
  expect(created?.[1]).toEqual({ width: 512, height: 512 });
  expect(created?.[0][0]).toBe(0);
  expect(created?.[0][(256 * 512 + 256) * 4 + 3]).toBe(128);
  expect(nativeImage.createFromBuffer.mock.results[0]?.value.crop).toHaveBeenCalledWith({
    x: 256,
    y: 0,
    width: 512,
    height: 512,
  });
  expect(previewDataUrl).toMatch(/^data:image\/png;base64,/);
  expect(() => icons.promote('work', '../image')).toThrow();
  const { fileName, consume } = icons.promote('work', stageToken);
  expect(fileName).toMatch(/^work-[a-f0-9]{16}\.png$/);
  expect(fs.readdirSync(iconsDir).sort()).toEqual([`.staged-${stageToken}.png`, fileName]);
  consume();
  expect(fs.readdirSync(iconsDir)).toEqual([fileName]);
  const stale = path.join(iconsDir, `.staged-${'a'.repeat(32)}.png`);
  fs.writeFileSync(stale, 'old');
  fs.utimesSync(stale, 0, 0);
  icons.prune([]);
  expect(fs.readdirSync(iconsDir)).toEqual([]);
});
