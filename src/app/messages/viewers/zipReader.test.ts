import { describe, expect, it, vi } from 'vitest';
import { fixtureZip } from './zipFixture.test.shared';
import { openZip } from './zipReader';

const freshSignal = () => new AbortController().signal;
const parts = {
  'xl/workbook.xml': '<workbook/>',
  'xl/media/photo.png': 'ignore',
  'xl/vbaProject.bin': 'ignore',
};
const directoryStart = (bytes: Buffer) => bytes.readUInt32LE(bytes.length - 6);

describe('openZip', () => {
  it.each([{ deflate: false }, { deflate: true, descriptor: true }])(
    'reads validated ZIP entries (%j) but never extracts excluded parts',
    async (options) => {
      const zip = openZip(fixtureZip(parts, options).buffer);
      const signal = freshSignal();
      expect(new TextDecoder().decode(await zip.read('xl/workbook.xml', signal))).toBe(
        '<workbook/>'
      );
      await expect(zip.read('xl/media/photo.png', signal)).resolves.toBeUndefined();
      await expect(zip.read('xl/vbaProject.bin', signal)).resolves.toBeUndefined();
    }
  );

  it('rejects bad offsets, LFH inconsistencies, and bad payload integrity', async () => {
    const wrongOffset = fixtureZip(parts);
    wrongOffset.writeUInt32LE(1, directoryStart(wrongOffset) + 42);
    expect(() => openZip(wrongOffset.buffer)).toThrow(expect.objectContaining({ code: 'invalid' }));
    const wrongName = fixtureZip(parts);
    wrongName[30] = 0x7a;
    expect(() => openZip(wrongName.buffer)).toThrow(expect.objectContaining({ code: 'invalid' }));
    const badChecksum = fixtureZip(parts);
    badChecksum[30 + 'xl/workbook.xml'.length] = 0x21;
    await expect(
      openZip(badChecksum.buffer).read('xl/workbook.xml', freshSignal())
    ).rejects.toMatchObject({ code: 'invalid' });
  });

  it('refuses traversal, encryption, OLE2 and ZIP64 before extraction', () => {
    for (const path of ['../bad', 'xl/../bad', '/bad', 'C:/bad', 'xl\\bad']) {
      expect(() => openZip(fixtureZip({ [path]: 'text' }).buffer)).toThrow(
        expect.objectContaining({ code: 'invalid' })
      );
    }
    const encrypted = fixtureZip(parts);
    encrypted.writeUInt16LE(1, directoryStart(encrypted) + 8);
    expect(() => openZip(encrypted.buffer)).toThrow(expect.objectContaining({ code: 'encrypted' }));
    expect(() => openZip(new Uint8Array([0xd0, 0xcf, 0x11, 0xe0]).buffer)).toThrow(
      expect.objectContaining({ code: 'encrypted' })
    );
    const zip64 = fixtureZip(parts);
    zip64.writeUInt32LE(0xffffffff, directoryStart(zip64) + 24);
    expect(() => openZip(zip64.buffer)).toThrow(expect.objectContaining({ code: 'unsupported' }));
  });

  it('validates limits on file size, entry count, expanded size and compression ratio', () => {
    expect(() => openZip(new ArrayBuffer(25 * 1024 ** 2 + 1))).toThrow(
      expect.objectContaining({ code: 'tooLarge' })
    );
    const entries = Object.fromEntries(Array.from({ length: 501 }, (_, i) => [`part${i}`, '']));
    expect(() => openZip(fixtureZip(entries).buffer)).toThrow(
      expect.objectContaining({ code: 'tooLarge' })
    );
    const compressed = fixtureZip({ 'xl/large.xml': 'x'.repeat(300_000) }, { deflate: true });
    expect(() => openZip(compressed.buffer)).toThrow(expect.objectContaining({ code: 'tooLarge' }));
    const expanded = fixtureZip(parts);
    expanded.writeUInt32LE(25 * 1024 ** 2 + 1, directoryStart(expanded) + 24);
    expect(() => openZip(expanded.buffer)).toThrow(expect.objectContaining({ code: 'tooLarge' }));
  });

  it('enforces the declared limit on actual inflate output and cancels a pending read', async () => {
    const deflated = fixtureZip({ part: 'x'.repeat(8000) }, { deflate: true });
    const cd = directoryStart(deflated);
    deflated.writeUInt32LE(10, cd + 24);
    deflated.writeUInt32LE(10, 22);
    const zip = openZip(deflated.buffer);
    await expect(zip.read('part', freshSignal())).rejects.toMatchObject({ code: 'tooLarge' });
    const controller = new AbortController();
    const pending = zip.read('part', controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('reports unsupported native raw deflate without blocking stored entries', async () => {
    const deflated = openZip(fixtureZip(parts, { deflate: true }).buffer);
    vi.stubGlobal('DecompressionStream', undefined);
    try {
      await expect(deflated.read('xl/workbook.xml', freshSignal())).rejects.toMatchObject({
        code: 'unsupported',
      });
      await expect(
        openZip(fixtureZip(parts).buffer).read('xl/workbook.xml', freshSignal())
      ).resolves.toBeDefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
