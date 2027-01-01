import { createClient, MatrixEvent, SyncState, type Room } from 'matrix-js-sdk';
import { vi } from 'vitest';
import { onClientClose } from '../../../matrix/client/closeClient';
import { relistThreadsAfterGaps } from '../../../matrix/client/threadListGaps';
import { observeActiveRunsSync } from '../../../matrix/protocol/activeRunsContract';
import { registerTrustClient } from '../../../matrix/protocol/agentTrustStore';
import {
  ROOM_THREAD_MODE_EVENT,
  type RoomThreadMode,
} from '../../../matrix/protocol/roomThreadMode';
import { keepUnthreadedReceiptEvents } from '../../../matrix/receiptReadTs';
import { StateEvent } from '../../../matrix/types/room';
import { ALL_THREADS_TEST_USER_ID as ME } from '../../../threads/all/allThreads.test.shared';
import { joinedSdkRoomFactory } from '../../../../test/utils/joinedSdkRoom';

const AGENT = '@mindroom_code:example.org';

type Member = {
  userId: string;
  membership: string;
  name: string;
  avatarMxc?: string;
};

export const createSpaceThreadsRoomFixture = () => {
  const client = createClient({
    baseUrl: 'https://example.org',
    userId: ME,
    timelineSupport: true,
  });
  vi.spyOn(client, 'getSyncState').mockReturnValue(SyncState.Syncing);
  onClientClose(client, relistThreadsAfterGaps(client));
  observeActiveRunsSync(client);
  registerTrustClient(client);
  keepUnthreadedReceiptEvents(client);
  const newRoom = joinedSdkRoomFactory(client);
  const makeRoom = (
    roomId: string,
    name: string,
    opts: {
      isSpace?: boolean;
      canSend?: boolean;
      hasAgent?: boolean;
      canonicalAlias?: string;
      threadMode?: RoomThreadMode;
      timelineEvents?: MatrixEvent[];
      pinnedEventIds?: string[];
      loadMembersIfNeeded?: () => Promise<boolean>;
      members?: Member[];
    } = {}
  ) => {
    const room = newRoom(roomId);
    let seq = 0;
    const state = (type: string, content: object, stateKey = '') => {
      room.currentState.setStateEvents([
        new MatrixEvent({
          type,
          event_id: `$state-${++seq}`,
          room_id: room.roomId,
          sender: ME,
          state_key: stateKey,
          origin_server_ts: Date.now(),
          content,
        }),
      ]);
    };
    const setName = (next: string) => {
      state(StateEvent.RoomName, { name: next });
      room.recalculate();
    };
    const setMembers = (next: Member[]) => {
      for (const { userId, name, membership, avatarMxc } of next) {
        state(
          StateEvent.RoomMember,
          { membership, displayname: name, avatar_url: avatarMxc },
          userId
        );
      }
    };
    const setPinnedEventIds = (pinned: string[]) => state(StateEvent.RoomPinnedEvents, { pinned });
    const setPowerLevels = (content: object) => state(StateEvent.RoomPowerLevels, content);
    state(StateEvent.RoomCreate, opts.isSpace ? { type: 'm.space' } : {});
    setMembers([
      { userId: ME, membership: 'join', name: 'Me' },
      ...(opts.members ??
        (opts.hasAgent ? [{ userId: AGENT, membership: 'join', name: 'Code' }] : [])),
    ]);
    setName(name);
    setPowerLevels({ users_default: 0, events_default: opts.canSend === false ? 50 : 0 });
    if (opts.canonicalAlias) state(StateEvent.RoomCanonicalAlias, { alias: opts.canonicalAlias });
    if (opts.threadMode) state(ROOM_THREAD_MODE_EVENT, { mode: opts.threadMode });
    if (opts.pinnedEventIds) setPinnedEventIds(opts.pinnedEventIds);
    if (opts.loadMembersIfNeeded) {
      const load = opts.loadMembersIfNeeded;
      const loaded = vi.spyOn(room, 'membersLoaded').mockReturnValue(false);
      vi.spyOn(room, 'loadMembersIfNeeded').mockImplementation(async () => {
        const result = await load();
        loaded.mockReturnValue(true);
        return result;
      });
    }
    opts.timelineEvents?.forEach((event) => addRoomMessage(room, event));
    return Object.assign(room, { setName, setMembers, setPinnedEventIds, setPowerLevels });
  };
  return { client, makeRoom };
};

export const addRoomMessage = (room: Room, event: MatrixEvent) =>
  room.getUnfilteredTimelineSet().addLiveEvent(event, { addToState: false });
