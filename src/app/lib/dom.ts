import { Capacitor } from '@capacitor/core';
import { Clipboard } from '@capacitor/clipboard';

// This module is the only place that touches the native, browser and legacy clipboard APIs
// (dom.clipboard-ownership.test.ts enforces it).

/** The browser clipboard, which exists only in a secure context. */
export const getBrowserClipboard = (): Clipboard | undefined =>
  typeof navigator === 'undefined' ? undefined : (navigator.clipboard ?? undefined);

const copyWithNativeClipboard = async (text: string): Promise<boolean> => {
  if (!Capacitor.isNativePlatform() || !Capacitor.isPluginAvailable('Clipboard')) return false;
  try {
    await Clipboard.write({ string: text });
    return true;
  } catch {
    return false;
  }
};

const copyWithBrowserClipboard = async (text: string): Promise<boolean> => {
  const clipboard = getBrowserClipboard();
  if (typeof clipboard?.writeText !== 'function') return false;
  try {
    await clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
};

// The pre-Clipboard API way: select the text in a hidden field and run the copy command.
const copyWithSelection = (text: string, container?: Element | null): boolean => {
  if (typeof document === 'undefined' || !document.body) return false;
  const previouslyFocused =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const mountTarget =
    container?.closest('[role="dialog"]') ??
    previouslyFocused?.closest('[role="dialog"]') ??
    document.body;
  const field = document.createElement('textarea');
  field.setAttribute('data-clipboard-fallback', '');
  field.setAttribute('aria-hidden', 'true');
  field.readOnly = true;
  field.value = text;
  if (field.value !== text) return false;
  Object.assign(field.style, {
    position: 'fixed',
    top: '0',
    insetInlineStart: '0',
    width: '1px',
    height: '1px',
    opacity: '0',
    pointerEvents: 'none',
  });
  mountTarget.appendChild(field);
  try {
    field.focus({ preventScroll: true });
    field.select();
    if (document.activeElement !== field) return false;
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    field.remove();
    if (previouslyFocused?.isConnected && document.activeElement !== previouslyFocused) {
      previouslyFocused.focus({ preventScroll: true });
    }
  }
};

/** Copies text with the first clipboard that works: native, browser, then the copy command. */
export const copyToClipboard = async (
  text: string,
  container?: Element | null
): Promise<boolean> => {
  if (await copyWithNativeClipboard(text)) return true;
  if (await copyWithBrowserClipboard(text)) return true;
  return copyWithSelection(text, container);
};

/**
 * Copies text that resolves asynchronously while preserving WebKit user activation by starting a
 * promise-backed `ClipboardItem` write synchronously inside the click gesture when available.
 * Never falls back to copying if `textPromise` itself rejects.
 */
export const copyTextPromiseToClipboard = (
  textPromise: Promise<string>,
  container?: Element | null
): Promise<boolean> => {
  if (!Capacitor.isNativePlatform()) {
    const clipboard = getBrowserClipboard();
    if (typeof clipboard?.write === 'function' && typeof ClipboardItem !== 'undefined') {
      const blobPromise = textPromise.then((text) => new Blob([text], { type: 'text/plain' }));
      blobPromise.catch(() => undefined);
      try {
        const written = clipboard.write([new ClipboardItem({ 'text/plain': blobPromise })]);
        written.catch(() => undefined);
        return textPromise.then(
          (text) =>
            written.then(
              () => true,
              () => copyToClipboard(text, container)
            ),
          () => false
        );
      } catch {
        // Fall through when promise-backed ClipboardItem is unsupported or throws synchronously.
      }
    }
  }
  return textPromise.then(
    (text) => copyToClipboard(text, container),
    () => false
  );
};

const TEXT_ENTRY_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);

/** Whether keyboard input goes to a field now: an input, a select, or editable content has focus. */
export const editableActiveElement = (): boolean => {
  if (typeof document === 'undefined') return false;
  const focused = document.activeElement;
  if (!focused || focused === document.body) return false;
  return (
    TEXT_ENTRY_TAGS.has(focused.tagName) ||
    (focused instanceof HTMLElement && focused.isContentEditable)
  );
};

/**
 * Whether the reader can select text in `target`, the element under a viewport point, within
 * `reach` CSS pixels of that point. All of the target's text counts, so a point beside a bold word
 * or between two formatted ones, which lands on the enclosing block, finds them. The empty space
 * beside a line's end, button labels (a hidden spoiler is a button too) and text styled
 * unselectable do not count. WebKit and Blink inherit `user-select`, so a text's parent holds its
 * ancestors' `none`.
 */
export const selectableTextNear = (
  target: EventTarget,
  x: number,
  y: number,
  reach: number
): boolean => {
  if (!(target instanceof Element)) return false;
  const range = document.createRange();
  const texts = document.createTreeWalker(target, NodeFilter.SHOW_TEXT);
  for (let node = texts.nextNode(); node; node = texts.nextNode()) {
    const parent = node.parentElement;
    if (!parent || !node.textContent?.trim()) continue;
    range.selectNodeContents(node);
    const near = Array.from(range.getClientRects()).some(
      (line) =>
        x >= line.left - reach &&
        x <= line.right + reach &&
        y >= line.top - reach &&
        y <= line.bottom + reach
    );
    if (near && !parent.closest('button, [role="button"]')) {
      const style = getComputedStyle(parent);
      const select =
        style.getPropertyValue('-webkit-user-select') || style.getPropertyValue('user-select');
      if (select !== 'none') return true;
    }
  }
  return false;
};

/** Sent from a resolved destination before an in-message navigation moves focus or scroll. */
export const IN_MESSAGE_NAVIGATION_EVENT = 'mindroom:in-message-navigation';

/** Scrolls to the end of the content; instantly unless asked to animate. */
export const scrollToBottom = (
  scrollElement: HTMLElement,
  behavior: ScrollBehavior = 'instant'
): void => {
  scrollElement.scrollTo({
    top: Math.max(0, scrollElement.scrollHeight - scrollElement.clientHeight),
    behavior,
  });
};

/** Pauses every audio and video element, so a recording or call does not compete with them. */
export const pauseAllMediaElements = (): void => {
  if (typeof document === 'undefined') return;
  document.querySelectorAll<HTMLMediaElement>('audio, video').forEach((media) => media.pause());
};

/**
 * Opens the file picker and resolves with the chosen file, the chosen files when `multiple`, or
 * nothing when the picker is cancelled. The input is attached to the page while open (iOS needs
 * that) and removed afterwards.
 */
export function selectFile(accept: string): Promise<File | undefined>;
export function selectFile(accept: string, multiple: true): Promise<File[]>;
export function selectFile(accept: string, multiple?: boolean): Promise<File | File[] | undefined>;
export function selectFile(accept: string, multiple = false): Promise<File | File[] | undefined> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.multiple = multiple;
    input.tabIndex = -1;
    input.setAttribute('aria-hidden', 'true');
    Object.assign(input.style, {
      position: 'fixed',
      // eslint-disable-next-line no-restricted-syntax -- off screen; either edge hides it
      left: '-9999px',
      opacity: '0',
      pointerEvents: 'none',
    });

    let settled = false;
    const finish = (files: File[]) => {
      if (settled) return;
      settled = true;
      input.removeEventListener('change', onChange);
      input.removeEventListener('cancel', onCancel);
      input.remove();
      resolve(multiple ? files : files[0]);
    };
    const onChange = () => {
      const { files } = input;
      const chosen: File[] = [];
      for (let index = 0; files && index < files.length; index += 1) {
        const file = files.item(index);
        if (file) chosen.push(file);
      }
      finish(chosen);
    };
    const onCancel = () => finish([]);

    input.addEventListener('change', onChange);
    input.addEventListener('cancel', onCancel);
    document.body.appendChild(input);
    input.click();
  });
}

let webpEncodeSupport: boolean | undefined;

/**
 * Whether `<canvas>` can encode `image/webp` in this browser. Cached after the first probe;
 * returns `false` when `document` is unavailable or probing throws.
 */
export const supportsWebpEncode = (): boolean => {
  if (webpEncodeSupport !== undefined) return webpEncodeSupport;
  if (typeof document === 'undefined') return false;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    webpEncodeSupport =
      typeof canvas.toDataURL === 'function' &&
      canvas.toDataURL('image/webp').startsWith('data:image/webp');
    canvas.width = 0;
    canvas.height = 0;
  } catch {
    webpEncodeSupport = false;
  }
  return webpEncodeSupport;
};

/** Resets the cached `supportsWebpEncode` probe between unit tests. */
export const resetWebpEncodeSupportForTest = (): void => {
  webpEncodeSupport = undefined;
};

const encodeCanvas = (canvas: HTMLCanvasElement, mimeType: string): Promise<Blob | undefined> =>
  new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob ?? undefined), mimeType);
  });

/** Draws `source` at the given size and encodes it, or resolves undefined when the canvas cannot. */
export const getThumbnail = async (
  source: CanvasImageSource,
  width: number,
  height: number,
  thumbnailMimeType = 'image/jpeg'
): Promise<Blob | undefined> => {
  const canvas = Object.assign(document.createElement('canvas'), { width, height });
  const context = canvas.getContext('2d');
  if (context === null) return undefined;

  context.drawImage(source, 0, 0, width, height);
  return encodeCanvas(canvas, thumbnailMimeType);
};

/** Points `element` at `url` and settles on its first `readyEvent` or its first `error`. */
const loadMedia = <T extends HTMLImageElement | HTMLVideoElement>(
  element: T,
  readyEvent: 'load' | 'loadeddata',
  url: string
): Promise<T> =>
  new Promise((resolve, reject) => {
    element.addEventListener(readyEvent, () => resolve(element), { once: true });
    element.addEventListener(
      'error',
      () =>
        reject(
          new Error(`Could not load ${element.localName === 'img' ? 'image' : 'video'} ${url}`)
        ),
      { once: true }
    );
    element.src = url;
  });

/** Loads an image from a URL, for its dimensions or to draw a thumbnail. */
export const loadImageElement = (url: string): Promise<HTMLImageElement> =>
  loadMedia(document.createElement('img'), 'load', url);

/** How long a video may take to load before it is sent without its dimensions and thumbnail. */
export const VIDEO_LOAD_TIMEOUT_MS = 10_000;

/**
 * How long a loaded video may take to show its first frame before it goes on without the
 * browser's word for one. The picture of a video can start after its sound.
 */
export const VIDEO_FRAME_WAIT_MS = 2_000;

/**
 * Loads a video up to its first frame, for its dimensions or to draw a thumbnail. iOS WebKit
 * decodes no frame of a video that never plays, so it plays muted until then. WebKit fires
 * `loadeddata` before the frame can be drawn, so the load also waits until the browser has shown
 * a frame, for at most `VIDEO_FRAME_WAIT_MS`: a page that is not on screen shows none. A video
 * that has not loaded after `VIDEO_LOAD_TIMEOUT_MS` rejects, so a send never waits on it.
 */
export const loadVideoElement = async (url: string): Promise<HTMLVideoElement> => {
  const video = document.createElement('video');
  Object.assign(video, { preload: 'metadata', playsInline: true, muted: true });
  // A browser that cannot tell when it shows a frame counts as having shown it.
  const frameShown = new Promise<void>((resolve) => {
    if ('requestVideoFrameCallback' in video) video.requestVideoFrameCallback(() => resolve());
    else resolve();
  });
  const loaded = loadMedia(video, 'loadeddata', url);
  // A refused play (Low Power Mode) leaves the timeout to settle the load.
  video.play()?.catch(() => undefined);
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  const after = (ms: number) =>
    new Promise<void>((resolve) => {
      timers.push(setTimeout(resolve, ms));
    });
  try {
    await Promise.race([
      loaded,
      after(VIDEO_LOAD_TIMEOUT_MS).then(() => {
        throw new Error(`Could not load video ${url} within ${VIDEO_LOAD_TIMEOUT_MS} ms`);
      }),
    ]);
    // A file with no picture the browser can decode (only sound) shows no frame.
    if (video.videoWidth > 0) await Promise.race([frameShown, after(VIDEO_FRAME_WAIT_MS)]);
    return video;
  } finally {
    timers.forEach(clearTimeout);
    video.pause();
  }
};

export const getDataTransferFiles = (dataTransfer: DataTransfer): File[] | undefined => {
  const files = Array.from(dataTransfer.files ?? []);
  return files.length > 0 ? files : undefined;
};
