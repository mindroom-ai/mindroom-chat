// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  installMemoryHooks,
  readMediaMemory,
  readWasmMemoryMb,
  setFrameCanvasMemory,
} from './mediaMemory';

// A module that exports one memory of 16 pages (1 MiB).
const WASM_WITH_MEMORY = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x05, 0x03, 0x01, 0x00, 0x10, 0x07, 0x07, 0x01,
  0x03, 0x6d, 0x65, 0x6d, 0x02, 0x00,
]);

let nextUrl = 0;
const createObjectURL = vi.fn(() => `blob:test/${(nextUrl += 1)}`);
const revokeObjectURL = vi.fn();

describe('media memory', () => {
  let uninstall: () => void;

  beforeEach(() => {
    // jsdom has no object URLs; the hooks wrap whatever the page has when they install.
    Object.assign(URL, { createObjectURL, revokeObjectURL });
    createObjectURL.mockClear();
    uninstall = installMemoryHooks();
    // A second install while installed changes nothing.
    expect(installMemoryHooks()).toBe(uninstall);
  });

  afterEach(() => {
    uninstall();
    document.body.replaceChildren();
  });

  it('puts the original functions back and forgets what it saw once uninstalled', async () => {
    const { instantiate, instantiateStreaming } = WebAssembly;
    await WebAssembly.instantiate(WASM_WITH_MEMORY);
    URL.createObjectURL(new Blob(['x']));

    uninstall();

    expect(URL.createObjectURL).toBe(createObjectURL);
    expect(URL.revokeObjectURL).toBe(revokeObjectURL);
    expect(WebAssembly.instantiate).not.toBe(instantiate);
    expect(WebAssembly.instantiateStreaming).not.toBe(instantiateStreaming);
    expect(readWasmMemoryMb()).toBeUndefined();
    expect(readMediaMemory()).toMatchObject({ object_urls: 0, object_url_mb: 0 });
  });

  it('reports no WebAssembly memory before a module loads, then the size of its memory', async () => {
    expect(readWasmMemoryMb()).toBeUndefined();

    const { instance } = await WebAssembly.instantiate(WASM_WITH_MEMORY);
    expect(readWasmMemoryMb()).toBe(1);

    // Growing memory is what the crypto module does; the gauge follows it.
    (instance.exports.mem as WebAssembly.Memory).grow(16);
    expect(readWasmMemoryMb()).toBe(2);

    // An instance made from a compiled module counts too.
    const fromModule = await WebAssembly.instantiate(await WebAssembly.compile(WASM_WITH_MEMORY));
    expect(readWasmMemoryMb()).toBe(3);

    // The crypto module loads this way.
    const streamed = await WebAssembly.instantiateStreaming(
      new Response(WASM_WITH_MEMORY, { headers: { 'Content-Type': 'application/wasm' } })
    );
    expect(readWasmMemoryMb()).toBe(4);
    // Kept alive to here: a collected instance's memory leaves the count.
    expect([instance, fromModule, streamed]).toHaveLength(3);
  });

  it('records nothing from a load or a kept wrapper that finishes after uninstall', async () => {
    const pending = WebAssembly.instantiate(WASM_WITH_MEMORY);
    const keptCreate = URL.createObjectURL;
    const keptInstantiate = WebAssembly.instantiate;
    uninstall();
    await pending;
    keptCreate(new Blob(['x']));
    await keptInstantiate(WASM_WITH_MEMORY);

    expect(readWasmMemoryMb()).toBeUndefined();
    expect(readMediaMemory()).toMatchObject({ object_urls: 0 });
  });

  it('counts a memory once, however many exports or instances share it', async () => {
    const { instance } = await WebAssembly.instantiate(WASM_WITH_MEMORY);
    const shared = instance.exports.mem as WebAssembly.Memory;
    // Imports `env.mem` and exports it under two names.
    await WebAssembly.instantiate(
      new Uint8Array([
        0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x02, 0x0c, 0x01, 0x03, 0x65, 0x6e, 0x76,
        0x03, 0x6d, 0x65, 0x6d, 0x02, 0x00, 0x10, 0x07, 0x09, 0x02, 0x01, 0x61, 0x02, 0x00, 0x01,
        0x62, 0x02, 0x00,
      ]),
      { env: { mem: shared } }
    );

    expect(readWasmMemoryMb()).toBe(1);
  });

  it('passes revocations through unchanged and forgets a URL given as a URL object', () => {
    const url = URL.createObjectURL(new Blob([new Uint8Array(1024 * 1024)]));

    URL.revokeObjectURL(new URL(url) as unknown as string);
    expect(readMediaMemory()).toMatchObject({ object_urls: 0, object_url_mb: 0 });

    (URL.revokeObjectURL as () => void)();
    expect(revokeObjectURL).toHaveBeenLastCalledWith();
  });

  it('converts a revoked argument once', () => {
    const url = URL.createObjectURL(new Blob(['x']));
    let calls = 0;
    const once = {
      toString: () => {
        calls += 1;
        if (calls > 1) throw new Error('converted twice');
        return url;
      },
    };

    expect(() => URL.revokeObjectURL(once as unknown as string)).not.toThrow();
    expect(revokeObjectURL).toHaveBeenLastCalledWith(url);
    expect(readMediaMemory()).toMatchObject({ object_urls: 0 });
  });

  it('measures a blob made in another realm', () => {
    // A blob from a same-origin frame is not an instance of this page's Blob.
    const blob = new Blob([new Uint8Array(1024 * 1024)]);
    Object.setPrototypeOf(blob, Object.prototype);

    URL.createObjectURL(blob);
    expect(readMediaMemory()).toMatchObject({ object_urls: 1, object_url_mb: 1 });
  });

  it('returns the URL even when the blob cannot be measured', () => {
    const blob = new Blob(['x']);
    Object.defineProperty(blob, 'size', {
      get: () => {
        throw new Error('no size');
      },
    });

    expect(URL.createObjectURL(blob)).toMatch(/^blob:test\//);
    expect(readMediaMemory()).toMatchObject({ object_urls: 1, object_url_mb: 0 });
  });

  it('counts live object URLs and the bytes of their blobs until they are revoked', () => {
    const before = readMediaMemory();
    const url = URL.createObjectURL(new Blob([new Uint8Array(3 * 1024 * 1024)]));
    URL.createObjectURL(new Blob([new Uint8Array(1024 * 1024)]));

    expect(createObjectURL).toHaveBeenCalledTimes(2);
    expect(readMediaMemory()).toMatchObject({
      object_urls: before.object_urls + 2,
      object_url_mb: before.object_url_mb + 4,
    });

    URL.revokeObjectURL(url);
    expect(revokeObjectURL).toHaveBeenCalledWith(url);
    expect(readMediaMemory()).toMatchObject({
      object_urls: before.object_urls + 1,
      object_url_mb: before.object_url_mb + 1,
    });
  });

  it('estimates decoded images and canvases in the document, and counts media elements', () => {
    const loaded = document.createElement('img');
    // The same avatar shown twice is decoded once.
    const again = document.createElement('img');
    [loaded, again].forEach((image) =>
      Object.defineProperties(image, {
        complete: { value: true },
        currentSrc: { value: 'blob:test/avatar' },
        naturalWidth: { value: 1024 },
        naturalHeight: { value: 512 },
      })
    );
    const loading = document.createElement('img');
    Object.defineProperty(loading, 'complete', { value: false });
    const canvas = document.createElement('canvas');
    canvas.width = 512;
    canvas.height = 1024;
    document.body.append(
      loaded,
      again,
      loading,
      canvas,
      document.createElement('video'),
      document.createElement('audio')
    );

    expect(readMediaMemory()).toMatchObject({
      images: 3,
      image_decoded_mb: 2,
      canvases: 1,
      canvas_mb: 2,
      media_elements: 2,
    });
  });

  it('sums connected frame reports with document canvases without memory hooks', () => {
    uninstall();
    const canvas = document.createElement('canvas');
    canvas.width = 512;
    canvas.height = 512;
    document.body.append(canvas);
    const appendFrame = () => {
      const frame = document.body.appendChild(document.createElement('iframe'));
      frame.setAttribute('data-canvas-frame', '');
      frame.contentDocument!.body.append(document.createElement('iframe'));
      return frame;
    };
    const first = appendFrame();
    const second = appendFrame();
    setFrameCanvasMemory(first, { canvases: 2, canvasPixels: 512 * 1024 });
    setFrameCanvasMemory(second, { canvases: 1, canvasPixels: 1024 * 1024 });
    expect(readMediaMemory()).toMatchObject({ canvases: 4, canvas_mb: 7 });

    setFrameCanvasMemory(first, null);
    expect(readMediaMemory()).toMatchObject({ canvases: 2, canvas_mb: 5 });
    second.remove();
    expect(readMediaMemory()).toMatchObject({ canvases: 1, canvas_mb: 1 });
    document.body.append(second);
    expect(readMediaMemory()).toMatchObject({ canvases: 1, canvas_mb: 1 });
  });
});
