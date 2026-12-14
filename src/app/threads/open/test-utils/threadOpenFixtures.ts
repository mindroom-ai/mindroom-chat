import { MatrixEvent, type IEvent } from 'matrix-js-sdk';
import { act, type ReactTestRenderer } from 'react-test-renderer';

export const threadMessage = (
  roomId: string,
  id: string,
  ts: number,
  {
    sender = '@user:example.org',
    body = id,
    threadId,
    msgtype = 'm.text',
    unsigned,
  }: {
    sender?: string;
    body?: string;
    threadId?: string;
    msgtype?: string;
    unsigned?: IEvent['unsigned'];
  } = {}
) =>
  new MatrixEvent({
    event_id: id,
    room_id: roomId,
    sender,
    origin_server_ts: ts,
    type: 'm.room.message',
    content: {
      body,
      msgtype,
      ...(threadId && { 'm.relates_to': { rel_type: 'm.thread', event_id: threadId } }),
    },
    ...(unsigned && { unsigned }),
  });

/** Tests with unmount races can still stop their view explicitly at the relevant step. */
export const createRendererCleanup = () => {
  const mounted = new Set<() => ReturnType<typeof act> | undefined>();
  return {
    track(renderer: ReactTestRenderer) {
      const unmount = () => (mounted.delete(unmount) ? act(() => renderer.unmount()) : undefined);
      mounted.add(unmount);
      return unmount;
    },
    unmountAll: () => {
      mounted.forEach((unmount) => {
        void unmount();
      });
    },
  };
};
