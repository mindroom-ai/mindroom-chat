// @vitest-environment jsdom
import { EventEmitter } from 'node:events';
import { act, renderHook } from '@testing-library/react';
import {
  ClientEvent,
  RoomMemberEvent,
  SyncState,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import type { ReceivedToDeviceMessage } from 'matrix-js-sdk/lib/sync-accumulator';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { commandCatalogStorageKey } from '../../preferences/accountStorageKeys';
import { LEGACY_MINDROOM_COMMANDS, type AgentCommandItem } from './agentCommands';
import { COMMAND_CATALOG_REQUEST, COMMAND_CATALOG_RESPONSE } from './commandCatalogProtocol';
import { getCommandCatalogController, refreshAfterPluginReload } from './commandCatalogController';
import { useRoomMindroomCommands } from './useRoomMindroomCommands';

const VIEWER = '@viewer:test';
const ROOM = '!command-room:test';
const device = (user: string, signed = true) => ({
  userId: `@mindroom_${user}:test`,
  deviceId: user.toUpperCase(),
  curveKey: `key-${user}`,
  signed,
});
const brew = {
  name: 'brew',
  syntax: '/brew <coffee>',
  description: 'Make coffee',
  builtin: false,
  aliases: ['coffee'],
};

let client: MatrixClient;
vi.mock('../../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => client }));

const clients = new Set<EventEmitter>();
const setup = (devices: ReturnType<typeof device>[], viewer = VIEWER) => {
  const members = new Set([viewer, ...devices.map(({ userId }) => userId)]);
  const room = {
    roomId: ROOM,
    getMember: (userId: string) => (members.has(userId) ? { userId, membership: 'join' } : null),
    getJoinedMembers: () => [...members].map((userId) => ({ userId, membership: 'join' })),
    membersLoaded: () => true,
  } as unknown as Room;
  const events = new EventEmitter();
  clients.add(events);
  const requests: { request_id: string; room_id: string; version: number }[] = [];
  const encrypt = vi.fn(
    async (_type: string, targets: typeof devices, payload: (typeof requests)[number]) => {
      requests.push(payload);
      return {
        eventType: 'm.room.encrypted',
        batch: targets.map(({ userId, deviceId }) => ({
          userId,
          deviceId,
          payload: { ciphertext: 'cipher' },
        })),
      };
    }
  );
  const send = vi.fn(async () => ({}));
  const mx = Object.assign(events, {
    getUserId: () => viewer,
    getRoom: (roomId: string) => (roomId === ROOM ? room : null),
    getSyncState: () => SyncState.Syncing,
    sendToDevice: send,
    getCrypto: () => ({
      getUserDeviceInfo: async (users: string[]) =>
        new Map(
          devices
            .filter(({ userId }) => users.includes(userId))
            .map(({ userId, deviceId, curveKey }) => [
              userId,
              new Map([[deviceId, { getIdentityKey: () => curveKey }]]),
            ])
        ),
      getDeviceVerificationStatus: async (_userId: string, deviceId: string) => ({
        signedByOwner: devices.find((d) => d.deviceId === deviceId)?.signed,
      }),
      encryptToDeviceMessages: encrypt,
    }),
  }) as unknown as MatrixClient;
  const controller = getCommandCatalogController(mx);
  const flush = () =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
  const reply = async (
    runtime: ReturnType<typeof device>,
    commands: AgentCommandItem[],
    contentOverrides: Record<string, unknown> = {},
    encryption?: Partial<NonNullable<ReceivedToDeviceMessage['encryptionInfo']>> | null
  ) => {
    events.emit(ClientEvent.ReceivedToDeviceMessage, {
      message: {
        type: COMMAND_CATALOG_RESPONSE,
        sender: runtime.userId,
        content: { ...requests.at(-1), revision: 'rev', commands, ...contentOverrides },
      },
      encryptionInfo:
        encryption === null
          ? null
          : {
              sender: runtime.userId,
              senderDevice: runtime.deviceId,
              senderCurve25519KeyBase64: runtime.curveKey,
              senderVerified: true,
              ...encryption,
            },
    });
    await flush();
  };
  const leave = (userId: string) => {
    members.delete(userId);
    events.emit(RoomMemberEvent.Membership, {}, { userId, roomId: ROOM, membership: 'leave' });
  };
  return { room, mx, controller, requests, send, encrypt, reply, flush, leave, events };
};

describe('room command discovery', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    clients.forEach((events) => events.emit(ClientEvent.Sync, SyncState.Stopped));
    clients.clear();
    localStorage.clear();
    vi.useRealTimers();
  });

  it('sends only Olm requests to signed devices and accepts only a current authenticated reply for that room and request', async () => {
    const agent = device('alpha');
    const unsigned = device('unsigned', false);
    const h = setup([agent, unsigned]);
    h.controller.subscribe(h.room, vi.fn());
    await h.flush();
    expect(h.controller.snapshot(h.room)).toBe(LEGACY_MINDROOM_COMMANDS);
    expect(h.encrypt).toHaveBeenCalledExactlyOnceWith(
      COMMAND_CATALOG_REQUEST,
      [
        expect.objectContaining({
          userId: agent.userId,
          deviceId: agent.deviceId,
          curveKey: agent.curveKey,
        }),
      ],
      { version: 1, room_id: ROOM, request_id: expect.any(String) }
    );
    expect(h.send).toHaveBeenCalledExactlyOnceWith(
      'm.room.encrypted',
      new Map([[agent.userId, new Map([[agent.deviceId, { ciphertext: 'cipher' }]])]]),
      undefined
    );
    await h.reply(unsigned, [brew]);
    await h.reply(agent, [brew], {}, null);
    await h.reply(agent, [brew], {}, { sender: unsigned.userId });
    await h.reply(agent, [brew], {}, { senderDevice: 'WRONG' });
    await h.reply(agent, [brew], {}, { senderCurve25519KeyBase64: 'wrong-key' });
    await h.reply(agent, [brew], { room_id: '!other:test' });
    await h.reply(agent, [brew], { request_id: 'old' });
    agent.signed = false;
    await h.reply(agent, [brew]);
    expect(h.controller.snapshot(h.room)).toBe(LEGACY_MINDROOM_COMMANDS);

    agent.signed = true;
    await h.reply(agent, [brew]);
    expect(h.controller.snapshot(h.room)).toEqual([brew]);
    h.leave(agent.userId);
    expect(h.controller.snapshot(h.room)).toBe(LEGACY_MINDROOM_COMMANDS);
    await h.reply(agent, [brew]);
    expect(h.controller.snapshot(h.room)).toBe(LEGACY_MINDROOM_COMMANDS);
  });

  it('merges multiple runtimes in stable order, drops commands removed by each runtime, and keeps the cache account-scoped', async () => {
    const a = device('alpha');
    const b = device('beta');
    const h = setup([b, a]);
    h.controller.subscribe(h.room, vi.fn());
    await h.flush();
    const next = { ...brew, name: 'pour', syntax: '/pour' };
    await h.reply(b, [next, { ...brew, builtin: true, aliases: ['espresso'] }]);
    await h.reply(a, [brew]);
    expect(h.controller.snapshot(h.room)).toEqual([
      { ...brew, builtin: true, aliases: ['coffee', 'espresso'] },
      next,
    ]);

    const fresh = setup([a, b]);
    client = fresh.mx;
    const { result, unmount } = renderHook(() => useRoomMindroomCommands(fresh.room));
    expect(result.current).toEqual(h.controller.snapshot(h.room));
    await fresh.flush();
    expect(fresh.requests).toHaveLength(0);
    const other = setup([a, b], '@someone-else:test');
    expect(other.controller.seed(other.room)).toBe(LEGACY_MINDROOM_COMMANDS);
    const noAgents = setup([]);
    expect(noAgents.controller.seed(noAgents.room)).toBe(LEGACY_MINDROOM_COMMANDS);
    expect(localStorage.getItem(commandCatalogStorageKey(VIEWER))).toContain('espresso');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    const releaseMenu = fresh.controller.subscribe(fresh.room, vi.fn());
    await fresh.flush();
    expect(fresh.requests).toHaveLength(0);
    releaseMenu();
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    await fresh.flush();
    expect(fresh.requests).toHaveLength(2); // One request ID, encrypted separately to each runtime.
    expect(new Set(fresh.requests.map((r) => r.request_id)).size).toBe(1);
    await fresh.reply(a, []);
    await fresh.reply(b, [next]);
    expect(result.current).toEqual([next]);
    unmount();
  });

  it('forces discovery on both reload spellings, refreshes after reload, and cancels when unmounted or stopped', async () => {
    const agent = device('alpha');
    const h = setup([agent]);
    const stopWatching = h.controller.subscribe(h.room, vi.fn());
    await h.flush();
    await h.reply(agent, [brew]);
    refreshAfterPluginReload(h.mx, h.room, '/reload-plugins-other');
    await h.flush();
    expect(h.requests).toHaveLength(1);
    refreshAfterPluginReload(h.mx, h.room, '/reload-plugins');
    await h.flush();
    expect(h.requests).toHaveLength(2);
    await h.reply(agent, [brew]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(h.requests).toHaveLength(3);
    await h.reply(agent, []);
    expect(h.controller.snapshot(h.room)).toEqual([]);

    refreshAfterPluginReload(h.mx, h.room, '!reload-plugins');
    await h.flush();
    expect(h.requests).toHaveLength(4);
    stopWatching();
    await vi.advanceTimersByTimeAsync(12_000);
    expect(h.requests).toHaveLength(4);
    const unsubscribe = h.controller.subscribe(h.room, vi.fn());
    refreshAfterPluginReload(h.mx, h.room, '!reload-plugins');
    h.events.emit(ClientEvent.Sync, SyncState.Stopped);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(h.requests).toHaveLength(4);
    expect(h.events.listenerCount(ClientEvent.ReceivedToDeviceMessage)).toBe(0);
    expect(h.controller.snapshot(h.room)).toBe(LEGACY_MINDROOM_COMMANDS);
    unsubscribe();
  });
});
