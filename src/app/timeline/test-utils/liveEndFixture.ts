import type { LiveReplyStore } from '../../messages/live/liveReplyStore';
import { vi } from 'vitest';

export const ingestLiveFrame = (
  store: LiveReplyStore,
  roomId: string,
  seq: number,
  reply = '$reply'
) => {
  store.ingest(
    roomId,
    '@agent:example',
    {
      reply,
      sid: '1761858000123-0a1b2c3d',
      seq,
      snapshot: {
        md: 'x'.repeat(seq + 1),
        reasoning: '',
        tools: [],
        status: 'streaming',
        activity: '',
        segments: [],
      },
    },
    Date.now()
  );
};

// These observer callbacks only read the target and height.
export const contentResizeEntries = (target: HTMLElement, height: number): ResizeObserverEntry[] =>
  [{ target, contentRect: { height } }] as unknown as ResizeObserverEntry[];

/** Deliver an explicit report to the most recently created observer or to every observer. */
export const stubResizeObserver = () => {
  const reports: ((entries: ResizeObserverEntry[]) => void)[] = [];
  const observed: Element[] = [];
  vi.stubGlobal(
    'ResizeObserver',
    class TestResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        reports.push((entries) => callback(entries, this));
      }
      observe = (target: Element) => observed.push(target);
      unobserve = vi.fn();
      disconnect = vi.fn();
    }
  );
  return {
    get count() {
      return reports.length;
    },
    observed,
    resize: (entries: ResizeObserverEntry[]) => reports.at(-1)?.(entries),
    resizeAll: (entries: ResizeObserverEntry[] = []) =>
      reports.forEach((report) => report(entries)),
  };
};

export const stubScrollGeometry = (
  area: HTMLElement,
  sizes: { scrollHeight: number; clientHeight: number },
  scrollTop = 0
) => {
  Object.defineProperties(area, {
    scrollHeight: { configurable: true, get: () => sizes.scrollHeight },
    clientHeight: { configurable: true, get: () => sizes.clientHeight },
    scrollTop: { configurable: true, writable: true, value: scrollTop },
  });
};
