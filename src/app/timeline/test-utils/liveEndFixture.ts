import type { LiveReplyStore } from '../../messages/live/liveReplyStore';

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
