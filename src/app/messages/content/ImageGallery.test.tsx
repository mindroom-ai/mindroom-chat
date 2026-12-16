// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { type ReactNode, useCallback, useRef, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AttachmentByteLimitError,
  type CachedAttachmentSource,
  type CachedAttachmentDownloadOptions,
} from '../../event-store/cache/attachmentRepository';
import { getMatrixToRoomEvent } from '../../matrix/matrix-to';
import { ImageGallery } from './ImageGallery';
import { ImageSlidesContext, type ImageSlide } from './imageSlides';
import { MAX_HEIC_BYTES } from './imageOriginal';

// Exercise the real Quiet Glass menu and its ARIA roles, not the global folds doubles.
vi.unmock('../../ui/glass/GlassPrimitives');

const downloads = vi.hoisted(() => ({
  calls: [] as {
    source: CachedAttachmentSource;
    options?: CachedAttachmentDownloadOptions;
    resolve: (blob: Blob) => void;
    reject: (error: Error) => void;
  }[],
}));

vi.mock('../../event-store/cache/attachmentRepository', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../event-store/cache/attachmentRepository')>()),
  downloadCachedAttachment: (
    _mx: unknown,
    source: CachedAttachmentSource,
    options?: CachedAttachmentDownloadOptions
  ) =>
    new Promise<Blob>((resolve, reject) => {
      downloads.calls.push({ source, options, resolve, reject });
    }),
}));
const client = vi.hoisted(() => ({ getRoom: () => null }));
const saveFile = vi.hoisted(() => vi.fn(async (_blob?: Blob, _name?: string) => true));
const decodeHeicBlob = vi.hoisted(() => vi.fn());
vi.mock('../../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => client }));
vi.mock('../../matrix/matrix', () => ({ downloadMedia: async () => new Blob(['picture']) }));
vi.mock('../../native/nativeFileSave', () => ({ saveFile }));
vi.mock('./heicDecode', () => ({ decodeHeicBlob }));
vi.mock('focus-trap-react', () => ({
  FocusTrap: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));

const ROOM = '!room:example.org';
const FILE = {
  url: 'mxc://example.org/$c',
  key: { alg: 'A256CTR', ext: true, k: 'key', key_ops: ['encrypt', 'decrypt'], kty: 'oct' },
  iv: 'iv',
  hashes: { sha256: 'hash' },
  v: 'v2',
};

const slide = (eventId: string, encrypted = false): ImageSlide => ({
  eventId,
  body: `${eventId.slice(1)}.png`,
  url: `mxc://example.org/${eventId}`,
  mimeType: 'image/png',
  info: {},
  encInfo: encrypted ? FILE : undefined,
  owner: { roomId: ROOM, eventId, revisionTs: 1 },
});

const A = slide('$a');
const B = slide('$b');
const C = slide('$c', true);

const requestClose = vi.fn();
const slideReads = vi.fn();

/**
 * A conversation's pictures, with the viewer opened on `origin` until it asks to close. As in
 * RoomTimeline, the getter keeps its identity and reads the newest pictures.
 */
function Conversation({ slides, origin }: { slides?: ImageSlide[]; origin: ImageSlide }) {
  const [open, setOpen] = useState(true);
  const slidesRef = useRef(slides);
  slidesRef.current = slides;
  const getSlides = useCallback(() => {
    slideReads();
    return slidesRef.current ?? [];
  }, []);
  const close = () => {
    requestClose();
    setOpen(false);
  };
  const gallery = open && <ImageGallery slide={origin} requestClose={close} />;
  return slides ? (
    <ImageSlidesContext value={{ getSlides }}>{gallery}</ImageSlidesContext>
  ) : (
    <>{gallery}</>
  );
}

/** Finishes the newest download of `mxcUri`, or fails it. */
const finish = async (mxcUri: string, fail = false) => {
  const call = downloads.calls.filter((entry) => entry.source.mxcUri === mxcUri).at(-1);
  if (!call) throw new Error(`no download of ${mxcUri}`);
  await act(async () => {
    if (fail) call.reject(new Error('offline'));
    else call.resolve(new Blob([mxcUri]));
  });
};

const press = (key: string, init: KeyboardEventInit = {}) =>
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key, cancelable: true, ...init }));
  });

const shown = () => screen.queryByRole('img')?.getAttribute('src');

beforeEach(() => {
  downloads.calls = [];
  requestClose.mockReset();
  slideReads.mockReset();
  let next = 0;
  URL.createObjectURL = vi.fn(() => {
    next += 1;
    return `blob:${next}`;
  });
  URL.revokeObjectURL = vi.fn();
});

afterEach(cleanup);

describe('ImageGallery', () => {
  it('opens on the picture clicked, loading its original, with its place among the others', async () => {
    render(<Conversation slides={[A, B, C]} origin={B} />);

    expect(screen.getByRole('status').textContent).toBe('2 / 3 · b.png');
    expect(screen.getByRole('dialog', { name: 'b.png' })).toBeTruthy();
    expect(downloads.calls.map((call) => call.source.mxcUri)).toEqual([B.url]);
    expect(downloads.calls[0]?.source).toMatchObject({ owner: B.owner, mimeType: 'image/png' });

    await finish(B.url);
    expect(shown()).toBe('blob:1');
  });

  it('steps with ArrowRight to the next picture, loading it with its own owner and file', async () => {
    render(<Conversation slides={[A, B, C]} origin={B} />);
    await finish(B.url);
    const status = screen.getByRole('status');
    expect(status.textContent).toBe('2 / 3 · b.png');

    press('ArrowRight');
    expect(screen.getByRole('status')).toBe(status);
    expect(status.textContent).toBe('3 / 3 · c.png');
    expect(screen.getByRole('dialog', { name: 'c.png' })).toBeTruthy();
    expect(downloads.calls.at(-1)?.source).toEqual({
      owner: C.owner,
      mxcUri: C.url,
      encryptedFile: { ...FILE, url: C.url },
      mimeType: 'image/png',
    });
    // The previous picture's blob goes as the next one starts loading.
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:1');
    expect(shown()).toBeUndefined();

    await finish(C.url);
    expect(shown()).toBe('blob:2');
    expect(screen.getByRole('status')).toBe(status);
  });

  it('keeps the quiet picture control focused while the next original loads', async () => {
    render(<Conversation slides={[A, B]} origin={A} />);
    await finish(A.url);
    const picture = screen.getByRole('button', { name: 'Image controls' });
    picture.focus();
    fireEvent.click(picture); // Space invokes the focused button with click detail zero.
    expect(picture.getAttribute('aria-pressed')).toBe('false');

    fireEvent.keyDown(picture, { key: 'ArrowRight' });
    expect(screen.getByRole('status').textContent).toBe('2 / 2 · b.png');
    expect(shown()).toBeUndefined();
    expect(document.activeElement).toBe(picture);
    expect(picture.getAttribute('aria-pressed')).toBe('false');

    await finish(B.url);
    expect(screen.getByRole('img', { name: 'b.png' })).toBeTruthy();
    expect(document.activeElement).toBe(picture);
    expect(document.getElementById(picture.getAttribute('aria-describedby')!)?.textContent).toBe(
      'b.png'
    );
    fireEvent.click(picture);
    expect(picture.getAttribute('aria-pressed')).toBe('true');
  });

  const openMenu = () => fireEvent.click(screen.getByRole('button', { name: 'More actions' }));

  it('copies the selected original event even when two images have the same filename', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    try {
      const edited = { ...B, body: A.body, owner: { ...B.owner!, revisionId: '$edit' } };
      render(<Conversation slides={[A, edited]} origin={A} />);
      const copy = () => {
        openMenu();
        fireEvent.click(screen.getByRole('menuitem', { name: 'Copy Link' }));
      };
      copy();
      await waitFor(() =>
        expect(writeText).toHaveBeenLastCalledWith(getMatrixToRoomEvent(ROOM, A.eventId))
      );
      press('ArrowRight');
      copy();
      await waitFor(() =>
        expect(writeText).toHaveBeenLastCalledWith(getMatrixToRoomEvent(ROOM, B.eventId))
      );
    } finally {
      if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('keeps More open to show an error when the clipboard fallback fails', async () => {
    const writeText = vi.fn().mockRejectedValue(new DOMException('Not allowed', 'NotAllowedError'));
    const execCommand = vi.fn(() => false);
    const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const command = Object.getOwnPropertyDescriptor(document, 'execCommand');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    Object.defineProperty(document, 'execCommand', { configurable: true, value: execCommand });
    try {
      render(<Conversation origin={A} />);
      await finish(A.url);
      openMenu();
      const copy = screen.getByRole('menuitem', { name: 'Copy Link' });
      act(() => copy.focus());
      fireEvent.click(copy);

      const failed = await screen.findByRole('menuitem', {
        name: 'Could not complete this action. Please try again.',
      });
      expect(execCommand).toHaveBeenCalledExactlyOnceWith('copy');
      expect(screen.getByRole('menu').contains(failed)).toBe(true);
      expect(document.activeElement).toBe(failed);
    } finally {
      if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
      else Reflect.deleteProperty(navigator, 'clipboard');
      if (command) Object.defineProperty(document, 'execCommand', command);
      else Reflect.deleteProperty(document, 'execCommand');
    }
  });

  it('offers no event link for an image without an event owner', () => {
    render(<Conversation origin={{ ...A, eventId: '', owner: undefined }} />);
    openMenu();
    expect(screen.queryByRole('menuitem', { name: 'Copy Link' })).toBeNull();
  });

  it('stops at the ends', () => {
    render(<Conversation slides={[A, B, C]} origin={C} />);
    press('ArrowRight');
    expect(screen.getByRole('status').textContent).toBe('3 / 3 · c.png');
    expect(downloads.calls).toHaveLength(1);

    press('ArrowLeft');
    press('ArrowLeft');
    press('ArrowLeft');
    expect(screen.getByRole('status').textContent).toBe('1 / 3 · a.png');
    expect(downloads.calls.map((call) => call.source.mxcUri)).toEqual([C.url, B.url, A.url]);
  });

  it('ignores the arrow keys with a modifier', () => {
    render(<Conversation slides={[A, B, C]} origin={A} />);
    press('ArrowRight', { shiftKey: true });
    press('ArrowRight', { metaKey: true });
    expect(screen.getByRole('status').textContent).toBe('1 / 3 · a.png');
    expect(downloads.calls).toHaveLength(1);
  });

  it('holds one history entry however far it steps, and Back closes it from any picture', () => {
    const pushState = vi.spyOn(window.history, 'pushState');
    const back = vi.spyOn(window.history, 'back');
    render(<Conversation slides={[A, B, C]} origin={A} />);
    press('ArrowRight');
    press('ArrowRight');
    expect(screen.getByRole('status').textContent).toBe('3 / 3 · c.png');
    expect(pushState).toHaveBeenCalledOnce();

    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(requestClose).toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(back).not.toHaveBeenCalled();
    pushState.mockRestore();
    back.mockRestore();
  });

  it('stays open on a picture that failed to load, and Retry loads it again', async () => {
    render(<Conversation slides={[A, B]} origin={A} />);
    await finish(A.url, true);

    expect(screen.getByText('Failed to load image!')).toBeTruthy();
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(requestClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(downloads.calls.map((call) => call.source.mxcUri)).toEqual([A.url, A.url]);
    await finish(A.url);
    expect(shown()).toBe('blob:1');
  });

  it('ignores a picture that loads after the viewer stepped away from it', async () => {
    render(<Conversation slides={[A, B]} origin={A} />);
    press('ArrowRight');
    await finish(B.url);
    expect(shown()).toBe('blob:1');

    await finish(A.url);
    expect(shown()).toBe('blob:1');
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:2');
  });

  it('closes on the next step once the picture it shows has left the conversation', () => {
    const { rerender } = render(<Conversation slides={[A, B]} origin={A} />);
    press('ArrowRight');
    rerender(<Conversation slides={[A]} origin={A} />);
    press('ArrowLeft');
    expect(requestClose).toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('closes on the next step when the picture it opened on is redacted while shown', () => {
    const { rerender } = render(<Conversation slides={[A, B]} origin={A} />);
    rerender(<Conversation slides={[B]} origin={A} />);
    press('ArrowRight');
    expect(requestClose).toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('keeps paging after the picture it opened on is redacted behind it', () => {
    const { rerender } = render(<Conversation slides={[A, B, C]} origin={A} />);
    press('ArrowRight');
    rerender(<Conversation slides={[B, C]} origin={A} />);

    press('ArrowRight');
    expect(requestClose).not.toHaveBeenCalled();
    expect(screen.getByRole('status').textContent).toBe('2 / 2 · c.png');
    expect(screen.getByRole('dialog', { name: 'c.png' })).toBeTruthy();

    press('ArrowLeft');
    expect(screen.getByRole('status').textContent).toBe('1 / 2 · b.png');
    expect(screen.getByRole('dialog', { name: 'b.png' })).toBeTruthy();
  });

  it('does not read the pictures again when the conversation updates, only on its next step', () => {
    const { rerender } = render(<Conversation slides={[A, B]} origin={B} />);
    const reads = slideReads.mock.calls.length;
    rerender(<Conversation slides={[A, B, C]} origin={B} />);
    rerender(<Conversation slides={[A, B, C]} origin={B} />);
    expect(slideReads).toHaveBeenCalledTimes(reads);
    // The counter lags until the next step, which reaches the new picture even from the end.
    expect(screen.getByRole('status').textContent).toBe('2 / 2 · b.png');

    press('ArrowRight');
    expect(screen.getByRole('status').textContent).toBe('3 / 3 · c.png');
    expect(downloads.calls.at(-1)?.source.mxcUri).toBe(C.url);
  });

  it('never shows a revoked picture when it steps back before the next one loads', async () => {
    render(<Conversation slides={[A, B]} origin={A} />);
    await finish(A.url);
    expect(shown()).toBe('blob:1');

    press('ArrowRight');
    press('ArrowLeft');
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:1');
    expect(shown()).toBeUndefined();
    expect(screen.getByRole('button', { name: 'Download' }).hasAttribute('disabled')).toBe(true);

    await finish(A.url);
    expect(shown()).toBe('blob:2');
  });

  it('offers Retry when a loaded picture cannot be decoded, and Retry loads it again', async () => {
    render(<Conversation slides={[A, B]} origin={A} />);
    await finish(A.url);
    fireEvent.error(screen.getByRole('img'));

    expect(screen.getByText('Failed to load image!')).toBeTruthy();
    expect(screen.queryByRole('img')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(downloads.calls.map((call) => call.source.mxcUri)).toEqual([A.url, A.url]);
    await finish(A.url);
    expect(shown()).toBe('blob:2');
  });

  it.each(['jpeg', 'png'])(
    'keeps the original and event link for an overflow %s that cannot be decoded',
    async (format) => {
      saveFile.mockClear();
      const fourth = slide('$d');
      const name = `e.${format}`;
      const mimeType = `image/${format}`;
      const fifth = { ...slide('$e'), body: name, mimeType };
      const original = new Blob(['original photo bytes'], { type: mimeType });
      render(<Conversation slides={[A, B, C, fourth, fifth]} origin={fourth} />);

      press('ArrowRight');
      expect(screen.getByRole('status').textContent).toBe(`5 / 5 · ${name}`);
      await act(async () => {
        downloads.calls.at(-1)?.resolve(original);
      });
      fireEvent.error(screen.getByRole('img', { name }));

      expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
      openMenu();
      expect(screen.getByRole('menuitem', { name: 'Copy Link' })).toBeTruthy();
      const download = screen.getByRole('button', { name: 'Download' });
      expect(download.hasAttribute('disabled')).toBe(false);
      await act(async () => {
        fireEvent.click(download);
      });
      expect(saveFile).toHaveBeenCalledExactlyOnceWith(expect.any(Blob), name);
      expect(saveFile.mock.calls[0]?.[0]?.size).toBe(original.size);
    }
  );

  it('downloads the selected overflow HEIC on demand after its preview hits the byte limit', async () => {
    saveFile.mockClear();
    const fourth = slide('$d');
    const fifth = {
      ...slide('$e', true),
      body: 'e.heic',
      mimeType: 'image/heic',
      owner: { roomId: ROOM, eventId: '$e', revisionId: '$edit', revisionTs: 2 },
    };
    render(<Conversation slides={[A, B, C, fourth, fifth]} origin={fourth} />);

    press('ArrowRight');
    expect(screen.getByRole('status').textContent).toBe('5 / 5 · e.heic');
    const preview = downloads.calls.at(-1);
    expect(preview?.options?.maxBytes).toBe(MAX_HEIC_BYTES);
    await act(async () => preview?.reject(new AttachmentByteLimitError(MAX_HEIC_BYTES)));

    expect(downloads.calls).toHaveLength(2);
    expect(screen.queryByRole('img')).toBeNull();
    openMenu();
    expect(screen.getByRole('menuitem', { name: 'Copy Link' })).toBeTruthy();
    const download = screen.getByRole('button', { name: 'Download' });
    fireEvent.click(download);
    expect(downloads.calls).toHaveLength(3);
    const original = downloads.calls.at(-1);
    expect(original?.options?.maxBytes).toBeUndefined();
    expect(original?.source).toEqual({
      mxcUri: fifth.url,
      mimeType: 'application/octet-stream',
      encryptedFile: { ...FILE, url: fifth.url },
      owner: fifth.owner,
    });
    const blob = new Blob(['original HEIC'], { type: 'application/octet-stream' });
    await act(async () => original?.resolve(blob));
    expect(saveFile).toHaveBeenCalledExactlyOnceWith(blob, fifth.body);

    press('ArrowLeft');
    expect(screen.getByRole('button', { name: 'Download' }).hasAttribute('disabled')).toBe(true);
  });

  it('shows only its own picture outside a conversation, without a counter or arrows', async () => {
    render(<Conversation origin={B} />);
    await finish(B.url);
    expect(shown()).toBe('blob:1');
    expect(screen.queryByText(/\d \/ \d/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Next image' })).toBeNull();
    press('ArrowRight');
    expect(downloads.calls).toHaveLength(1);
  });

  it.each(['close', 'unmount'])('revokes the shown blob on %s', async (dismissal) => {
    const { unmount } = render(<Conversation slides={[A]} origin={A} />);
    await finish(A.url);
    if (dismissal === 'close') fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    else unmount();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:1');
  });

  it('keeps Download enabled with the original HEIC bytes when display conversion fails', async () => {
    saveFile.mockClear();
    decodeHeicBlob.mockRejectedValueOnce(new Error('corrupt heic'));
    const heicSlide: ImageSlide = { ...A, body: 'photo.heic', mimeType: 'image/heic' };
    const originalHeic = new Blob(['raw-heic-original'], { type: 'image/heic' });
    render(<Conversation slides={[heicSlide]} origin={heicSlide} />);
    await act(async () => {
      downloads.calls.at(-1)?.resolve(originalHeic);
    });
    expect(screen.getByText('Failed to load image!')).toBeTruthy();
    const downloadButton = screen.getByRole('button', { name: 'Download' });
    expect(downloadButton.hasAttribute('disabled')).toBe(false);
    await act(async () => {
      fireEvent.click(downloadButton);
    });
    expect(saveFile).toHaveBeenCalledOnce();
    const [savedBlob, savedName] = saveFile.mock.calls[0] ?? [];
    expect(savedName).toBe('photo.heic');
    expect(savedBlob?.size).toBe(originalHeic.size);
  });
});
