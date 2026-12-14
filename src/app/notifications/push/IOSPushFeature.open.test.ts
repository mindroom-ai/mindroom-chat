import 'fake-indexeddb/auto';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import {
  ClientEvent,
  KnownMembership,
  MatrixEvent,
  Room,
  SyncState,
  createClient,
} from 'matrix-js-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OPENED_FROM_OUTSIDE_STATE } from '../../routes/historyStack';
import { NativeIOSPushOpenFeature } from './IOSPushFeature';

type ActionListener = (action: { notification: { data: unknown } }) => void;
type Account = { sessionId: string; lastKnownPath?: string };

const state = vi.hoisted(() => ({
  hasCompletedInitialSync: true,
  ios: true,
  onAction: undefined as ActionListener | undefined,
  onAppStateChange: undefined as ((state: { isActive: boolean }) => void) | undefined,
  navigateRoom: vi.fn(),
  navigate: vi.fn(),
  activeSessionId: 'session-b',
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- the types do not check without it
  accounts: {
    'tag-a': { sessionId: 'session-a', lastKnownPath: '/home/!last-a:example' },
    'tag-b': { sessionId: 'session-b' },
  } as Record<string, Account>,
  setActiveSession: vi.fn(),
}));

const makeClient = () => {
  const userId = '@viewer:example';
  const client = createClient({ baseUrl: 'https://example.test', userId, timelineSupport: true });
  const joined = new Room('!joined:example', client, userId, { timelineSupport: true });
  joined.updateMyMembership(KnownMembership.Join);
  const left = new Room('!left:example', client, userId);
  left.updateMyMembership(KnownMembership.Leave);
  client.store.storeRoom(joined);
  client.store.storeRoom(left);
  return { client, joined };
};
let { client, joined } = makeClient();

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: async (event: string, listener: typeof state.onAppStateChange) => {
      if (event === 'appStateChange') state.onAppStateChange = listener;
      return { remove: vi.fn(async () => undefined) };
    },
  },
}));

vi.mock('@capacitor/push-notifications', () => ({
  PushNotifications: {
    addListener: vi.fn(async (event: string, listener: ActionListener) => {
      if (event === 'pushNotificationActionPerformed') state.onAction = listener;
      return { remove: vi.fn(async () => undefined) };
    }),
  },
}));

vi.mock('react-router-dom', () => ({ useNavigate: () => state.navigate }));
vi.mock('./iosPush', () => ({
  IOS_PUSH_ACCOUNT_KEY: 'mindroom_account',
  findIOSPushAccount: (tag: string) => state.accounts[tag],
  isNativeIOSPlatform: () => state.ios,
  isNativePushPlatform: () => true,
}));
vi.mock('../../matrix/session/sessions', () => ({ setActiveSession: state.setActiveSession }));
vi.mock('../../matrix/session/useSessionStore', () => ({
  useActiveSession: () => ({ sessionId: state.activeSessionId }),
}));
vi.mock('../../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => client }));
vi.mock('../../navigation/useRoomNavigate', () => ({
  useRoomNavigate: () => ({ navigateRoom: state.navigateRoom }),
}));
vi.mock('../../matrix/ClientStartupContext', () => ({
  useClientStartupContext: () => ({ hasCompletedInitialSync: state.hasCompletedInitialSync }),
}));

// A tapped push opens its message as a page opened from outside the app: a thread's back button
// leads to the thread's room, not to the page the app was left on.
const outside = { state: OPENED_FROM_OUTSIDE_STATE };
const tap = (data: unknown) => act(async () => state.onAction?.({ notification: { data } }));
const appActive = (isActive: boolean) => act(async () => state.onAppStateChange?.({ isActive }));
const sync = (next: SyncState, fromCache = false) =>
  act(async () => {
    const previous = client.getSyncState();
    vi.spyOn(client, 'getSyncState').mockReturnValue(next);
    vi.spyOn(client, 'getSyncStateData').mockReturnValue({ fromCache });
    client.emit(ClientEvent.Sync, next, previous, { fromCache });
  });
const mount = async (): Promise<ReactTestRenderer> => {
  let renderer: ReactTestRenderer | undefined;
  await act(async () => {
    renderer = create(React.createElement(NativeIOSPushOpenFeature));
  });
  if (!renderer) throw new Error('The feature did not render.');
  return renderer;
};
const unmount = (renderer: ReactTestRenderer) => act(async () => renderer.unmount());

describe('NativeIOSPushOpenFeature', () => {
  afterEach(() => {
    state.hasCompletedInitialSync = true;
    state.ios = true;
    state.onAction = undefined;
    state.onAppStateChange = undefined;
    state.activeSessionId = 'session-b';
    ({ client, joined } = makeClient());
    vi.clearAllMocks();
  });

  it.each(['before', 'after'] as const)(
    'waits for fresh server sync when a push is tapped %s the foreground callback',
    async (when) => {
      const renderer = await mount();
      await appActive(false);
      await sync(SyncState.Syncing); // A response applied while inactive does not count.
      if (when === 'after') await appActive(true);
      await tap({ aps: {}, room_id: '!joined:example', event_id: '$incoming' });
      expect(state.navigateRoom).not.toHaveBeenCalled();
      if (when === 'before') {
        await appActive(true);
        await sync(SyncState.Error);
        await sync(SyncState.Prepared, true);
        expect(state.navigateRoom).not.toHaveBeenCalled();
      }

      await sync(when === 'before' ? SyncState.Prepared : SyncState.Syncing);
      expect(state.navigateRoom).toHaveBeenCalledExactlyOnceWith(
        '!joined:example',
        '$incoming',
        outside
      );
      await sync(SyncState.Syncing);
      expect(state.navigateRoom).toHaveBeenCalledTimes(1);
      await unmount(renderer);
    }
  );

  it('remembers a successful sync between resuming and tapping', async () => {
    const renderer = await mount();
    await appActive(false);
    await appActive(true);
    await sync(SyncState.Syncing);
    await tap({ aps: {}, room_id: '!joined:example', event_id: '$caught-up' });
    expect(state.navigateRoom).toHaveBeenCalledExactlyOnceWith(
      '!joined:example',
      '$caught-up',
      outside
    );
    await unmount(renderer);
  });

  it.each(['live', 'detached', 'thread root'] as const)(
    'only bypasses resume sync for an event in the room live timeline (%s)',
    async (placement) => {
      const renderer = await mount();
      const timeline = placement === 'detached' ? joined.addTimeline() : joined.getLiveTimeline();
      const event = new MatrixEvent({
        event_id: '$known',
        room_id: joined.roomId,
        type: 'm.room.message',
      });
      timeline.getTimelineSet().addEventToTimeline(event, timeline, { toStartOfTimeline: false });
      if (placement === 'thread root') {
        vi.spyOn(client, 'supportsThreads').mockReturnValue(true);
        const thread = joined.createThread('$known', event, [], false);
        thread.timelineSet.addEventToTimeline(event, thread.liveTimeline, {
          toStartOfTimeline: false,
        });
      }
      await appActive(false);
      await appActive(true);
      await tap({ aps: {}, room_id: joined.roomId, event_id: '$known' });
      expect(state.navigateRoom).toHaveBeenCalledTimes(placement === 'detached' ? 0 : 1);
      await sync(SyncState.Syncing);
      expect(state.navigateRoom).toHaveBeenCalledExactlyOnceWith(joined.roomId, '$known', outside);
      await unmount(renderer);
    }
  );

  it.each([true, false])('rechecks a queued tap on foreground (event arrived: %s)', async (arrived) => {
    const renderer = await mount();
    await appActive(false);
    await tap({ aps: {}, room_id: joined.roomId, event_id: '$incoming' });
    if (arrived) {
      const event = new MatrixEvent({ event_id: '$incoming', room_id: joined.roomId });
      const timeline = joined.getLiveTimeline();
      timeline.getTimelineSet().addEventToTimeline(event, timeline, { toStartOfTimeline: false });
    }
    await sync(SyncState.Syncing);
    expect(state.navigateRoom).not.toHaveBeenCalled();
    await appActive(true);
    expect(state.navigateRoom).toHaveBeenCalledTimes(arrived ? 1 : 0);
    await sync(SyncState.Syncing);
    expect(state.navigateRoom).toHaveBeenCalledExactlyOnceWith(joined.roomId, '$incoming', outside);
    await unmount(renderer);
  });

  it('opens the event of a tapped push, once the first sync is done', async () => {
    state.hasCompletedInitialSync = false;
    const renderer = await mount();
    await tap({ aps: {}, room_id: '!joined:example', event_id: '$reply' });
    expect(state.navigateRoom).not.toHaveBeenCalled();

    state.hasCompletedInitialSync = true;
    await act(async () => renderer.update(React.createElement(NativeIOSPushOpenFeature)));

    expect(state.navigateRoom).toHaveBeenCalledTimes(1);
    expect(state.navigateRoom).toHaveBeenCalledWith('!joined:example', '$reply', outside);
    await unmount(renderer);
  });

  it('leaves an untagged push of a room this account is not in, a left room and a push without a room alone', async () => {
    const renderer = await mount();
    await tap({ aps: {}, room_id: '!elsewhere:example', event_id: '$event' });
    await tap({ aps: {}, room_id: '!left:example', event_id: '$event' });
    await tap({ aps: {} });
    await tap({ aps: {}, room_id: '!elsewhere:example', mindroom_account: 'signed-out' });

    expect(state.navigateRoom).not.toHaveBeenCalled();
    expect(state.setActiveSession).not.toHaveBeenCalled();
    await unmount(renderer);
  });

  it("opens the active account's own tagged push without switching", async () => {
    const renderer = await mount();
    await tap({ aps: {}, room_id: '!joined:example', event_id: '$own', mindroom_account: 'tag-b' });

    expect(state.setActiveSession).not.toHaveBeenCalled();
    expect(state.navigateRoom).toHaveBeenCalledWith('!joined:example', '$own', outside);
    await unmount(renderer);
  });

  it.each(['cache', 'server', 'cold open'] as const)(
    "opens in the push's account using its own sync state (%s)",
    async (startup) => {
      state.setActiveSession.mockImplementation((sessionId: string) => ({ sessionId }));
      state.hasCompletedInitialSync = startup !== 'cold open';
      const accountB = await mount();
      if (startup !== 'cold open') {
        await appActive(false);
        await appActive(true);
        await sync(SyncState.Syncing); // The old account's server response is only for that client.
      }
      await tap({
        aps: {},
        room_id: '!joined:example',
        event_id: '$for-a',
        mindroom_account: 'tag-a',
      });

      expect(state.setActiveSession).toHaveBeenCalledWith('session-a');
      expect(state.navigate).toHaveBeenCalledWith('/home/!last-a:example');
      expect(state.navigateRoom).not.toHaveBeenCalled();

      // The switch starts a new client. Its first server sync can precede the pages mounting.
      await unmount(accountB);
      state.activeSessionId = 'session-a';
      state.hasCompletedInitialSync = startup === 'server';
      ({ client, joined } = makeClient());
      await sync(SyncState.Prepared, startup !== 'server');
      const accountA = await mount();
      if (startup !== 'server') {
        expect(state.navigateRoom).not.toHaveBeenCalled();
        state.hasCompletedInitialSync = true;
        await act(async () => accountA.update(React.createElement(NativeIOSPushOpenFeature)));
      }
      if (startup === 'cache') {
        expect(state.navigateRoom).not.toHaveBeenCalled();
        await sync(SyncState.Prepared);
      }
      expect(state.navigateRoom).toHaveBeenCalledExactlyOnceWith(
        '!joined:example',
        '$for-a',
        outside
      );
      await unmount(accountA);

      // The push opens once: mounting account A again opens nothing.
      const again = await mount();
      expect(state.navigateRoom).toHaveBeenCalledTimes(1);
      await unmount(again);
    }
  );

  it('opens the push in the current account when the switch cannot be saved', async () => {
    state.setActiveSession.mockImplementation(() => {
      throw new Error('quota');
    });
    const renderer = await mount();
    await tap({ aps: {}, room_id: '!joined:example', mindroom_account: 'tag-a' });

    expect(state.setActiveSession).toHaveBeenCalledWith('session-a');
    expect(state.navigate).not.toHaveBeenCalled();
    expect(state.navigateRoom).toHaveBeenCalledWith('!joined:example', undefined, outside);
    await unmount(renderer);
  });

  it('opens the room without an event ID when tapping a call ring push', async () => {
    const renderer = await mount();
    await appActive(false);
    await appActive(true);
    await tap({
      aps: {},
      room_id: '!joined:example',
      event_id: '$ring-event',
      mindroom_ring: { expires_at: Date.now() + 30_000 },
    });

    expect(state.navigateRoom).toHaveBeenCalledTimes(1);
    expect(state.navigateRoom).toHaveBeenCalledWith('!joined:example', undefined, outside);
    await unmount(renderer);
  });

  it('handles Android FCM payloads without aps and string mindroom_ring values', async () => {
    state.ios = false;
    const renderer = await mount();
    await appActive(false);
    await appActive(true);

    await tap({
      room_id: '!joined:example',
      event_id: '$fcm-msg',
      mindroom_account: 'tag-b',
    });
    expect(state.navigateRoom).toHaveBeenLastCalledWith('!joined:example', '$fcm-msg', outside);

    await tap({
      room_id: '!joined:example',
      event_id: '$fcm-ring-1',
      mindroom_ring: '1',
    });
    expect(state.navigateRoom).toHaveBeenLastCalledWith('!joined:example', undefined, outside);

    await tap({
      room_id: '!joined:example',
      event_id: '$fcm-ring-json',
      mindroom_ring: '{"expires_at":12345}',
    });
    expect(state.navigateRoom).toHaveBeenLastCalledWith('!joined:example', undefined, outside);

    // An empty string is not a ring flag, so it still opens the message event.
    await tap({
      room_id: '!joined:example',
      event_id: '$not-a-ring',
      mindroom_ring: '   ',
    });
    expect(state.navigateRoom).toHaveBeenLastCalledWith('!joined:example', '$not-a-ring', outside);

    await unmount(renderer);
  });
});
