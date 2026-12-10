import React from 'react';
import { Provider, createStore } from 'jotai';
import { MatrixError, type UploadProgress, type UploadResponse } from 'matrix-js-sdk';
import { act, create } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { atom } from 'jotai';
import { createUploadAtom, isUploadItemReady, UploadStatus, useBindUploadAtom } from './upload';

describe('useBindUploadAtom', () => {
  it('tracks progress after unmount only for the request the atom still owns', async () => {
    const uploadAtom = createUploadAtom(new File(['data'], 'upload.txt'));
    const store = createStore();
    let reportProgress: ((progress: UploadProgress) => void) | undefined;
    let finish: ((response: UploadResponse) => void) | undefined;
    const request = new Promise<UploadResponse>((resolve) => {
      finish = resolve;
    });
    const mx = {
      uploadContent: vi.fn((_file, options: { progressHandler: typeof reportProgress }) => {
        reportProgress = options.progressHandler;
        return request;
      }),
    };
    let startUpload: (() => Promise<void>) | undefined;
    const Binder = () => {
      startUpload = useBindUploadAtom(mx as never, uploadAtom).startUpload;
      return null;
    };
    let renderer: ReturnType<typeof create> | undefined;
    await act(async () => {
      renderer = create(React.createElement(Provider, { store }, React.createElement(Binder)));
    });
    await act(async () => {
      void startUpload?.();
    });
    await act(async () => renderer?.unmount());
    reportProgress?.({ loaded: 2, total: 4 });
    expect(store.get(uploadAtom)).toMatchObject({ progress: { loaded: 2, total: 4 } });

    const replacement = new Promise<UploadResponse>(() => {});
    store.set(uploadAtom, { promise: replacement });
    reportProgress?.({ loaded: 4, total: 4 });
    finish?.({ content_uri: 'mxc://server/old' });
    await request;
    expect(store.get(uploadAtom)).toMatchObject({
      status: UploadStatus.Loading,
      promise: replacement,
      progress: { loaded: 0, total: 4 },
    });
  });

  it('blocks guarded upload starts without calling Matrix uploadContent', async () => {
    const file = new File(['plain text'], 'secret.txt', { type: 'text/plain' });
    const uploadAtom = createUploadAtom(file);
    const store = createStore();
    const mx = {
      uploadContent: vi.fn(),
    };
    const blockUploadError = new MatrixError({ errcode: 'M_UNKNOWN', error: 'prep failed' });
    let startUpload: (() => Promise<void>) | undefined;

    const UploadBinder = () => {
      startUpload = useBindUploadAtom(mx as never, uploadAtom, {
        hideFilename: true,
        blockUploadError,
      }).startUpload;
      return null;
    };

    await act(async () => {
      create(React.createElement(Provider, { store }, React.createElement(UploadBinder)));
    });

    await act(async () => {
      await startUpload?.();
    });

    expect(mx.uploadContent).not.toHaveBeenCalled();
    expect(store.get(uploadAtom)).toEqual({
      file,
      status: UploadStatus.Error,
      error: blockUploadError,
    });
  });
});

describe('isUploadItemReady', () => {
  it('returns false for prepError or compressing items and true for ready/compressed/original items', () => {
    const file = new File(['x'], 'clip.mp4', { type: 'video/mp4' });
    const base = {
      file,
      originalFile: file,
      encInfo: undefined,
      metadata: { markedAsSpoiler: false },
    };
    expect(isUploadItemReady(base)).toBe(true);
    expect(
      isUploadItemReady({
        ...base,
        compression: { status: 'compressed', sourceFile: file, originalSize: 100 },
      })
    ).toBe(true);
    expect(isUploadItemReady({ ...base, compression: { status: 'original' } })).toBe(true);
    expect(
      isUploadItemReady({
        ...base,
        prepError: new MatrixError({ errcode: 'M_UNKNOWN', error: 'prep failed' }),
      })
    ).toBe(false);
    expect(
      isUploadItemReady({
        ...base,
        compression: {
          status: 'compressing',
          progressAtom: atom(0.5),
          cancel: vi.fn(),
          useOriginal: vi.fn(),
        },
      })
    ).toBe(false);
    expect(
      isUploadItemReady({
        ...base,
        compression: { status: 'zipFailed', reason: 'too-large' },
      })
    ).toBe(false);
  });
});
