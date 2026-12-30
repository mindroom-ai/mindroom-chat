import {
  createClient,
  Device,
  EventStatus,
  MatrixEvent,
  MatrixEventEvent,
  MatrixScheduler,
  Room,
  ClientEvent,
  RoomMemberEvent,
  RoomStateEvent,
  RoomEvent,
  SyncState,
  type SendToDeviceContentMap,
  type IStateEventWithRoomId,
} from 'matrix-js-sdk';
import { DecryptionError, type CryptoBackend } from 'matrix-js-sdk/lib/common-crypto/CryptoBackend';
import { CryptoEvent, DecryptionFailureCode, type CryptoApi } from 'matrix-js-sdk/lib/crypto-api';
import { logger } from 'matrix-js-sdk/lib/logger';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getModelController,
  getPassiveModelController,
  disposeModelController,
  isConfirmedModelSendTarget,
} from './modelController';
import { MODEL_CONFIRMATION_TIMEOUT } from './modelProtocol';
import { THREAD_MODEL_KEY } from '../matrix/protocol/threadModel';
import { AI_RUN_METADATA_KEY } from '../matrix/protocol/aiRun';
import { resolveCompactThreadParticipantModels } from '../threads/overview/compactThreadParticipantModel';

const viewer = '@viewer:test';
const router = '@mindroom_router:test';
const helper = '@mindroom_helper:test';
const modelRequestOf = (messages: SendToDeviceContentMap) =>
  messages.values().next().value!.values().next().value!.encrypted;
beforeEach(() => {
  // Expected SDK offline/retry logs are not application failures.
  vi.spyOn(logger, 'debug').mockImplementation(() => {});
  vi.spyOn(logger, 'log').mockImplementation(() => {});
  vi.spyOn(logger, 'error').mockImplementation(() => {});
});
const cleanups: (() => void)[] = [];
const flush = async () => {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
};
const threadMessage = (room: Room, event_id: string, relation?: object) =>
  new MatrixEvent({
    event_id,
    room_id: room.roomId,
    sender: viewer,
    type: 'm.room.message',
    content: { msgtype: 'm.text', body: 'Message', ...(relation && { 'm.relates_to': relation }) },
  });
const setup = (lazyLoadMembers = false, userId = viewer, roomId = '!room:test') => {
  vi.useFakeTimers();
  const mx = createClient({
    baseUrl: 'https://test',
    userId,
    deviceId: 'LOCAL',
    scheduler: new MatrixScheduler(() => -1),
  });
  const rooms = new Map<string, Room>();
  const memberOf = (room: Room, id: string, membership = 'join') => {
    room.currentState.setStateEvents([
      new MatrixEvent({
        type: 'm.room.member',
        room_id: room.roomId,
        sender: id,
        state_key: id,
        content: { membership },
      }),
    ]);
  };
  const addRoom = (id: string) => {
    const added = new Room(id, mx, userId, { lazyLoadMembers });
    [userId, ...(lazyLoadMembers ? [] : [router, helper])].forEach((id) => memberOf(added, id));
    rooms.set(id, added);
    return added;
  };
  const room = addRoom(roomId);
  room.addKnownEvent(threadMessage(room, '$root'));
  const fetchEvent = vi
    .spyOn(mx, 'fetchRoomEvent')
    .mockRejectedValue(new Error('Event unavailable'));
  const member = (id: string, membership = 'join') => memberOf(room, id, membership);
  vi.spyOn(mx, 'getRoom').mockImplementation((id) => rooms.get(id ?? '') ?? null);
  const device = (userId = router, deviceId = 'DEVICE', key = 'curve') =>
    new Device({
      userId,
      deviceId,
      algorithms: ['m.olm.v1.curve25519-aes-sha2'],
      keys: new Map([['curve25519:' + deviceId, key]]),
    });
  const devices = new Map([[router, new Map([['DEVICE', device()]])]]);
  const crypto = {
    getUserDeviceInfo: vi.fn(async () => devices),
    getDeviceVerificationStatus: vi.fn(async () => ({ signedByOwner: true })),
    encryptToDeviceMessages: vi.fn(async (_type, recipients, content) => ({
      eventType: 'm.room.encrypted',
      batch: recipients.map((r: object) => ({ ...r, payload: { encrypted: content } })),
    })),
  };
  vi.spyOn(mx, 'getCrypto').mockReturnValue(crypto as unknown as CryptoApi);
  const sent: SendToDeviceContentMap[] = [];
  const sendToDevice = vi.spyOn(mx, 'sendToDevice').mockImplementation(async (_type, messages) => {
    sent.push(messages);
    return {};
  });
  const send = vi.spyOn(mx, 'sendMessage').mockResolvedValue({ event_id: '$command' });
  const controller = getModelController(mx);
  cleanups.push(() => disposeModelController(mx));
  const snapshot = (thread = '$root') => controller.getSnapshot(room, thread);
  const response = (request: any, changes: any = {}, identity: any = {}, sender = router) => {
    mx.emit(ClientEvent.ReceivedToDeviceMessage, {
      message: {
        type: 'io.mindroom.models.response',
        sender,
        content: {
          version: 1,
          request_id: request.request_id,
          room_id: request.room_id,
          ...(request.thread_id ? { thread_id: request.thread_id } : {}),
          capabilities: ['model_selection'],
          agent_user_ids: [helper],
          catalog_revision: 'revision',
          models: [
            { key: 'fast', display_name: 'Quick', provider: 'openai', id: 'model' },
            { key: 'reset', display_name: 'Reset model', provider: 'openai', id: 'model2' },
          ],
          selection: { override: null, inherited: [{ entity: 'helper', model: 'fast' }] },
          ...changes,
        },
      },
      encryptionInfo:
        identity === null
          ? null
          : {
              sender,
              senderDevice: 'FORGED',
              senderVerified: false,
              senderCurve25519KeyBase64: 'curve',
              ...identity,
            },
    });
  };
  const request = () => modelRequestOf(sent.at(-1)!);
  const discover = async (changes?: object, target = room, threadId = '$root') => {
    const unsubscribe = controller.subscribe(target, threadId, () => {});
    await flush();
    response(request(), changes);
    await flush();
    await vi.advanceTimersByTimeAsync(12000);
    return unsubscribe;
  };
  const ack = (changes: any = {}, eventChanges: any = {}) => {
    const event = new MatrixEvent({
      event_id: '$ack',
      type: 'm.room.message',
      sender: router,
      room_id: room.roomId,
      content: {
        msgtype: 'm.notice',
        body: 'Model selected',
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
        'io.mindroom.model_selection_result': {
          version: 1,
          command_event_id: '$command',
          room_id: room.roomId,
          thread_id: '$root',
          runtime_user_id: router,
          runtime_device_id: 'DEVICE',
          operation: 'set',
          model: 'fast',
          status: 'applied',
          override: 'fast',
          ...changes,
        },
      },
      ...eventChanges,
    });
    mx.emit(ClientEvent.Event, event);
    return event;
  };
  const message = (
    sender: string,
    body: string,
    id: string,
    reply?: { eventId: string; isFallback: boolean }
  ) =>
    mx.emit(
      ClientEvent.Event,
      new MatrixEvent({
        event_id: id,
        type: 'm.room.message',
        sender,
        room_id: room.roomId,
        content: {
          msgtype: 'm.text',
          body,
          'm.relates_to': {
            rel_type: 'm.thread',
            event_id: '$root',
            ...(reply && {
              'm.in_reply_to': { event_id: reply.eventId },
              is_falling_back: reply.isFallback,
            }),
          },
        },
      })
    );
  return {
    mx,
    room,
    addRoom,
    member,
    device,
    devices,
    crypto,
    sendToDevice,
    fetchEvent,
    sent,
    send,
    controller,
    snapshot,
    response,
    request,
    discover,
    ack,
    message,
  };
};
afterEach(() => {
  cleanups.splice(0).forEach((fn) => fn());
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('persisted room catalogs', () => {
  const key = `mindroom_client_model_catalogs::${viewer}`;
  const values = new Map<string, string>();
  const cachedCatalog = {
    runtime: {
      id: JSON.stringify([router, 'DEVICE', 'curve']),
      userId: router,
      deviceId: 'DEVICE',
      curveKey: 'curve',
    },
    models: [{ key: 'fast', display_name: 'Quick', provider: 'openai', id: 'model' }],
    agentUserIds: [helper],
    inherited: [{ entity: 'helper', model: 'fast' }],
  };
  beforeEach(() => {
    vi.stubGlobal('localStorage', {
      getItem: (name: string) => values.get(name) ?? null,
      setItem: (name: string, value: string) => values.set(name, value),
      removeItem: (name: string) => values.delete(name),
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    values.clear();
  });

  it('reads a persisted catalog without creating a thread scope or starting discovery', () => {
    const roomId = '!room:test';
    values.set(key, JSON.stringify({ version: 1, rooms: { [roomId]: [cachedCatalog] } }));
    const h = setup();
    const listener = vi.fn();
    const unwatch = h.controller.watchRoomModels(roomId, listener);
    expect(h.controller.getRoomModels(roomId)).toEqual([cachedCatalog]);
    expect(h.controller.getThreadModelOverrides(roomId, '$unknown')).toEqual([]);
    expect(h.controller.getRoomModelVersion(roomId)).toBe(0);
    expect(h.sendToDevice).not.toHaveBeenCalled();
    expect(h.crypto.getUserDeviceInfo).not.toHaveBeenCalled();
    expect(h.mx.listenerCount(ClientEvent.ReceivedToDeviceMessage)).toBe(0);
    expect(listener).not.toHaveBeenCalled();
    unwatch();
  });

  it('watches catalog changes and live overrides, scoped to the affected room', async () => {
    const h = setup();
    const roomId = h.room.roomId;
    const passive = vi.fn(() => h.controller.getRoomModelVersion(roomId));
    const elsewhere = vi.fn();
    const unwatch = h.controller.watchRoomModels(roomId, passive);
    const unwatchElsewhere = h.controller.watchRoomModels('!elsewhere:test', elsewhere);
    const closePicker = await h.discover({ selection: { override: 'fast', inherited: [] } });
    expect(h.controller.getRoomModels(roomId)).toHaveLength(1);
    expect(h.controller.getThreadModelOverrides(roomId, '$root')).toEqual([
      { runtimeId: cachedCatalog.runtime.id, override: 'fast' },
    ]);
    expect(passive).toHaveLastReturnedWith(h.controller.getRoomModelVersion(roomId));
    const before = h.controller.getRoomModelVersion(roomId);
    closePicker();
    expect(h.controller.getRoomModelVersion(roomId)).toBeGreaterThan(before);
    expect(passive).toHaveLastReturnedWith(h.controller.getRoomModelVersion(roomId));
    expect(elsewhere).not.toHaveBeenCalled();
    unwatch();
    unwatchElsewhere();
    passive.mockClear();
    h.controller.dispose();
    expect(h.controller.getRoomModels(roomId)).toEqual([]);
    expect(h.controller.getThreadModelOverrides(roomId, '$root')).toEqual([]);
    expect(passive).not.toHaveBeenCalled();
  });

  it('does not let a closed or newly reopened picker mask a later reset and reply', async () => {
    const h = setup();
    const { roomId } = h.room;
    const events = [
      new MatrixEvent({
        event_id: '$command',
        room_id: roomId,
        sender: viewer,
        type: 'm.room.message',
        content: {
          msgtype: 'm.text',
          body: '!model reset',
          'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
        },
      }),
    ];
    vi.spyOn(h.room, 'getThread').mockReturnValue({ events } as ReturnType<Room['getThread']>);
    const badges = () =>
      resolveCompactThreadParticipantModels(h.room, '$root', undefined, [helper], viewer, {
        roomModel: undefined,
        catalogs: h.controller.getRoomModels(roomId),
        threadOverrides: (id) => h.controller.getThreadModelOverrides(roomId, id),
      });
    const close = await h.discover({
      models: [
        { key: 'fast', provider: 'google', id: 'gemini-example' },
        { key: 'default', provider: 'anthropic', id: 'claude-example' },
      ],
      selection: { override: 'fast', inherited: [{ entity: 'helper', model: 'default' }] },
    });
    expect(badges()).toEqual([{ provider: 'google', id: 'gemini-example' }]);
    close();
    events.push(
      h.ack({ operation: 'reset', model: undefined, override: null }, { origin_server_ts: 10 })
    );
    expect(badges()).toEqual([{ provider: 'anthropic', id: 'claude-example' }]);
    events.push(
      new MatrixEvent({
        event_id: '$new-reply',
        room_id: roomId,
        sender: helper,
        origin_server_ts: 20,
        type: 'm.room.message',
        content: {
          'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
          [AI_RUN_METADATA_KEY]: { version: 1, model: { provider: 'openai', id: 'gpt-example' } },
        },
      })
    );
    expect(badges()).toEqual([{ provider: 'openai', id: 'gpt-example' }]);
    const closeAgain = h.controller.subscribe(h.room, '$root', () => {});
    expect(h.snapshot().loading).toBe(true);
    expect(badges()).toEqual([{ provider: 'openai', id: 'gpt-example' }]);
    closeAgain();
  });

  it('does not publish during inactive-scope eviction or on an unchanged discovery', async () => {
    const h = setup();
    const roomId = h.room.roomId;
    const changed = vi.fn();
    const unwatch = h.controller.watchRoomModels(roomId, changed);
    const selection = { override: 'fast', inherited: [] };
    const close = await h.discover({ selection });
    changed.mockClear();
    h.controller.refresh(h.room, '$root');
    expect(h.snapshot().loading).toBe(true);
    expect(changed).not.toHaveBeenCalled();
    await flush();
    h.response(h.request(), { selection });
    await flush();
    expect(h.snapshot().loading).toBe(false);
    expect(changed).not.toHaveBeenCalled();
    close();
    expect(changed).toHaveBeenCalledOnce();
    changed.mockClear();
    for (let i = 0; i < 64; i += 1) h.snapshot('$cold-' + i);
    expect(h.controller.getThreadModelOverrides(roomId, '$root')).toEqual([]);
    expect(changed).not.toHaveBeenCalled();
    unwatch();
  });

  it('exposes Settings models to cards without writing the composer cache or tying them to scope eviction', async () => {
    const h = setup();
    const roomId = h.room.roomId;
    const changed = vi.fn();
    const unwatch = h.controller.watchRoomModels(roomId, changed);
    const close = h.controller.subscribeRoomCatalog(h.room, () => {});
    await flush();
    h.response(h.request());
    await flush();
    expect(h.controller.getRoomModels(roomId)[0]?.models.map((model) => model.key)).toEqual([
      'fast',
      'reset',
    ]);
    expect(values.has(key)).toBe(false);
    expect(changed).toHaveBeenCalledOnce();
    changed.mockClear();
    close();
    for (let i = 0; i < 64; i += 1) expect(h.snapshot('$cold-' + i).eligible).toBe(false);
    expect(h.controller.getRoomModels(roomId)).toHaveLength(1);
    expect(changed).not.toHaveBeenCalled();
    unwatch();
  });

  it('keeps the latest catalog for a runtime across Settings and thread discovery', async () => {
    const h = setup();
    const { roomId } = h.room;
    const inheritedBadge = () =>
      resolveCompactThreadParticipantModels(h.room, '$root', undefined, [helper], viewer, {
        roomModel: undefined,
        catalogs: h.controller.getRoomModels(roomId),
        threadOverrides: (id) => h.controller.getThreadModelOverrides(roomId, id),
      });
    const settingsReply = async (provider: string, id: string) => {
      const close = h.controller.subscribeRoomCatalog(h.room, () => {});
      await flush();
      h.response(h.request(), { models: [{ key: 'fast', provider, id }] });
      await flush();
      close();
    };
    await settingsReply('openai', 'gpt-example');
    expect(inheritedBadge()).toEqual([{ provider: 'openai', id: 'gpt-example' }]);
    expect(values.has(key)).toBe(false);

    const closeThread = await h.discover({
      models: [{ key: 'fast', provider: 'google', id: 'gemini-example' }],
    });
    closeThread();
    expect(h.controller.getRoomModels(roomId)).toHaveLength(1);
    expect(inheritedBadge()).toEqual([{ provider: 'google', id: 'gemini-example' }]);
    expect(values.get(key)).toContain('gemini-example');

    await settingsReply('anthropic', 'claude-example');
    expect(h.controller.getRoomModels(roomId)).toHaveLength(1);
    expect(inheritedBadge()).toEqual([{ provider: 'anthropic', id: 'claude-example' }]);
    expect(values.get(key)).toContain('gemini-example');
    expect(values.get(key)).not.toContain('claude-example');
  });

  it('resolves an open thread override against the latest catalog from Settings', async () => {
    const h = setup();
    const { roomId } = h.room;
    const badges = () =>
      resolveCompactThreadParticipantModels(h.room, '$root', undefined, [helper], viewer, {
        roomModel: undefined,
        catalogs: h.controller.getRoomModels(roomId),
        threadOverrides: (id) => h.controller.getThreadModelOverrides(roomId, id),
      });
    const closeThread = await h.discover({
      models: [{ key: 'fast', provider: 'google', id: 'gemini-example' }],
      selection: { override: 'fast', inherited: [] },
    });
    expect(badges()).toEqual([{ provider: 'google', id: 'gemini-example' }]);

    const closeSettings = h.controller.subscribeRoomCatalog(h.room, () => {});
    await flush();
    h.response(h.request(), {
      models: [{ key: 'fast', provider: 'openai', id: 'gpt-example' }],
      selection: { override: null, inherited: [] },
    });
    await flush();
    expect(badges()).toEqual([{ provider: 'openai', id: 'gpt-example' }]);
    closeSettings();
    closeThread();
    expect(badges()).toEqual([undefined]);
  });

  it('notifies badge watchers when a catalog adds or removes a supported reasoning level', async () => {
    const h = setup();
    const { roomId } = h.room;
    const close = await h.discover();
    const changed = vi.fn();
    const unwatch = h.controller.watchRoomModels(roomId, changed);
    for (const levels of [['low', 'high'], ['low']]) {
      h.controller.refresh(h.room, '$root');
      await flush();
      const models = h.controller
        .getRoomModels(roomId)[0]!
        .models.map((model) =>
          model.key === 'fast'
            ? { ...model, reasoning_levels: levels, reasoning_default: 'low' }
            : model
        );
      h.response(h.request(), { models });
      await flush();
      expect(h.controller.getRoomModels(roomId)[0]?.models[0]?.reasoning_levels).toEqual(levels);
      expect(changed).toHaveBeenCalledOnce();
      changed.mockClear();
    }
    close();
    unwatch();
  });

  it.each(['DevicesUpdated', 'invalid command runtime'])(
    'keeps other persisted runtimes after %s and restart',
    async (cause) => {
      const h = setup();
      const { roomId } = h.room;
      const runtimes = () =>
        h.controller.getRoomModels(roomId).map(({ runtime }) => runtime.userId);
      const release = h.controller.retain();
      const alpha = '@mindroom_alpha:test';
      h.member(alpha, 'join');
      h.devices.set(alpha, new Map([['DEV_A', h.device(alpha, 'DEV_A', 'curve-a')]]));
      const close = h.controller.subscribe(h.room, '$root', () => {});
      await flush();
      const request = h.request();
      h.response(request);
      h.response(request, {}, { senderCurve25519KeyBase64: 'curve-a' }, alpha);
      await flush();
      expect(runtimes()).toEqual([router, alpha]);
      expect(values.get(key)).toContain(router);
      expect(values.get(key)).toContain(alpha);
      const changed = vi.fn();
      const unwatch = h.controller.watchRoomModels(roomId, changed);
      if (cause === 'DevicesUpdated') {
        h.devices.delete(router);
        h.mx.emit(CryptoEvent.DevicesUpdated, [router], false);
        expect(runtimes()).toEqual([router, alpha]);
        await flush();
        close();
      } else {
        h.controller.chooseRuntime(h.room, '$root', cachedCatalog.runtime.id);
        h.devices.get(router)!.delete('DEVICE');
        h.controller.selectModel(h.room, '$root', 'fast');
        await flush();
        expect(h.send).not.toHaveBeenCalled();
        close();
      }
      expect(runtimes()).toEqual([alpha]);
      expect(changed).toHaveBeenCalledOnce();
      unwatch();
      release();
      expect(runtimes()).toEqual([]);
      const releaseAgain = h.controller.retain();
      expect(runtimes()).toEqual([alpha]);
      releaseAgain();
    }
  );

  it.each(['thread', 'Settings'])('prunes stale devices via %s discovery', async (source) => {
    const h = setup();
    const { roomId } = h.room;
    const release = h.controller.retain();
    const close = await h.discover();
    close();
    release();
    h.devices.set(router, new Map([['DEVICE_B', h.device(router, 'DEVICE_B', 'curve-b')]]));
    const releaseAgain = h.controller.retain();
    const read = () => h.controller.getRoomModels(roomId);
    expect(read()).toMatchObject([
      {
        runtime: { deviceId: 'DEVICE' },
        models: [{ provider: 'openai' }, { provider: 'openai' }],
      },
    ]);
    const changed = vi.fn();
    const unwatch = h.controller.watchRoomModels(roomId, changed);
    const closeAgain =
      source === 'Settings'
        ? h.controller.subscribeRoomCatalog(h.room, () => {})
        : h.controller.subscribe(h.room, '$root', () => {});
    await flush();
    h.response(
      h.request(),
      {
        models: [{ key: 'fast', provider: 'google', id: 'gemini-example' }],
      },
      { senderCurve25519KeyBase64: 'curve-b' }
    );
    await flush();
    const replacement = [{ runtime: { deviceId: 'DEVICE_B' }, models: [{ provider: 'google' }] }];
    expect(read()).toMatchObject(replacement);
    expect(changed).toHaveBeenCalled();
    unwatch();
    closeAgain();
    releaseAgain();
    const releaseAfterRestart = h.controller.retain();
    // Settings can prune a stale seed without persisting its replacement.
    expect(read()).toMatchObject(source === 'Settings' ? [] : replacement);
    releaseAfterRestart();
  });

  it('does not create a passive controller for a minimal client mock', () => {
    const getUserId = vi.fn(() => viewer);
    expect(
      getPassiveModelController({ getUserId } as unknown as ReturnType<typeof createClient>)
    ).toBeUndefined();
    expect(getUserId).not.toHaveBeenCalled();
  });

  it('persists a read-only thread seed even when leaving before discovery finishes', async () => {
    const first = setup();
    first.devices.get(router)!.set('SECOND', first.device(router, 'SECOND', 'curve2'));
    const unsubscribe = first.controller.subscribe(first.room, '$root', () => {});
    await flush();
    first.response(first.request(), {
      selection: { override: 'reset', inherited: cachedCatalog.inherited },
    });
    await flush();
    expect(first.snapshot()).toMatchObject({ loading: true, canMutate: true, override: 'reset' });
    const { models } = first.snapshot();
    unsubscribe();
    first.controller.dispose();

    const reloaded = setup();
    expect(reloaded.snapshot('$new')).toMatchObject({
      eligible: true,
      models,
      override: null,
      inherited: cachedCatalog.inherited,
      canMutate: false,
    });
    expect(reloaded.snapshot('$new').runtime).toBeUndefined();
    expect(reloaded.sendToDevice).not.toHaveBeenCalled();
  });

  it.each(['select', 'reset'])(
    'blocks %s on an unanswered thread when a signed disk-only runtime remains',
    async (operation) => {
      values.set(key, JSON.stringify({ version: 1, rooms: { '!room:test': [cachedCatalog] } }));
      const h = setup();
      h.devices.get(router)!.set('SECOND', h.device(router, 'SECOND', 'curve2'));
      h.controller.subscribe(h.room, '$unanswered', () => {});
      await flush();
      h.controller.subscribe(h.room, '$answered', () => {});
      await flush();
      h.response(h.request(), {}, { senderCurve25519KeyBase64: 'curve2' });
      await vi.advanceTimersByTimeAsync(12000);

      expect(h.controller.getRoomModels(h.room.roomId)).toHaveLength(2);
      expect(h.snapshot('$answered')).toMatchObject({
        runtime: { deviceId: 'SECOND' },
        canMutate: true,
      });
      if (operation === 'select') h.controller.selectModel(h.room, '$unanswered', 'fast');
      else h.controller.resetToRoomDefault(h.room, '$unanswered');
      await flush();
      expect(h.send).not.toHaveBeenCalled();
      expect(h.snapshot('$unanswered')).toMatchObject({
        eligible: true,
        runtime: undefined,
        runtimes: [],
        canMutate: false,
      });
    }
  );

  it.each(['cold scope', 'watched scope'])(
    'preserves a disk seed through lazy hydration (%s)',
    async (kind) => {
      await setup().discover();
      const h = setup(true);
      // Relay the SDK's synchronous per-member events, even though membersLoaded() is already true.
      h.room.currentState.on(RoomStateEvent.NewMember, (_event, _state, member) => {
        member.on(RoomMemberEvent.Membership, (event, changed) => {
          h.mx.emit(RoomMemberEvent.Membership, event, changed);
        });
      });
      vi.spyOn(h.mx, 'members').mockResolvedValue({
        chunk: [router, helper].map((id) => ({
          type: 'm.room.member',
          room_id: h.room.roomId,
          sender: id,
          state_key: id,
          content: { membership: 'join' },
        })) as IStateEventWithRoomId[],
      });
      if (kind === 'watched scope') {
        cleanups.push(
          h.controller.retain(),
          h.controller.watch(h.room, '$root', () => {})
        );
        const unrelated = '@someone:test';
        h.member(unrelated);
        h.mx.emit(RoomMemberEvent.Membership, new MatrixEvent({}), h.room.getMember(unrelated)!);
      }
      expect(h.snapshot()).toMatchObject({
        eligible: true,
        models: [
          expect.objectContaining({ key: 'fast' }),
          expect.objectContaining({ key: 'reset' }),
        ],
        canMutate: false,
      });
      h.controller.selectModel(h.room, '$root', 'fast');
      expect(h.send).not.toHaveBeenCalled();
      expect(h.sendToDevice).not.toHaveBeenCalled();
      h.controller.subscribe(h.room, '$root', () => {});
      await flush();
      expect(h.room.membersLoaded()).toBe(true);
      expect(h.snapshot()).toMatchObject({ eligible: true, loading: true, canMutate: false });
      expect(h.snapshot().models).not.toHaveLength(0);
      expect(setup().snapshot().eligible).toBe(true);

      h.member(helper, 'leave');
      expect(h.snapshot().eligible).toBe(false);
      expect(setup().snapshot().eligible).toBe(false);
    }
  );

  it('shows the saved catalog when returning after a cancelled hydration probe', async () => {
    const first = setup();
    await first.discover();
    const h = setup(true);
    let finishLoading!: () => void;
    const loading = new Promise<void>((resolve) => {
      finishLoading = resolve;
    });
    vi.spyOn(h.mx, 'members').mockImplementation(async () => {
      await loading;
      return {
        chunk: [router, helper].map((id) => ({
          type: 'm.room.member',
          room_id: h.room.roomId,
          sender: id,
          state_key: id,
          content: { membership: 'join' },
        })) as IStateEventWithRoomId[],
      };
    });

    const leave = h.controller.subscribe(h.room, '$root', () => {});
    expect(h.snapshot().eligible).toBe(true);
    leave();
    finishLoading();
    await flush();
    expect(h.room.membersLoaded()).toBe(true);
    expect(h.sendToDevice).not.toHaveBeenCalled();

    h.controller.subscribe(h.room, '$root', () => {});
    expect(h.snapshot()).toMatchObject({
      eligible: true,
      models: first.snapshot().models,
      loading: true,
      canMutate: false,
    });
    expect(h.snapshot().runtime).toBeUndefined();
  });

  describe.each([
    { composer: 'existing thread', threadId: '$root' },
    { composer: 'new thread', threadId: undefined },
  ])('$composer with a lazy roster', ({ threadId }) => {
    const capabilities = ['model_selection', 'thread_model_on_root'];
    it.each(['leave', 'ban', 'missing'])(
      'hides cached rows after evidence its agent is %s',
      async (membership) => {
        await setup().discover({ capabilities });
        const h = setup(true);
        const snapshot = () => h.controller.getSnapshot(h.room, threadId);
        h.member(router);
        if (membership !== 'missing') h.member(helper, membership);
        expect(snapshot()).toMatchObject({ eligible: membership === 'missing', canMutate: false });
        vi.spyOn(h.mx, 'members').mockResolvedValue({ chunk: [] });
        h.controller.subscribe(h.room, threadId, () => {});
        await flush();
        expect(h.room.membersLoaded()).toBe(true);
        expect(snapshot()).toMatchObject({ eligible: false, models: [], canMutate: false });
      }
    );

    it('removes visible cached rows immediately when an agent leaves during hydration', async () => {
      await setup().discover({ capabilities });
      const h = setup(true);
      const snapshot = () => h.controller.getSnapshot(h.room, threadId);
      h.member(router);
      h.member(helper);
      let hydrate!: () => void;
      vi.spyOn(h.mx, 'members').mockImplementation(async () => {
        await new Promise<void>((resolve) => {
          hydrate = resolve;
        });
        return { chunk: [] };
      });
      expect(snapshot().eligible).toBe(true);
      h.controller.subscribe(h.room, threadId, () => {});
      await flush();
      h.member(helper, 'leave');
      h.mx.emit(RoomMemberEvent.Membership, new MatrixEvent({}), h.room.getMember(helper)!);
      const hidden = { eligible: false, models: [], inherited: [], canMutate: false };
      expect(h.room.membersLoaded()).toBe(false);
      expect(snapshot()).toMatchObject(hidden);
      hydrate();
      await flush();
      expect(h.room.membersLoaded()).toBe(true);
      expect(snapshot()).toMatchObject(hidden);
    });
  });

  it('does not name a cached agent that left before this client started', async () => {
    const h = setup();
    const other = '@mindroom_other:test';
    h.member(other);
    h.controller.subscribe(h.room, '$root', () => {});
    await flush();
    h.response(h.request(), {
      agent_user_ids: [helper, other],
      selection: {
        override: null,
        inherited: [{ entity: 'other', model: 'fast', user_id: other }],
      },
    });
    await flush();
    await vi.advanceTimersByTimeAsync(12000);

    const reloaded = setup(); // Only the viewer, router and helper remain joined.
    expect(reloaded.snapshot()).toMatchObject({ eligible: true, inherited: [] });
  });

  it('requires a verified answer for the scope before a seeded model can be selected', async () => {
    const first = setup();
    await first.discover();
    const reloaded = setup();
    reloaded.controller.subscribe(reloaded.room, '$new', () => {});
    expect(reloaded.snapshot('$new')).toMatchObject({
      eligible: true,
      loading: true,
      canMutate: false,
    });
    await flush();
    reloaded.response(reloaded.request(), {}, null);
    await flush();
    reloaded.controller.selectModel(reloaded.room, '$new', 'fast');
    reloaded.controller.resetToRoomDefault(reloaded.room, '$new');
    await flush();
    expect(reloaded.send).not.toHaveBeenCalled();

    reloaded.response(reloaded.request(), { models: [cachedCatalog.models[0]] });
    await flush();
    expect(reloaded.snapshot('$new')).toMatchObject({
      canMutate: true,
      models: cachedCatalog.models,
    });
    reloaded.controller.selectModel(reloaded.room, '$new', 'fast');
    await flush();
    expect(reloaded.send).toHaveBeenCalledOnce();
  });

  it('shows a persisted root catalog before hydration but requires its own reply for a draft', async () => {
    const capabilities = ['model_selection', 'thread_model_on_root'];
    const first = setup();
    await first.discover({ capabilities });
    const h = setup(true);
    const snapshot = () => h.controller.getSnapshot(h.room, undefined);
    const models = first.snapshot().models;
    vi.spyOn(h.mx, 'members').mockResolvedValue({
      chunk: [router, helper].map((id) => ({
        type: 'm.room.member',
        room_id: h.room.roomId,
        sender: id,
        state_key: id,
        content: { membership: 'join' },
      })) as IStateEventWithRoomId[],
    });
    expect(h.room.membersLoaded()).toBe(false);
    expect(snapshot()).toMatchObject({ eligible: true, models, canMutate: false });
    h.controller.subscribe(h.room, undefined, () => {});
    h.controller.selectModel(h.room, undefined, 'fast');
    h.controller.restoreRootModelDraft(h.room, {
      [THREAD_MODEL_KEY]: {
        version: 1,
        runtime_user_id: router,
        runtime_device_id: 'DEVICE',
        model: 'fast',
      },
    });
    expect(h.controller.takeRootModelDraft(h.room)).toBeUndefined();
    await flush();
    expect(h.room.membersLoaded()).toBe(true);
    expect(snapshot()).toMatchObject({ eligible: true, models, canMutate: false });
    h.response(h.request(), { capabilities });
    await flush();
    expect(snapshot()).toMatchObject({ eligible: true, models, canMutate: true });
    h.controller.selectModel(h.room, undefined, 'fast');
    expect(h.controller.takeRootModelDraft(h.room)?.[THREAD_MODEL_KEY].model).toBe('fast');
  });

  it('does not seed another account even when it shares the room and agents', async () => {
    const first = setup();
    await first.discover();
    expect(setup().snapshot().eligible).toBe(true);
    first.controller.dispose(); // Switching accounts stops this client without signing it out.
    const other = setup(false, '@other:test');
    expect(other.snapshot().eligible).toBe(false);
    expect(setup().snapshot().eligible).toBe(true);
  });

  it('does not seed where the reported agent is no longer joined', async () => {
    await setup().discover();
    const reloaded = setup();
    expect(reloaded.snapshot().eligible).toBe(true);
    reloaded.member(helper, 'leave');
    expect(reloaded.snapshot('$new').eligible).toBe(false);
  });

  it.each(['{', JSON.stringify({ version: 2, rooms: { '!room:test': [cachedCatalog] } })])(
    'ignores unreadable storage %s',
    (raw) => {
      values.set(key, raw);
      expect(setup().snapshot().eligible).toBe(false);
    }
  );

  it('ignores an otherwise valid blob that exceeds the byte cap', () => {
    const raw = JSON.stringify({ version: 1, rooms: { '!room:test': [cachedCatalog] } });
    values.set(key, raw.padEnd(256 * 1024 + 1));
    expect(setup().snapshot().eligible).toBe(false);
  });

  it('validates each stored room catalog before using it', () => {
    const longUserId = `@mindroom_${'a'.repeat(1024)}:test`;
    const invalidCatalogs = [
      {
        ...cachedCatalog,
        models: [{ ...cachedCatalog.models[0], icon_url: 'https://other.test/icon' }],
      },
      { ...cachedCatalog, inherited: [{ entity: 'helper', model: 42 }] },
      { ...cachedCatalog, runtime: { ...cachedCatalog.runtime, deviceId: '' } },
      { ...cachedCatalog, runtime: { ...cachedCatalog.runtime, userId: longUserId } },
      { ...cachedCatalog, runtime: { ...cachedCatalog.runtime, curveKey: 'a'.repeat(1025) } },
    ];
    values.set(
      key,
      JSON.stringify({
        version: 1,
        rooms: { '!room:test': invalidCatalogs, '!other:test': [cachedCatalog] },
      })
    );
    const h = setup();
    h.member(longUserId);
    expect(h.snapshot().eligible).toBe(false);
    expect(setup(false, viewer, '!other:test').snapshot().models).toEqual(cachedCatalog.models);
  });

  it('hides old scope data on an identity mismatch without deleting the signed-in cache', async () => {
    await setup().discover();
    const h = setup();
    expect(h.snapshot().eligible).toBe(true);
    vi.spyOn(h.mx, 'getUserId').mockReturnValue('@other:test');
    h.member('@other:test');
    expect(h.snapshot().eligible).toBe(false);
    expect(h.snapshot('$new').eligible).toBe(false);
    h.controller.refresh(h.room, '$new');
    expect(values.has(key)).toBe(true);
  });

  it('refreshes the in-memory LRU without a disk write for an unchanged non-tail room', async () => {
    for (let room = 0; room < 64; room += 1) {
      await setup(false, viewer, `!room${room}:test`).discover();
    }
    const h = setup(false, viewer, '!room0:test');
    const write = vi.spyOn(localStorage, 'setItem');
    await h.discover();
    expect(write).not.toHaveBeenCalled();
    await h.discover(undefined, h.addRoom('!room64:test'));
    expect(write).toHaveBeenCalledOnce();
    const stored = JSON.parse(values.get(key)!) as { rooms: Record<string, unknown> };
    expect(Object.keys(stored.rooms)).toHaveLength(64);
    expect(setup(false, viewer, '!room64:test').snapshot().eligible).toBe(true);
    expect(setup(false, viewer, '!room0:test').snapshot().eligible).toBe(true);
    expect(setup(false, viewer, '!room1:test').snapshot().eligible).toBe(false);
  });

  const largeModels = Array.from({ length: 24 }, (_, index) => ({
    key: `model-${index}`,
    display_name: 'Model name '.repeat(90),
    provider: 'local',
    id: 'model-id'.repeat(125),
  }));

  it('bounds the stored JSON even when many rooms have large valid catalogs', async () => {
    for (let room = 0; room < 10; room += 1) {
      await setup(false, viewer, `!large${room}:test`).discover({ models: largeModels });
    }
    expect(values.get(key)!.length * 2).toBeLessThanOrEqual(512 * 1024);
    expect(setup(false, viewer, '!large9:test').snapshot().models).toEqual(largeModels);
    expect(setup(false, viewer, '!large0:test').snapshot().eligible).toBe(false);
  });

  it('persists an unchanged catalog again after the storage cap displaced it', async () => {
    const h = setup(false, viewer, '!first:test');
    const other = h.addRoom('!second:test');
    const curves = ['curve', 'curve2', 'curve3'];
    for (const curve of curves.slice(1)) {
      h.devices.get(router)!.set(curve, h.device(router, curve, curve));
    }
    // Each answer fits the wire limit; two rooms with three catalogs each exceed the disk cap.
    const discover = async (room: Room) => {
      const stop = h.controller.subscribe(room, '$root', () => {});
      await flush();
      const request = h.request();
      for (const curve of curves) {
        h.response(request, { models: largeModels }, { senderCurve25519KeyBase64: curve });
      }
      await flush();
      stop();
    };
    const diskRooms = () =>
      Object.keys(
        (
          JSON.parse(values.get(key)!) as {
            rooms: Record<string, unknown>;
          }
        ).rooms
      );
    await discover(h.room);
    expect(diskRooms()).toEqual([h.room.roomId]);
    await discover(other);
    expect(diskRooms()).toEqual([other.roomId]);
    await discover(h.room);
    expect(diskRooms()).toEqual([h.room.roomId]);
    expect(setup(false, viewer, h.room.roomId).snapshot().eligible).toBe(true);
  });

  it('reloads disk seeds when explicitly restarting a disposed controller', async () => {
    const initial = setup();
    const release = initial.controller.retain();
    await initial.discover();
    release();
    const other = setup(false, viewer, '!other:test');
    await other.discover();

    initial.controller.retain();
    expect(initial.controller.getSnapshot(other.room, '$seed')).toMatchObject({
      eligible: true,
      canMutate: false,
    });
  });

  it('uses a fresh sibling offer after restart without another answer from the old thread', async () => {
    const h = setup();
    const close = await h.discover();
    expect(h.snapshot().canMutate).toBe(true);
    h.controller.dispose();
    const release = h.controller.retain();

    const closeSibling = await h.discover(undefined, h.room, '$sibling');
    expect(h.snapshot('$sibling').canMutate).toBe(true);
    expect(h.controller.getRoomModels(h.room.roomId)).toHaveLength(1);
    expect(h.snapshot()).toMatchObject({
      runtime: { deviceId: 'DEVICE' },
      canMutate: true,
      selectionUnknown: true,
    });
    closeSibling();
    close();
    release();
  });

  it('reads only once and does not write for unrelated membership or device events', async () => {
    const read = vi.spyOn(localStorage, 'getItem');
    const h = setup();
    await h.discover();
    h.snapshot('$other');
    expect(read).toHaveBeenCalledExactlyOnceWith(key);
    read.mockClear();
    const write = vi.spyOn(localStorage, 'setItem');
    const remove = vi.spyOn(localStorage, 'removeItem');
    h.member('@someone:test', 'leave');
    h.mx.emit(RoomMemberEvent.Membership, new MatrixEvent({}), h.room.getMember('@someone:test')!);
    h.mx.emit(CryptoEvent.DevicesUpdated, ['@someone:test'], false);
    expect(write).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    h.member(helper, 'leave');
    h.mx.emit(RoomMemberEvent.Membership, new MatrixEvent({}), h.room.getMember(helper)!);
    h.mx.emit(CryptoEvent.DevicesUpdated, [router], false);
    expect(read).not.toHaveBeenCalled();
    expect(values.has(key)).toBe(false);
  });

  it('does not rewrite an unchanged room catalog when it is already the newest', async () => {
    const h = setup();
    await h.discover();
    const write = vi.spyOn(localStorage, 'setItem');
    h.controller.refresh(h.room, '$root');
    await flush();
    h.response(h.request());
    await flush();
    await vi.advanceTimersByTimeAsync(12000);
    expect(write).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'eagerly merges a room catalog without reordering rooms or runtimes (changed=%s)',
    async (changed) => {
      const second = {
        ...cachedCatalog,
        runtime: {
          ...cachedCatalog.runtime,
          id: JSON.stringify([router, 'SECOND', 'curve2']),
          deviceId: 'SECOND',
          curveKey: 'curve2',
        },
      };
      const storage = (catalog: typeof cachedCatalog) =>
        JSON.stringify({
          version: 1,
          rooms: { '!room:test': [catalog, second], '!other:test': [cachedCatalog] },
        });
      values.set(key, storage(cachedCatalog));
      const h = setup();
      h.devices.get(router)!.set('SECOND', h.device(router, 'SECOND', 'curve2'));
      const write = vi.spyOn(localStorage, 'setItem');
      h.controller.subscribe(h.room, '$root', () => {});
      await flush();
      const models = changed
        ? [{ ...cachedCatalog.models[0]!, display_name: 'Quick helper' }]
        : cachedCatalog.models;
      h.response(h.request(), { models });
      await flush();
      expect(h.snapshot()).toMatchObject({ loading: true, canMutate: true });
      expect(values.get(key)).toBe(storage({ ...cachedCatalog, models }));
      expect(write).toHaveBeenCalledTimes(changed ? 1 : 0);
    }
  );

  it('removes the previous disk blob if an invalidation rewrite fails', async () => {
    await setup().discover();
    await setup(false, viewer, '!other:test').discover();
    const a = setup();
    a.controller.retain();
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new DOMException('Storage full', 'QuotaExceededError');
    });
    a.member(helper, 'leave');
    a.mx.emit(RoomMemberEvent.Membership, new MatrixEvent({}), a.room.getMember(helper)!);

    expect(values.has(key)).toBe(false);
  });

  it('ignores duplicate runtime IDs on read', () => {
    values.set(
      key,
      JSON.stringify({ version: 1, rooms: { '!room:test': [cachedCatalog, cachedCatalog] } })
    );
    expect(setup().snapshot().models).toEqual(cachedCatalog.models);
  });

  it('replaces a revoked catalog when only the new signed device answers', async () => {
    const h = setup();
    const capabilities = ['model_selection', 'thread_model_on_root'];
    const close = await h.discover({ capabilities });
    const oldModels = h.snapshot().models;
    close();
    h.devices.get(router)!.set('NEXT', h.device(router, 'NEXT', 'curve-next'));
    h.mx.emit(CryptoEvent.DevicesUpdated, [router], false);
    const earlyReload = setup();
    for (const threadId of ['$next', undefined]) {
      expect(h.controller.getSnapshot(h.room, threadId)).toMatchObject({
        eligible: true,
        runtime: undefined,
        models: oldModels,
        canMutate: false,
      });
      expect.soft(earlyReload.controller.getSnapshot(earlyReload.room, threadId)).toMatchObject({
        eligible: false,
        models: [],
      });
    }

    const models = [{ key: 'spruce', provider: 'local', id: 'spruce-model' }];
    h.controller.subscribe(h.room, '$replacement', () => {});
    await flush();
    h.response(
      h.request(),
      { capabilities, models, selection: { override: null, inherited: [] } },
      { senderCurve25519KeyBase64: 'curve-next' }
    );
    await vi.advanceTimersByTimeAsync(12000);
    expect
      .soft(h.controller.getRoomModels(h.room.roomId))
      .toMatchObject([{ runtime: { deviceId: 'NEXT' } }]);

    const reloaded = setup();
    for (const threadId of ['$next', undefined]) {
      const leave = h.controller.subscribe(h.room, threadId, () => {});
      expect.soft(h.controller.getSnapshot(h.room, threadId)).toMatchObject({
        eligible: true,
        models,
        canMutate: !!threadId,
      });
      leave();
      expect.soft(reloaded.controller.getSnapshot(reloaded.room, threadId)).toMatchObject({
        eligible: true,
        runtime: undefined,
        models,
        canMutate: false,
      });
    }
  });

  it.each(['replaced curve key', 'no signed devices'])(
    'keeps revoked rows in memory until a completed scan excludes the exact device (%s)',
    async (scan) => {
      const h = setup();
      await h.discover({ capabilities: ['model_selection', 'thread_model_on_root'] });
      const { runtime, models } = h.snapshot();
      h.devices.get(router)!.set('NEXT', h.device(router, 'NEXT', 'curve-next'));
      h.mx.emit(CryptoEvent.DevicesUpdated, [router], false);
      expect(h.snapshot('$new')).toMatchObject({ eligible: true, models, canMutate: false });
      expect(h.snapshot()).toMatchObject({ eligible: true, runtime, models, canMutate: false });
      await flush();
      expect(setup().snapshot().eligible).toBe(false);

      if (scan === 'replaced curve key') {
        // Same account and device ID, but its old curve key is no longer signed.
        h.devices.get(router)!.set('DEVICE', h.device(router, 'DEVICE', 'curve-replacement'));
      } else h.devices.delete(router);
      h.mx.emit(CryptoEvent.DevicesUpdated, [router], false);
      expect(h.snapshot()).toMatchObject({ eligible: true, runtime, models, canMutate: false });
      expect(setup().snapshot().eligible).toBe(false);
      await flush();
      expect(h.controller.getRoomModels(h.room.roomId)).toEqual([]);
      expect(h.snapshot('$new').eligible).toBe(false);
      expect(setup().snapshot().eligible).toBe(false);
      expect(h.snapshot()).toMatchObject({ eligible: true, runtime, models, canMutate: false });
    }
  );
});

describe('shared model discovery', () => {
  it('publishes one coherent update for the first response and one for query completion', async () => {
    const h = setup();
    h.devices.get(router)!.set('SECOND', h.device(router, 'SECOND', 'curve2'));
    const heard = vi.fn(h.snapshot);
    h.controller.subscribe(h.room, '$root', heard);
    await flush();
    heard.mockClear();
    h.response(h.request());
    await flush();
    expect(heard).toHaveBeenCalledOnce();
    expect(heard.mock.results[0]?.value).toMatchObject({
      eligible: true,
      loading: true,
      runtime: { deviceId: 'DEVICE' },
      models: expect.arrayContaining([expect.objectContaining({ key: 'fast' })]),
    });
    heard.mockClear();
    h.response(h.request(), {}, { senderCurve25519KeyBase64: 'curve2' });
    await flush();
    expect(heard).toHaveBeenCalledOnce();
    expect(heard.mock.results[0]?.value).toMatchObject({
      eligible: true,
      loading: false,
      models: [],
    });
    expect(h.snapshot().runtimes).toHaveLength(2);
  });

  it('hydrates lazy room membership before considering discovery candidates', async () => {
    const h = setup(true);
    vi.spyOn(h.mx, 'members').mockResolvedValue({
      chunk: [viewer, router, helper].map((id) => ({
        type: 'm.room.member',
        room_id: h.room.roomId,
        sender: id,
        state_key: id,
        content: { membership: 'join' },
      })) as IStateEventWithRoomId[],
    });
    h.controller.subscribe(h.room, '$root', () => {});
    await flush();
    expect(h.sendToDevice).toHaveBeenCalledTimes(1);
    h.response(h.request());
    await flush();
    await vi.advanceTimersByTimeAsync(12000);
    expect(h.snapshot().eligible).toBe(true);
  });
  describe.each([
    { composer: 'existing thread', threadId: '$root' },
    { composer: 'new thread', threadId: undefined },
  ])('$composer device revalidation', ({ threadId }) => {
    const primary = { selection: { override: 'fast', inherited: [] } };
    const otherModels = [{ key: 'fern', display_name: 'Fern', provider: 'local', id: 'fern' }];
    const secondDevice = { senderCurve25519KeyBase64: 'curve2' };
    const discoverAndChoose = async () => {
      const h = setup();
      const capabilities = ['model_selection', 'thread_model_on_root'];
      h.devices.get(router)!.set('SECOND', h.device(router, 'SECOND', 'curve2'));
      h.controller.subscribe(h.room, threadId, () => {});
      await flush();
      const request = h.request();
      h.response(request, { ...primary, capabilities });
      h.response(request, { capabilities, models: otherModels }, secondDevice);
      await flush();
      const snapshot = () => h.controller.getSnapshot(h.room, threadId);
      expect(snapshot().runtimes).toHaveLength(2);
      const runtime = snapshot().runtimes.find((r) => r.deviceId === 'DEVICE')!;
      h.controller.chooseRuntime(h.room, threadId, runtime.id);
      const { models } = snapshot();
      expect(models).not.toHaveLength(0);
      expect(snapshot().canMutate).toBe(true);
      return { ...h, snapshot, capabilities, shown: { eligible: true, runtime, models } };
    };

    it('does not reopen with rows disproved by a sibling scan while away', async () => {
      const h = setup();
      const capabilities = ['model_selection', 'thread_model_on_root'];
      const snapshot = () => h.controller.getSnapshot(h.room, threadId);
      const close = h.controller.subscribe(h.room, threadId, () => {});
      await flush();
      h.response(h.request(), { capabilities });
      await flush();
      expect(snapshot().canMutate).toBe(true);
      const { models } = snapshot();
      expect(models).not.toHaveLength(0);
      close();

      await h.discover({ capabilities }, h.room, '$sibling');
      h.devices.delete(router);
      h.mx.emit(CryptoEvent.DevicesUpdated, [router], false);
      const readOnly = { eligible: true, models, canMutate: false };
      expect(snapshot()).toMatchObject(readOnly);
      await flush();
      expect(h.controller.getRoomModels(h.room.roomId)).toEqual([]);
      expect(h.snapshot('$sibling')).toMatchObject(readOnly);

      h.controller.subscribe(h.room, threadId, () => {});
      const hidden = { eligible: false, models: [], canMutate: false };
      expect(snapshot()).toMatchObject(hidden);
      await flush();
      expect(snapshot()).toMatchObject(hidden);
    });

    it('keeps the chosen catalog when a device is added, until its authenticated reply', async () => {
      const h = await discoverAndChoose();
      if (!threadId) h.controller.selectModel(h.room, undefined, 'fast');
      expect(h.snapshot().override).toBe('fast');

      h.devices.get(router)!.set('NEXT', h.device(router, 'NEXT', 'curve-next'));
      h.mx.emit(CryptoEvent.DevicesUpdated, [router], false);
      const kept = {
        ...h.shown,
        canMutate: false,
        override: threadId ? 'fast' : null,
      };
      expect(h.snapshot()).toMatchObject(kept);
      await flush();
      h.response(h.request(), { ...primary, capabilities: h.capabilities }, null);
      h.response(h.request(), { capabilities: h.capabilities, models: otherModels }, secondDevice);
      await flush();
      expect(h.snapshot()).toMatchObject(kept);
      h.controller.selectModel(h.room, threadId, 'reset');
      await flush();
      expect(h.controller.takeRootModelDraft(h.room)).toBeUndefined();
      expect(h.send).not.toHaveBeenCalled();

      h.response(h.request(), { ...primary, capabilities: h.capabilities });
      await vi.advanceTimersByTimeAsync(12000);
      expect(h.snapshot()).toMatchObject({
        ...h.shown,
        canMutate: true,
        override: threadId ? 'fast' : null,
        selectionUnknown: undefined,
      });
      h.controller.selectModel(h.room, threadId, 'reset');
      await flush();
      if (threadId) expect(h.send).toHaveBeenCalledOnce();
      else expect(h.controller.takeRootModelDraft(h.room)?.[THREAD_MODEL_KEY].model).toBe('reset');
    });

    it.each([1, 2])(
      'rebuilds unshown buttons from %i cached runtime(s) and clears ambiguous rows on return',
      async (count) => {
        const h = setup();
        const capabilities = ['model_selection', 'thread_model_on_root'];
        const addDevice = () =>
          h.devices.get(router)!.set('SECOND', h.device(router, 'SECOND', 'curve2'));
        if (count === 2) addDevice();
        const snapshot = () => h.controller.getSnapshot(h.room, threadId);
        const leave = h.controller.subscribe(h.room, threadId, () => {});
        await flush();
        const request = h.request();
        h.response(request, { capabilities });
        if (count === 2) h.response(request, { capabilities }, secondDevice);
        await flush();
        const { models } = snapshot();
        expect(models).toHaveLength(count === 1 ? 2 : 0);
        if (count === 2) h.controller.chooseRuntime(h.room, threadId, snapshot().runtimes[0]!.id);
        expect(snapshot().canMutate).toBe(true);
        leave();
        h.controller.getSnapshot(h.room, threadId ? undefined : '$root');
        if (count === 1) addDevice();

        h.mx.emit(CryptoEvent.DevicesUpdated, [router], false);
        await flush();
        for (const id of ['$root', '$unvisited', undefined]) {
          expect(h.controller.getSnapshot(h.room, id)).toMatchObject({
            eligible: true,
            runtime: undefined,
            models,
            canMutate: false,
            override: null,
          });
        }
        expect(h.sendToDevice).toHaveBeenCalledOnce();

        const closeSibling = h.controller.subscribe(h.room, '$sibling', () => {});
        await flush();
        const siblingRequest = h.request();
        h.response(siblingRequest, { capabilities, models: otherModels }, secondDevice);
        await flush();
        h.response(siblingRequest, { capabilities });
        await flush();
        expect(h.controller.getRoomModels(h.room.roomId)).toHaveLength(2);
        closeSibling();

        h.controller.subscribe(h.room, threadId, () => {});
        const ambiguous = { eligible: true, runtime: undefined, models: [], canMutate: false };
        expect(snapshot()).toMatchObject(ambiguous);
        h.controller.selectModel(h.room, threadId, 'fast');
        await flush();
        expect(snapshot()).toMatchObject(ambiguous);
        expect(h.send).not.toHaveBeenCalled();
        expect(h.controller.takeRootModelDraft(h.room)).toBeUndefined();
      }
    );
  });

  it.each(['skipped', 'failed'])(
    'keeps the catalog when the signed-device scan is %s',
    async (scan) => {
      const h = setup();
      await h.discover();
      const cached = h.controller.getRoomModels(h.room.roomId);
      const { runtime, models } = h.snapshot();
      if (scan === 'skipped') vi.mocked(h.mx.getCrypto).mockReturnValue(undefined);
      else h.crypto.getUserDeviceInfo.mockRejectedValue(new Error('Device scan unavailable'));

      h.mx.emit(CryptoEvent.DevicesUpdated, [router], false);
      await flush();
      expect(h.snapshot()).toMatchObject({ eligible: true, runtime, models, canMutate: false });
      expect(h.controller.getRoomModels(h.room.roomId)).toBe(cached);
      expect(h.sendToDevice).toHaveBeenCalledOnce();
    }
  );
  it('rediscovers for active subscribers after device invalidation', async () => {
    const h = setup();
    await h.discover();
    const oldCount = h.sent.length;
    h.mx.emit(CryptoEvent.DevicesUpdated, [router], false);
    // The button stays while it revalidates, but nothing can change the model meanwhile.
    expect(h.snapshot()).toMatchObject({ eligible: true, loading: true, canMutate: false });
    await flush();
    expect(h.sent.length).toBeGreaterThan(oldCount);
    h.response(h.request());
    await flush();
    await vi.advanceTimersByTimeAsync(12000);
    expect(h.snapshot()).toMatchObject({ eligible: true, loading: false, canMutate: true });
  });
  it('does not cancel a selection when a superseded room seed runtime changes devices', async () => {
    const h = setup();
    await h.discover();
    const other = '@mindroom_other:test';
    h.member(other);
    h.devices.set(other, new Map([['OTHER', h.device(other, 'OTHER', 'other-curve')]]));

    h.controller.subscribe(h.room, '$new', () => {});
    expect(h.snapshot('$new')).toMatchObject({ eligible: true, canMutate: true });
    await flush();
    h.response(h.request(), {}, { senderCurve25519KeyBase64: 'other-curve' }, other);
    await flush();
    expect(h.snapshot('$new')).toMatchObject({
      loading: true,
      runtime: { userId: other },
      canMutate: true,
    });

    h.controller.selectModel(h.room, '$new', 'fast');
    expect(h.crypto.getUserDeviceInfo).toHaveBeenLastCalledWith([other], true);
    expect(h.send).not.toHaveBeenCalled();
    h.mx.emit(CryptoEvent.DevicesUpdated, [router], false);
    await flush();
    expect(h.send).toHaveBeenCalledOnce();
    expect(h.fetchEvent).not.toHaveBeenCalled();
  });
  it('lets a watcher read a scope without asking for it', async () => {
    const h = setup();
    const heard = vi.fn();
    const unwatch = h.controller.watch(h.room, '$root', heard);
    await flush();
    await vi.advanceTimersByTimeAsync(120000);
    // Watching alone discovers nothing, now or on a retry, and wakes nothing up.
    h.mx.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Reconnecting);
    await flush();
    expect(h.sendToDevice).not.toHaveBeenCalled();
    expect(h.snapshot().models).toEqual([]);

    // A composer's discovery reaches the watcher too.
    const unsubscribe = await h.discover();
    expect(heard).toHaveBeenCalled();
    expect(h.snapshot().models.map((model) => model.display_name)).toEqual([
      'Quick',
      'Reset model',
    ]);
    const requests = h.sent.length;
    unsubscribe();
    heard.mockClear();
    // With only the watcher left, a change of the room asks for nothing again.
    h.mx.emit(CryptoEvent.DevicesUpdated, [router], false);
    await flush();
    await vi.advanceTimersByTimeAsync(120000);
    expect(h.sent.length).toBe(requests);
    expect(heard).toHaveBeenCalled();

    unwatch();
    heard.mockClear();
    await h.discover();
    expect(heard).not.toHaveBeenCalled();
  });
  it("gives a runtime's models only while its catalog is the one the scope shows", async () => {
    const h = setup();
    h.devices.get(router)!.set('SECOND', h.device(router, 'SECOND', 'curve2'));
    h.controller.subscribe(h.room, '$root', () => {});
    await flush();
    h.response(h.request());
    h.response(h.request(), {}, { senderCurve25519KeyBase64: 'curve2' });
    await flush();
    await vi.advanceTimersByTimeAsync(12000);
    const names = (deviceId: string, userId = router, threadId = '$root') =>
      h.controller
        .runtimeModels(h.room, threadId, userId, deviceId)
        .map((model) => model.display_name);
    // Two runtimes and no choice yet: the scope shows neither's catalog.
    expect([names('DEVICE'), names('SECOND')]).toEqual([[], []]);
    h.controller.chooseRuntime(h.room, '$root', h.snapshot().runtimes[1]!.id);
    // Both list `fast`, perhaps under other names: only the shown runtime's answer names its own.
    expect(names('SECOND')).toEqual(['Quick', 'Reset model']);
    expect([names('DEVICE'), names('GONE'), names('SECOND', helper)]).toEqual([[], [], []]);
    // The same list while nothing changes, as a store's snapshot must be.
    expect(h.controller.runtimeModels(h.room, '$root', router, 'DEVICE')).toBe(
      h.controller.runtimeModels(h.room, '$root', router, 'GONE')
    );
  });
  it("gives the one cached runtime's models to a thread not discovered yet", async () => {
    const h = setup();
    await h.discover();
    const names = (deviceId: string) =>
      h.controller
        .runtimeModels(h.room, '$second', router, deviceId)
        .map((model) => model.display_name);
    expect(h.snapshot('$second')).toMatchObject({ selectionUnknown: true, canMutate: true });
    expect(names('DEVICE')).toEqual(['Quick', 'Reset model']);
    expect(names('SECOND')).toEqual([]);
  });
  it('coalesces subscribers and authenticates actual curve key before exposing capability', async () => {
    const h = setup();
    const a = h.controller.subscribe(h.room, '$root', () => {});
    const b = h.controller.subscribe(h.room, '$root', () => {});
    await flush();
    expect(h.sendToDevice).toHaveBeenCalledTimes(1);
    expect(h.snapshot().eligible).toBe(false);
    h.response(h.request());
    await flush();
    await vi.advanceTimersByTimeAsync(12000);
    expect(h.snapshot().eligible).toBe(true);
    expect(h.snapshot().runtime).toMatchObject({
      userId: router,
      deviceId: 'DEVICE',
      curveKey: 'curve',
    });
    expect(h.crypto.getUserDeviceInfo).toHaveBeenCalledWith(expect.arrayContaining([router]), true);
    a();
    b();
  });
  it('reuses room capability across threads without copying another thread selection', async () => {
    const h = setup();
    await h.discover();
    h.controller.selectModel(h.room, '$root', 'fast');
    await flush();
    h.ack();
    await flush();
    h.room.addKnownEvent(threadMessage(h.room, '$second'));
    h.controller.subscribe(h.room, '$second', () => {});
    await flush();
    expect(h.snapshot('$second').eligible).toBe(true);
    expect(h.snapshot('$second').override).toBeNull();
    expect(h.snapshot('$second').inherited).toEqual([]);
    expect(h.snapshot('$second').selectionUnknown).toBe(true);
    expect(h.controller.getThreadModelOverrides(h.room.roomId, '$second')).toEqual([]);
    expect(h.snapshot('$second').loading).toBe(true);
    h.controller.selectModel(h.room, '$second', 'fast');
    await flush();
    expect(h.send).toHaveBeenCalledTimes(2);
    expect(h.send.mock.calls[1]?.[1]).toBe('$second');
  });
  it('registers listener before a synchronous transport response', async () => {
    const h = setup();
    h.sendToDevice.mockImplementation(async (_type, messages) => {
      h.response(modelRequestOf(messages));
      return {};
    });
    h.controller.subscribe(h.room, '$root', () => {});
    await flush();
    await vi.advanceTimersByTimeAsync(12000);
    expect(h.snapshot().eligible).toBe(true);
  });
  it.each(['invite', 'leave', 'foreign', 'self-left'])(
    'does not probe ineligible candidate rooms: %s',
    async (kind) => {
      const h = setup();
      h.member(router, 'leave');
      h.member(helper, 'leave');
      if (kind === 'foreign') h.member('@mindroom_router:elsewhere');
      else if (kind === 'self-left') {
        h.member(router);
        h.member(viewer, 'leave');
      } else h.member(router, kind);
      h.controller.subscribe(h.room, '$root', () => {});
      await flush();
      expect(h.sendToDevice).not.toHaveBeenCalled();
      expect(h.snapshot().eligible).toBe(false);
    }
  );
  it.each([
    'plaintext',
    'curve',
    'sender',
    'unsigned',
    'rotated',
    'room',
    'thread',
    'request',
    'no-eligible-agent',
    'left-agent',
    'invited-agent',
    'foreign-agent',
  ])('rejects untrusted or mismatched reply: %s', async (kind) => {
    const h = setup();
    h.controller.subscribe(h.room, '$root', () => {});
    await flush();
    const changes: any = {};
    const identity: any = {};
    if (kind === 'curve') identity.senderCurve25519KeyBase64 = 'unknown';
    if (kind === 'sender') identity.sender = '@stranger:test';
    if (kind === 'unsigned')
      h.crypto.getDeviceVerificationStatus.mockResolvedValue({ signedByOwner: false });
    if (kind === 'rotated')
      h.devices.get(router)!.set('DEVICE', h.device(router, 'DEVICE', 'new-key'));
    if (kind === 'room') changes.room_id = '!elsewhere:test';
    if (kind === 'thread') changes.thread_id = '$other';
    if (kind === 'request') changes.request_id = 'old';
    if (kind === 'no-eligible-agent') changes.agent_user_ids = [];
    if (kind === 'left-agent') h.member(helper, 'leave');
    if (kind === 'invited-agent') h.member(helper, 'invite');
    if (kind === 'foreign-agent') {
      h.member('@mindroom_helper:elsewhere');
      changes.agent_user_ids = ['@mindroom_helper:elsewhere'];
    }
    h.response(h.request(), changes, kind === 'plaintext' ? null : identity);
    await flush();
    await vi.advanceTimersByTimeAsync(12000);
    expect(h.snapshot().eligible).toBe(false);
  });
  it('discovers a signed runtime that is the only agent in the room', async () => {
    const h = setup();
    h.member(router, 'leave');
    h.devices.set(helper, new Map([['DEVICE', h.device(helper)]]));
    h.controller.subscribe(h.room, '$root', () => {});
    await flush();
    h.response(h.request(), { agent_user_ids: [helper] }, undefined, helper);
    await flush();
    await vi.advanceTimersByTimeAsync(12000);
    expect(h.snapshot()).toMatchObject({
      eligible: true,
      canMutate: true,
      runtime: { userId: helper, deviceId: 'DEVICE' },
    });
  });
  it('requires explicit choice between authenticated runtime devices', async () => {
    const h = setup();
    h.devices.get(router)!.set('SECOND', h.device(router, 'SECOND', 'curve2'));
    h.controller.subscribe(h.room, '$root', () => {});
    await flush();
    h.response(h.request());
    h.response(h.request(), {}, { senderCurve25519KeyBase64: 'curve2' });
    await flush();
    await vi.advanceTimersByTimeAsync(12000);
    expect(h.snapshot().runtimes).toHaveLength(2);
    expect(h.snapshot().runtime).toBeUndefined();
    h.controller.chooseRuntime(h.room, '$root', h.snapshot().runtimes[1]!.id);
    expect(h.snapshot().runtime?.deviceId).toBe('SECOND');
  });
  it('does not silently retain an automatic choice when a second runtime appears', async () => {
    const h = setup();
    await h.discover();
    h.devices.get(router)!.set('SECOND', h.device(router, 'SECOND', 'curve2'));
    h.controller.refresh(h.room, '$root');
    await flush();
    h.response(h.request());
    h.response(h.request(), {}, { senderCurve25519KeyBase64: 'curve2' });
    await flush();
    await vi.advanceTimersByTimeAsync(12000);
    expect(h.snapshot().runtime).toBeUndefined();
  });
  it('keeps controllers isolated per client and removes listeners on logout', async () => {
    const h = setup();
    await h.discover();
    const other = setup();
    expect(other.snapshot().eligible).toBe(false);
    expect(getModelController(h.mx)).toBe(h.controller);
    h.mx.emit(ClientEvent.Sync, SyncState.Stopped, SyncState.Syncing);
    expect(h.snapshot().eligible).toBe(false);
    expect(h.mx.listenerCount(ClientEvent.ReceivedToDeviceMessage)).toBe(0);
  });
  it.each(['logout', 'device change'])(
    'does not restore live trust for evicted thread catalogs after %s',
    async (cause) => {
      const h = setup();
      const leave = await h.discover();
      leave();
      for (let index = 0; index < 65; index += 1) {
        h.controller.getSnapshot(new Room('!cache' + index + ':test', h.mx, viewer), '$root');
      }
      if (cause === 'logout') disposeModelController(h.mx);
      else h.mx.emit(CryptoEvent.DevicesUpdated, [router], false);
      expect(h.snapshot()).toMatchObject({ eligible: cause !== 'logout', canMutate: false });
    }
  );
  it('expires in 12 seconds and ignores late navigation and disposal replies', async () => {
    const h = setup();
    const leave = h.controller.subscribe(h.room, '$root', () => {});
    await flush();
    const request = h.request();
    await vi.advanceTimersByTimeAsync(12000);
    expect(h.snapshot().loading).toBe(false);
    h.response(request);
    await flush();
    expect(h.snapshot().eligible).toBe(false);
    // The retry asks again under a new ID; the expired request's answer still counts for nothing.
    await vi.advanceTimersByTimeAsync(3000);
    const next = h.request();
    expect(next.request_id).not.toBe(request.request_id);
    leave();
    h.response(next);
    await flush();
    expect(h.snapshot().eligible).toBe(false);
    h.controller.subscribe(h.room, '$root', () => {});
    await flush();
    const last = h.request();
    h.response(request);
    h.response(next);
    await flush();
    expect(h.snapshot().eligible).toBe(false);
    disposeModelController(h.mx);
    h.response(last);
    await flush();
    expect(h.snapshot().eligible).toBe(false);
  });
  it('asks again after an unanswered window and shows the answer to the retry', async () => {
    const h = setup();
    h.controller.subscribe(h.room, '$root', () => {});
    await flush();
    const first = h.request();
    await vi.advanceTimersByTimeAsync(12000);
    expect(h.snapshot()).toMatchObject({ eligible: false, loading: false });
    await vi.advanceTimersByTimeAsync(3000);
    expect(h.snapshot().loading).toBe(true);
    expect(h.request().request_id).not.toBe(first.request_id);
    h.response(h.request());
    await flush();
    expect(h.snapshot()).toMatchObject({ eligible: true, canMutate: true });
  });
  it.each(['unsubscribe', 'dispose'])(
    'backs off 3, 10, 30 then 60 seconds between attempts and stops on %s',
    async (stop) => {
      const h = setup();
      const leave = h.controller.subscribe(h.room, '$root', () => {});
      await flush();
      const asked = () =>
        new Set(h.sent.map((messages) => modelRequestOf(messages).request_id)).size;
      expect(asked()).toBe(1);
      for (const [index, delay] of [3000, 10000, 30000, 60000, 60000].entries()) {
        await vi.advanceTimersByTimeAsync(12000 + delay - 1);
        expect(asked()).toBe(index + 1);
        await vi.advanceTimersByTimeAsync(1);
        expect(asked()).toBe(index + 2);
      }
      if (stop === 'unsubscribe') leave();
      else disposeModelController(h.mx);
      const sent = h.sent.length;
      await vi.advanceTimersByTimeAsync(10 * 60000);
      expect(h.sent.length).toBe(sent);
    }
  );
  it('probes again when the keys of a room candidate arrive after a probe found no signed device', async () => {
    const h = setup();
    const known = h.devices.get(router)!;
    h.devices.delete(router);
    h.controller.subscribe(h.room, '$root', () => {});
    await flush();
    expect(h.sendToDevice).not.toHaveBeenCalled();
    expect(h.snapshot().loading).toBe(false);
    h.devices.set(router, known);
    h.mx.emit(CryptoEvent.DevicesUpdated, [router], false);
    await flush();
    expect(h.sendToDevice).toHaveBeenCalledTimes(1);
    h.response(h.request());
    await flush();
    expect(h.snapshot().eligible).toBe(true);
  });
  it('probes a shown scope without a button again when sync comes back', async () => {
    const h = setup();
    h.controller.subscribe(h.room, '$root', () => {});
    await flush();
    await vi.advanceTimersByTimeAsync(12000);
    const asked = h.sent.length;
    h.mx.emit(ClientEvent.Sync, SyncState.Reconnecting, SyncState.Syncing);
    await flush();
    expect(h.sent.length).toBe(asked);
    h.mx.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Reconnecting);
    await flush();
    expect(h.sent.length).toBe(asked + 1);
    h.response(h.request());
    await flush();
    expect(h.snapshot().eligible).toBe(true);
  });
  it('probes a shown scope without a button again when the page becomes visible', async () => {
    const page = Object.assign(new EventTarget(), { visibilityState: 'hidden' });
    vi.stubGlobal('document', page);
    try {
      const h = setup();
      h.controller.subscribe(h.room, '$root', () => {});
      await flush();
      await vi.advanceTimersByTimeAsync(12000);
      const asked = h.sent.length;
      page.dispatchEvent(new Event('visibilitychange'));
      await flush();
      expect(h.sent.length).toBe(asked);
      page.visibilityState = 'visible';
      page.dispatchEvent(new Event('visibilitychange'));
      await flush();
      expect(h.sent.length).toBe(asked + 1);
      disposeModelController(h.mx);
      page.dispatchEvent(new Event('visibilitychange'));
      await flush();
      expect(h.sent.length).toBe(asked + 1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('keeps the button through an unrelated membership change without letting it send', async () => {
    const h = setup();
    await h.discover();
    const asked = h.sent.length;
    h.member('@someone:test');
    h.mx.emit(RoomMemberEvent.Membership, new MatrixEvent({}), h.room.getMember('@someone:test')!);
    expect(h.snapshot()).toMatchObject({
      eligible: true,
      loading: true,
      canMutate: false,
      override: null,
    });
    expect(h.snapshot().models).toHaveLength(2);
    h.controller.selectModel(h.room, '$root', 'fast');
    await flush();
    expect(h.send).not.toHaveBeenCalled();
    expect(h.sent.length).toBeGreaterThan(asked);
    h.response(h.request());
    await flush();
    expect(h.snapshot().canMutate).toBe(true);
    h.controller.selectModel(h.room, '$root', 'fast');
    await flush();
    expect(h.send).toHaveBeenCalledTimes(1);
  });
  it('keeps a cached button and its room cache while local capacity refuses its probe', async () => {
    const h = setup();
    (await h.discover())();
    const busy = Array.from({ length: 8 }, (_, index) =>
      h.controller.subscribe(h.room, '$busy' + index, () => {})
    );
    await flush();
    h.controller.subscribe(h.room, '$ninth', () => {});
    await flush();
    expect(h.snapshot('$ninth')).toMatchObject({ eligible: true, canMutate: true });
    expect(h.snapshot('$ninth').error).toBeUndefined();
    const asked = h.sent.length;
    for (let wake = 0; wake < 6; wake += 1) {
      h.mx.emit(ClientEvent.Sync, SyncState.Reconnecting, SyncState.Syncing);
      h.mx.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Reconnecting);
      await flush();
    }
    expect(h.sent.length).toBe(asked);
    expect(h.snapshot('$ninth').eligible).toBe(true);
    expect(h.snapshot('$fresh').eligible).toBe(true);
    busy.forEach((leave) => leave());
    await vi.advanceTimersByTimeAsync(3000);
    expect(h.request().thread_id).toBe('$ninth');
    h.response(h.request());
    await flush();
    expect(h.snapshot('$ninth')).toMatchObject({ eligible: true, canMutate: true });
  });
  it('backs off and hides a button whose runtime lost its signed devices', async () => {
    const h = setup();
    await h.discover();
    const known = h.devices.get(router)!;
    h.devices.delete(router);
    const probes = h.crypto.getUserDeviceInfo.mock.calls.length;
    h.mx.emit(CryptoEvent.DevicesUpdated, [router], false);
    await flush();
    expect(h.snapshot()).toMatchObject({ eligible: true, canMutate: false });
    // Probes at 0, 3, 13 and 43 s, then every 60 s: the fifth, at 103 s, hides the button.
    await vi.advanceTimersByTimeAsync(102000);
    expect(h.crypto.getUserDeviceInfo.mock.calls.length - probes).toBe(4);
    expect(h.snapshot().eligible).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.snapshot().eligible).toBe(false);
    await vi.advanceTimersByTimeAsync(10 * 60000 - 103000);
    expect(h.crypto.getUserDeviceInfo.mock.calls.length - probes).toBe(13);
    h.devices.set(router, known);
    h.mx.emit(CryptoEvent.DevicesUpdated, [router], false);
    await flush();
    h.response(h.request());
    await flush();
    expect(h.snapshot()).toMatchObject({ eligible: true, canMutate: true });
  });
  it('keeps verified choices usable when an unvisited thread never answers', async () => {
    const h = setup();
    await h.discover();
    h.room.addKnownEvent(threadMessage(h.room, '$a'));
    h.controller.subscribe(h.room, '$a', () => {});
    await flush();
    expect(h.snapshot('$a')).toMatchObject({ eligible: true, loading: true, canMutate: true });
    // Four unanswered attempts: 12 s, then retries after 3, 10 and 30 s.
    for (const delay of [0, 3000, 10000, 30000]) await vi.advanceTimersByTimeAsync(delay + 12000);
    expect(h.snapshot('$a')).toMatchObject({ eligible: true, loading: false, canMutate: true });
    expect(h.snapshot('$a').error).toBeUndefined();
    // The fifth attempt, 60 s later, also goes unanswered.
    await vi.advanceTimersByTimeAsync(60000 + 12000);
    expect(h.snapshot('$a')).toMatchObject({ eligible: true, canMutate: true });
    h.controller.selectModel(h.room, '$a', 'fast');
    await flush();
    expect(h.send).toHaveBeenCalledWith(
      h.room.roomId,
      '$a',
      expect.objectContaining({ body: '!model fast' })
    );
    expect(h.fetchEvent).not.toHaveBeenCalled();
  });
  it('keeps room offers ambiguous when a sibling discovery hears only one runtime', async () => {
    const h = setup();
    h.devices.get(router)!.set('SECOND', h.device(router, 'SECOND', 'curve2'));
    const close = h.controller.subscribe(h.room, '$earlier', () => {});
    await flush();
    h.response(h.request());
    h.response(h.request(), {}, { senderCurve25519KeyBase64: 'curve2' });
    await flush();
    close();

    h.controller.subscribe(h.room, '$partial', () => {});
    await flush();
    h.response(h.request(), {}, { senderCurve25519KeyBase64: 'curve2' });
    h.controller.subscribe(h.room, '$unanswered', () => {});
    await vi.advanceTimersByTimeAsync(12000);

    expect(h.snapshot('$partial')).toMatchObject({
      runtime: { deviceId: 'SECOND' },
      canMutate: true,
    });
    for (const thread of ['$unanswered', '$unvisited']) {
      expect(h.snapshot(thread).canMutate).toBe(false);
      h.controller.selectModel(h.room, thread, 'fast');
    }
    await flush();
    expect(h.send).not.toHaveBeenCalled();
  });
  it.each([
    ['select', { rel_type: 'm.thread', event_id: '$root' }],
    ['reset', { rel_type: 'm.replace', event_id: '$root' }],
    ['reset', { 'm.in_reply_to': { event_id: '$root' } }],
  ] as const)(
    'refuses a room-offer %s targeting a known child (%j)',
    async (operation, relation) => {
      const h = setup();
      await h.discover();
      h.room.addKnownEvent(threadMessage(h.room, '$child', relation));
      if (operation === 'select') h.controller.selectModel(h.room, '$child', 'fast');
      else h.controller.resetToRoomDefault(h.room, '$child');
      await flush();
      expect(h.send).not.toHaveBeenCalled();
      expect(h.fetchEvent).not.toHaveBeenCalled();
      expect(h.snapshot('$child')).toMatchObject({ pending: false });
    }
  );
  it('does not send a room-offer pick to an encrypted event missing its key', async () => {
    const h = setup();
    await h.discover();
    const target = '$encrypted';
    const event = new MatrixEvent({
      event_id: target,
      room_id: h.room.roomId,
      sender: viewer,
      type: 'm.room.encrypted',
      content: { algorithm: 'm.megolm.v1.aes-sha2', ciphertext: 'opaque' },
    });
    await event.attemptDecryption({
      decryptEvent: vi
        .fn()
        .mockRejectedValue(
          new DecryptionError(DecryptionFailureCode.MEGOLM_UNKNOWN_INBOUND_SESSION_ID, 'no key')
        ),
    } as unknown as CryptoBackend);
    expect(event.getType()).toBe('m.room.message');
    expect(event.getContent()).toMatchObject({ msgtype: 'm.bad.encrypted' });
    h.room.addKnownEvent(event);

    h.controller.selectModel(h.room, target, 'fast');
    await flush();
    expect(h.send).not.toHaveBeenCalled();
    expect(h.fetchEvent).not.toHaveBeenCalled();
  });
  it.each(['root', 'reply', 'wrong room', 'wrong event', 'unavailable'])(
    'checks one unknown room-offer target on activation: %s',
    async (result) => {
      const h = setup();
      await h.discover();
      const target = '$unindexed';
      const relation = result === 'reply' ? { rel_type: 'm.thread', event_id: '$root' } : undefined;
      const event = threadMessage(h.room, result === 'wrong event' ? '$other' : target, relation);
      if (result !== 'unavailable')
        h.fetchEvent.mockResolvedValue({
          ...event.event,
          ...(result === 'wrong room' && { room_id: '!other:test' }),
        });
      h.controller.subscribe(h.room, target, () => {});
      await flush();
      expect(h.fetchEvent).not.toHaveBeenCalled();
      h.controller.resetToRoomDefault(h.room, target);
      await flush();
      expect(h.fetchEvent).toHaveBeenCalledExactlyOnceWith(h.room.roomId, target);
      if (result === 'root') {
        expect(h.send).toHaveBeenCalledExactlyOnceWith(
          h.room.roomId,
          target,
          expect.objectContaining({ body: '!model reset' })
        );
      } else expect(h.send).not.toHaveBeenCalled();
    }
  );
  it.each(['child learned', 'device replaced', 'generation changed'])(
    'rechecks a room-offer command after looking up its root: %s',
    async (change) => {
      const h = setup();
      await h.discover();
      const root = threadMessage(h.room, '$unindexed');
      let resolve!: (value: typeof root.event) => void;
      const result = new Promise<typeof root.event>((done) => {
        resolve = done;
      });
      h.fetchEvent.mockReturnValue(result);
      h.controller.selectModel(h.room, '$unindexed', 'fast');
      await flush();
      expect(h.send).not.toHaveBeenCalled();
      if (change === 'child learned')
        h.room.addKnownEvent(
          threadMessage(h.room, '$unindexed', { 'm.in_reply_to': { event_id: '$root' } })
        );
      else if (change === 'device replaced') h.devices.get(router)!.delete('DEVICE');
      else h.mx.emit(CryptoEvent.DevicesUpdated, [router], false);
      resolve(root.event);
      await flush();
      expect(h.send).not.toHaveBeenCalled();
      expect(h.snapshot('$unindexed').pending).toBe(false);
    }
  );
  it('cannot target a pending root, but can pick a model after the root is confirmed', async () => {
    const h = setup();
    (await h.discover(undefined, h.room, '$earlier'))();
    h.room.forgetKnownEvent('$root');
    const localId = '~pending';
    const root = new MatrixEvent({
      type: 'm.room.message',
      event_id: localId,
      room_id: h.room.roomId,
      sender: viewer,
      content: { msgtype: 'm.text', body: 'A new thread' },
    });
    root.setStatus(EventStatus.SENDING);
    h.room.addPendingEvent(root, 'pending');
    const close = h.controller.subscribe(h.room, localId, () => {});
    const requests = h.sent.length;
    expect(h.snapshot(localId)).toMatchObject({ eligible: false, canMutate: false });
    h.controller.selectModel(h.room, localId, 'fast');
    h.controller.resetToRoomDefault(h.room, localId);
    await flush();
    expect(h.send).not.toHaveBeenCalled();
    expect(h.sent).toHaveLength(requests);
    close();

    h.room.updatePendingEvent(root, EventStatus.SENT, '$root');
    const confirmedId = root.getId()!;
    h.controller.subscribe(h.room, confirmedId, () => {});
    expect(h.snapshot(confirmedId)).toMatchObject({ canMutate: true, selectionUnknown: true });
    h.controller.selectModel(h.room, confirmedId, 'fast');
    await flush();
    expect(h.send).toHaveBeenCalledExactlyOnceWith(
      h.room.roomId,
      '$root',
      expect.objectContaining({ body: '!model fast' })
    );
    h.ack();
    await flush();
    expect(h.snapshot(confirmedId)).toMatchObject({ override: 'fast', pending: false });
  });
  it('updates an already-open thread as composer offers are learned, become ambiguous, and are withdrawn', async () => {
    const h = setup();
    h.devices.set(helper, new Map([['SECOND', h.device(helper, 'SECOND', 'curve2')]]));
    const heard = vi.fn(() => h.snapshot());
    h.controller.subscribe(h.room, '$root', heard);
    await flush();
    expect(h.snapshot().eligible).toBe(false);

    const leave = h.controller.subscribe(h.room, '$earlier', () => {});
    await flush();
    h.response(h.request());
    await flush();
    expect(heard).toHaveLastReturnedWith(expect.objectContaining({ canMutate: true }));
    h.response(h.request(), {}, { senderCurve25519KeyBase64: 'curve2' }, helper);
    await flush();
    expect(h.snapshot()).toMatchObject({ models: [], canMutate: false });
    h.controller.selectModel(h.room, '$root', 'fast');
    await flush();
    expect(h.send).not.toHaveBeenCalled();
    leave();

    h.devices.delete(router);
    h.mx.emit(CryptoEvent.DevicesUpdated, [router], false);
    expect(h.snapshot().canMutate).toBe(false);
    await flush();
    expect(h.snapshot()).toMatchObject({ runtime: { deviceId: 'SECOND' }, canMutate: true });

    h.controller.subscribe(h.room, undefined, () => {});
    await flush();
    const roomQuery = h.sent.map(modelRequestOf).findLast((request) => !request?.thread_id);
    h.response(
      roomQuery,
      { capabilities: ['thread_model_on_root'] },
      { senderCurve25519KeyBase64: 'curve2' },
      helper
    );
    await flush();
    expect(h.snapshot()).toMatchObject({ eligible: false, canMutate: false });
  });
  it('hides a revalidating button after 5 failed attempts and shows it on a later answer', async () => {
    const h = setup();
    await h.discover();
    h.member('@someone:test');
    h.mx.emit(RoomMemberEvent.Membership, new MatrixEvent({}), h.room.getMember('@someone:test')!);
    await flush();
    // Attempts 1 to 4 end unanswered: the button stays, with the error and its Retry.
    for (const delay of [3000, 10000, 30000]) {
      await vi.advanceTimersByTimeAsync(12000 + delay);
      expect(h.snapshot().eligible).toBe(true);
    }
    await vi.advanceTimersByTimeAsync(12000);
    expect(h.snapshot()).toMatchObject({ eligible: true, loading: false, canMutate: false });
    expect(h.snapshot().error).toBeDefined();
    await vi.advanceTimersByTimeAsync(60000 + 12000);
    expect(h.snapshot().eligible).toBe(false);
    // The join kept the runtime and its agent, so the room cache stays for another thread.
    expect(h.snapshot('$second').eligible).toBe(true);
    await vi.advanceTimersByTimeAsync(60000);
    expect(h.snapshot().loading).toBe(true);
    h.response(h.request());
    await flush();
    expect(h.snapshot()).toMatchObject({ eligible: true, canMutate: true });
  });
  it('keeps the button through a burst of membership changes', async () => {
    const h = setup();
    await h.discover();
    const join = (userId: string) => {
      h.member(userId);
      h.mx.emit(RoomMemberEvent.Membership, new MatrixEvent({}), h.room.getMember(userId)!);
    };
    join('@one:test');
    join('@two:test');
    join('@three:test');
    expect(h.snapshot()).toMatchObject({ eligible: true, canMutate: false });
    await flush();
    join('@four:test');
    expect(h.snapshot()).toMatchObject({ eligible: true, canMutate: false });
    await flush();
    h.response(h.request());
    await flush();
    expect(h.snapshot()).toMatchObject({ eligible: true, canMutate: true });
  });
  it('rediscovers selection after a join while the room offer still has the same agents', async () => {
    const h = setup();
    (await h.discover())();
    h.controller.subscribe(h.room, '$b', () => {});
    await flush();
    expect(h.snapshot('$b')).toMatchObject({ eligible: true, canMutate: true });
    const asked = h.request().request_id;
    h.member('@someone:test');
    h.mx.emit(RoomMemberEvent.Membership, new MatrixEvent({}), h.room.getMember('@someone:test')!);
    await flush();
    expect(h.request().request_id).not.toBe(asked);
    expect(h.snapshot('$b')).toMatchObject({ eligible: true, loading: true, canMutate: true });
  });
  it('shows a revisited thread its last selection at once after a membership change while away', async () => {
    const h = setup();
    const inherited = [{ entity: 'helper', model: 'fast' }];
    const leave = h.controller.subscribe(h.room, '$root', () => {});
    await flush();
    h.response(h.request(), { selection: { override: 'reset', inherited } });
    await flush();
    await vi.advanceTimersByTimeAsync(12000);
    leave();
    h.member('@someone:test');
    h.mx.emit(RoomMemberEvent.Membership, new MatrixEvent({}), h.room.getMember('@someone:test')!);
    h.controller.subscribe(h.room, '$root', () => {});
    await flush();
    expect(h.snapshot()).toMatchObject({
      eligible: true,
      override: 'reset',
      inherited,
      loading: true,
      canMutate: false,
    });
    expect(h.snapshot().models).toHaveLength(2);
    h.controller.selectModel(h.room, '$root', 'fast');
    await flush();
    expect(h.send).not.toHaveBeenCalled();
    h.response(h.request(), { selection: { override: 'fast', inherited } });
    await flush();
    expect(h.snapshot()).toMatchObject({ override: 'fast', canMutate: true });
  });
  it.each(['signed-device scan', 'capability withdrawal'])(
    'keeps an unshown thread selection when a sibling prunes another runtime by %s',
    async (cause) => {
      const h = setup();
      const second = { senderCurve25519KeyBase64: 'curve2' };
      h.devices.get(router)!.set('SECOND', h.device(router, 'SECOND', 'curve2'));
      const close = h.controller.subscribe(h.room, '$root', () => {});
      await flush();
      const request = h.request();
      const inherited = [{ entity: 'helper', model: 'fast' }];
      h.response(request, { selection: { override: 'reset', inherited } });
      h.response(request, {}, second);
      await flush();
      expect(h.snapshot().runtimes).toHaveLength(2);
      const runtime = h.snapshot().runtimes.find(({ deviceId }) => deviceId === 'DEVICE')!;
      h.controller.chooseRuntime(h.room, '$root', runtime.id);
      const { models } = h.snapshot();
      const selection = { eligible: true, runtime, models, override: 'reset', inherited };
      expect(h.snapshot()).toMatchObject({ ...selection, canMutate: true });
      close();

      const bystander = '@bystander:test';
      h.member(bystander);
      h.mx.emit(RoomMemberEvent.Membership, new MatrixEvent({}), h.room.getMember(bystander)!);
      expect(h.snapshot()).toMatchObject({ ...selection, canMutate: false });

      if (cause === 'signed-device scan') h.devices.get(router)!.delete('SECOND');
      h.controller.subscribe(h.room, '$sibling', () => {});
      await flush();
      if (cause === 'capability withdrawal') {
        h.response(h.request(), { capabilities: [] }, second);
        await flush();
      }
      expect(h.controller.getRoomModels(h.room.roomId).map(({ runtime }) => runtime.id)).toEqual([
        runtime.id,
      ]);

      h.controller.subscribe(h.room, '$root', () => {});
      await flush();
      expect(h.snapshot()).toMatchObject({ ...selection, canMutate: false });
      h.response(h.request(), { selection: { override: 'fast', inherited } });
      await flush();
      expect(h.snapshot()).toMatchObject({ override: 'fast', canMutate: true });
    }
  );
  it('shows choices from the live room catalog before learning this thread’s selection', async () => {
    const h = setup();
    (await h.discover())();
    h.controller.subscribe(h.room, '$second', () => {});
    await flush();
    expect(h.snapshot('$second')).toMatchObject({
      eligible: true,
      override: null,
      inherited: [],
      selectionUnknown: true,
      loading: true,
      canMutate: true,
    });
    expect(h.snapshot('$second').models).toHaveLength(2);
    h.response(h.request(), {
      selection: { override: 'reset', inherited: [{ entity: 'helper', model: 'fast' }] },
    });
    await flush();
    expect(h.snapshot('$second')).toMatchObject({ override: 'reset', canMutate: true });
    expect(h.snapshot('$second').selectionUnknown).toBeUndefined();
  });
  it('keeps the room cache through a membership change that keeps its agents, not a departure', async () => {
    const h = setup();
    (await h.discover())();
    h.member('@someone:test');
    h.mx.emit(RoomMemberEvent.Membership, new MatrixEvent({}), h.room.getMember('@someone:test')!);
    h.controller.subscribe(h.room, '$second', () => {});
    await flush();
    expect(h.snapshot('$second')).toMatchObject({
      eligible: true,
      inherited: [],
      canMutate: true,
    });
    h.member(helper, 'leave');
    h.mx.emit(RoomMemberEvent.Membership, new MatrixEvent({}), h.room.getMember(helper)!);
    expect(h.snapshot()).toMatchObject({ eligible: false, inherited: [] });
    expect(h.snapshot('$second')).toMatchObject({ eligible: false, inherited: [] });
    h.member(helper);
    expect(h.snapshot('$third')).toMatchObject({ eligible: false, inherited: [] });
  });
  it('shows only the catalog when revisiting after a runtime device update', async () => {
    const h = setup();
    const inherited = [{ entity: 'helper', model: 'fast' }];
    const leave = h.controller.subscribe(h.room, '$root', () => {});
    await flush();
    h.response(h.request(), { selection: { override: 'reset', inherited } });
    await flush();
    await vi.advanceTimersByTimeAsync(12000);
    leave();
    h.mx.emit(CryptoEvent.DevicesUpdated, [router], false);
    h.controller.subscribe(h.room, '$root', () => {});
    await flush();
    expect(h.snapshot()).toMatchObject({
      eligible: true,
      override: null,
      runtime: undefined,
      canMutate: false,
    });
    h.response(h.request(), { selection: { override: 'reset', inherited } });
    await flush();
    expect(h.snapshot()).toMatchObject({ eligible: true, override: 'reset', canMutate: true });
  });
  it('drops what no composer shows once one of its agents leaves, not a shown button', async () => {
    const h = setup();
    const other = '@mindroom_other:test';
    h.member(other);
    const answer = {
      agent_user_ids: [helper, other],
      selection: {
        override: null,
        inherited: [
          { entity: 'helper', model: 'fast' },
          { entity: 'other', model: 'reset' },
        ],
      },
    };
    const leave = h.controller.subscribe(h.room, '$root', () => {});
    await flush();
    h.response(h.request(), answer);
    await flush();
    await vi.advanceTimersByTimeAsync(12000);
    leave();
    h.controller.subscribe(h.room, '$shown', () => {});
    await flush();
    h.member(other, 'leave');
    h.mx.emit(RoomMemberEvent.Membership, new MatrixEvent({}), h.room.getMember(other)!);
    expect(h.snapshot('$new')).toMatchObject({ eligible: false, inherited: [] });
    h.controller.subscribe(h.room, '$root', () => {});
    expect(h.snapshot()).toMatchObject({ eligible: false, inherited: [] });
    expect(h.snapshot('$shown')).toMatchObject({ eligible: true, canMutate: false });
  });
  it('keeps a shown button through an agent leaving without naming that agent', async () => {
    const h = setup();
    const other = '@mindroom_other:test';
    h.member(other);
    const leave = h.controller.subscribe(h.room, '$root', () => {});
    await flush();
    h.response(h.request(), {
      agent_user_ids: [helper, other],
      selection: {
        override: null,
        inherited: [
          { entity: 'helper', model: 'fast' },
          { entity: 'other', model: 'reset' },
        ],
      },
    });
    await flush();
    await vi.advanceTimersByTimeAsync(12000);
    h.member(other, 'leave');
    h.mx.emit(RoomMemberEvent.Membership, new MatrixEvent({}), h.room.getMember(other)!);
    const gone = { eligible: true, override: null, inherited: [], canMutate: false };
    expect(h.snapshot()).toMatchObject(gone);
    expect(h.snapshot().models).toHaveLength(2);
    // Closed and opened again before discovery answers, it still names no one who left.
    leave();
    h.controller.subscribe(h.room, '$root', () => {});
    await flush();
    expect(h.snapshot()).toMatchObject(gone);
    h.response(h.request());
    await flush();
    expect(h.snapshot()).toMatchObject({ inherited: [{ entity: 'helper', model: 'fast' }] });
  });
  it('rediscovers the open thread when preflight finds its runtime device replaced', async () => {
    const h = setup();
    (await h.discover(undefined, h.room, '$earlier'))();
    h.controller.subscribe(h.room, '$root', () => {});
    await flush();
    expect(h.snapshot()).toMatchObject({ canMutate: true, selectionUnknown: true });
    const oldRequest = h.request().request_id;
    h.devices.set(router, new Map([['NEXT', h.device(router, 'NEXT', 'curve-next')]]));

    h.controller.selectModel(h.room, '$root', 'fast');
    await flush();
    expect(h.send).not.toHaveBeenCalled();
    const recovery = h.request();
    expect(recovery.thread_id).toBe('$root');
    expect(recovery.request_id).not.toBe(oldRequest);
    expect(h.snapshot()).toMatchObject({ canMutate: false, loading: true, pending: false });

    h.response(recovery, {}, { senderCurve25519KeyBase64: 'curve-next' });
    await flush();
    expect(h.snapshot()).toMatchObject({ runtime: { deviceId: 'NEXT' }, canMutate: true });
    expect(h.send).not.toHaveBeenCalled();
  });
  it('restores fresh room offers after a stale-device command is refused before sending', async () => {
    const h = setup();
    await h.discover(undefined, h.room, '$earlier');
    h.controller.subscribe(h.room, '$root', () => {});
    expect(h.snapshot().canMutate).toBe(true);
    h.devices.set(router, new Map());
    h.controller.selectModel(h.room, '$root', 'fast');
    await flush();
    expect(h.send).not.toHaveBeenCalled();
    expect(h.snapshot('$new').eligible).toBe(false);

    h.devices.get(router)!.set('NEXT', h.device(router, 'NEXT', 'curve-next'));
    h.controller.subscribe(h.room, '$sibling', () => {});
    await flush();
    h.response(h.request(), {}, { senderCurve25519KeyBase64: 'curve-next' });
    await flush();
    expect(h.snapshot()).toMatchObject({
      runtime: { deviceId: 'NEXT' },
      canMutate: true,
      selectionUnknown: true,
    });
    expect(h.send).not.toHaveBeenCalled();
  });
  it('starts counting failures again after an answer', async () => {
    const h = setup();
    await h.discover();
    h.devices.get(router)!.set('SECOND', h.device(router, 'SECOND', 'curve2'));
    const invalidate = (userId: string) => {
      h.member(userId);
      h.mx.emit(RoomMemberEvent.Membership, new MatrixEvent({}), h.room.getMember(userId)!);
    };
    invalidate('@one:test');
    await flush();
    // Four unanswered attempts, then the fifth, 60 s later, is answered.
    for (const delay of [3000, 10000, 30000]) await vi.advanceTimersByTimeAsync(12000 + delay);
    await vi.advanceTimersByTimeAsync(12000 + 60000);
    h.response(h.request());
    await flush();
    expect(h.snapshot()).toMatchObject({ eligible: true, loading: true, canMutate: true });
    // Invalidate while the answered query's window is still open, so the reset must come from the answer.
    invalidate('@two:test');
    await flush();
    await vi.advanceTimersByTimeAsync(12000);
    expect(h.snapshot()).toMatchObject({ eligible: true, loading: false, canMutate: false });
    const asked = h.request().request_id;
    await vi.advanceTimersByTimeAsync(2999);
    expect(h.request().request_id).toBe(asked);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.request().request_id).not.toBe(asked);
  });
  it('resets the failure count on the answer itself, not on a later invalidation', async () => {
    const h = setup();
    await h.discover();
    h.member('@one:test');
    h.mx.emit(RoomMemberEvent.Membership, new MatrixEvent({}), h.room.getMember('@one:test')!);
    await flush();
    // Four unanswered attempts, then the fifth, 60 s later, is answered.
    for (const delay of [3000, 10000, 30000]) await vi.advanceTimersByTimeAsync(12000 + delay);
    await vi.advanceTimersByTimeAsync(12000 + 60000);
    h.response(h.request());
    await flush();
    await vi.advanceTimersByTimeAsync(12000);
    // A plain refresh (no invalidation) goes unanswered: it is the first failure, so retry after 3 s.
    h.controller.refresh(h.room, '$root');
    await flush();
    await vi.advanceTimersByTimeAsync(12000);
    expect(h.snapshot()).toMatchObject({ eligible: true, canMutate: true });
    const asked = h.request().request_id;
    await vi.advanceTimersByTimeAsync(2999);
    expect(h.request().request_id).toBe(asked);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.request().request_id).not.toBe(asked);
  });
  it('does not probe again on a sync that stays syncing', async () => {
    const h = setup();
    h.controller.subscribe(h.room, '$root', () => {});
    await flush();
    await vi.advanceTimersByTimeAsync(12000);
    const asked = h.request().request_id;
    h.mx.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Syncing);
    await flush();
    expect(h.request().request_id).toBe(asked);
  });
  it('keeps a verified button through 5 unanswered refreshes', async () => {
    const h = setup();
    await h.discover();
    h.controller.refresh(h.room, '$root');
    await flush();
    const attempts = new Set([h.request().request_id]);
    for (const delay of [3000, 10000, 30000, 60000]) {
      await vi.advanceTimersByTimeAsync(12000 + delay);
      attempts.add(h.request().request_id);
    }
    expect(attempts.size).toBe(5);
    await vi.advanceTimersByTimeAsync(12000);
    expect(h.snapshot()).toMatchObject({ eligible: true, loading: false });
    expect(h.snapshot().models).toHaveLength(2);
  });
  it('stops the spinner of a kept button when local capacity refuses its probe', async () => {
    const h = setup();
    // These scopes come first, so their probes take the capacity before the shown thread asks.
    const threads = Array.from({ length: 8 }, (_, index) => '$busy' + index);
    threads.forEach((thread) => h.snapshot(thread));
    await h.discover();
    const busy = threads.map((thread) => h.controller.subscribe(h.room, thread, () => {}));
    await flush();
    h.member('@someone:test');
    h.mx.emit(RoomMemberEvent.Membership, new MatrixEvent({}), h.room.getMember('@someone:test')!);
    await flush();
    expect(h.snapshot()).toMatchObject({
      eligible: true,
      loading: false,
      canMutate: false,
      error: 'Model discovery is busy. Try again.',
    });
    busy.forEach((leave) => leave());
    await vi.advanceTimersByTimeAsync(3000);
    expect(h.request().thread_id).toBe('$root');
    h.response(h.request());
    await flush();
    expect(h.snapshot()).toMatchObject({ eligible: true, canMutate: true });
  });
  it('invalidates membership and device changes immediately', async () => {
    const h = setup();
    await h.discover();
    h.member(helper, 'leave');
    h.mx.emit(RoomMemberEvent.Membership, new MatrixEvent({}), h.room.getMember(helper)!);
    expect(h.snapshot().eligible).toBe(false);
    h.member(helper);
    h.controller.refresh(h.room, '$root');
    await flush();
    h.response(h.request());
    await flush();
    await vi.advanceTimersByTimeAsync(12000);
    expect(h.snapshot().canMutate).toBe(true);
    h.mx.emit(CryptoEvent.DevicesUpdated, [router], false);
    expect(h.snapshot()).toMatchObject({ eligible: true, canMutate: false });
  });
  it('retries omitted encrypted recipients without dropping or widening target set', async () => {
    const h = setup();
    h.devices.get(router)!.set('SECOND', h.device(router, 'SECOND', 'curve2'));
    let omitted = false;
    h.crypto.encryptToDeviceMessages.mockImplementation(async (_type, recipients, content) => ({
      eventType: 'm.room.encrypted',
      batch: recipients
        .filter((recipient: { deviceId: string }) => {
          if (recipient.deviceId !== 'SECOND' || omitted) return true;
          omitted = true;
          return false;
        })
        .map((recipient: object) => ({ ...recipient, payload: { encrypted: content } })),
    }));
    h.controller.subscribe(h.room, '$root', () => {});
    await flush();
    await vi.advanceTimersByTimeAsync(500);
    expect(h.sent.flatMap((messages) => [...messages.get(router)!.keys()])).toEqual([
      'DEVICE',
      'SECOND',
    ]);
  });
  it('shows the model picker after discovery succeeds beside a stale signed device', async () => {
    const h = setup();
    h.devices.get(router)!.set('STALE', h.device(router, 'STALE', 'stale-curve'));
    h.crypto.encryptToDeviceMessages.mockImplementation(async (_type, recipients, content) => {
      if (recipients.some((recipient: { deviceId: string }) => recipient.deviceId === 'STALE')) {
        throw new Error('Device has no Olm session');
      }
      return {
        eventType: 'm.room.encrypted',
        batch: recipients.map((recipient: object) => ({
          ...recipient,
          payload: { encrypted: content },
        })),
      };
    });
    h.controller.subscribe(h.room, '$root', () => {});
    await flush();
    expect(h.sent).toHaveLength(1);
    h.response(h.request());
    await vi.advanceTimersByTimeAsync(12000);
    expect(h.snapshot().eligible).toBe(true);
    expect(h.snapshot().canMutate).toBe(true);
  });
  it('retransmits unanswered discovery with the same request ID and stops after authenticated response', async () => {
    const h = setup();
    h.controller.subscribe(h.room, '$root', () => {});
    await flush();
    const first = h.request();
    await vi.advanceTimersByTimeAsync(2000);
    expect(h.sent).toHaveLength(2);
    expect(h.request()).toEqual(first);
    h.response(h.request());
    await flush();
    expect(h.snapshot()).toMatchObject({ loading: false, canMutate: true });
    await vi.advanceTimersByTimeAsync(10000);
    expect(h.sent).toHaveLength(2);
    expect(h.snapshot().eligible).toBe(true);
  });

  it('finishes discovery as soon as both signed devices of the same user answer', async () => {
    const h = setup();
    h.devices.get(router)!.set('SECOND', h.device(router, 'SECOND', 'curve2'));
    h.controller.subscribe(h.room, '$root', () => {});
    await flush();
    const request = h.request();
    h.response(request);
    await flush();
    expect(h.snapshot()).toMatchObject({ loading: true, canMutate: true });

    h.response(request, {}, { senderCurve25519KeyBase64: 'curve2' });
    await flush();
    expect(h.snapshot().loading).toBe(false);
    expect(h.snapshot().runtimes.map((runtime) => runtime.deviceId)).toEqual(['DEVICE', 'SECOND']);
  });

  it('clears a discovery error as soon as the shown runtime answers a retry', async () => {
    const h = setup();
    await h.discover();
    h.devices.get(router)!.set('SECOND', h.device(router, 'SECOND', 'curve2'));
    h.controller.refresh(h.room, '$root');
    await vi.advanceTimersByTimeAsync(12000);
    expect(h.snapshot().error).toBeDefined();

    h.controller.refresh(h.room, '$root');
    await flush();
    h.response(h.request());
    await flush();
    expect(h.snapshot()).toMatchObject({ error: undefined, loading: true, canMutate: true });
  });
});

describe('model mutation acknowledgement', () => {
  it('admits only the confirmed thread until the next selection', async () => {
    const h = setup();
    await h.discover();
    const target = { roomId: h.room.roomId, threadId: '$root' };
    const roomOnly = { roomId: target.roomId };
    h.controller.selectModel(h.room, target.threadId, 'fast');
    const change = h.controller.pendingThreadChange(target.roomId, target.threadId)!;
    await flush();
    h.ack();
    await change.settled;
    expect(isConfirmedModelSendTarget(change, target, target)).toBe(true);
    expect(isConfirmedModelSendTarget(change, target, { ...target, roomId: '!other:test' })).toBe(
      false
    );
    expect(isConfirmedModelSendTarget(change, target, { ...target, threadId: '$other' })).toBe(
      false
    );
    expect(isConfirmedModelSendTarget(change, roomOnly, roomOnly)).toBe(false);
    h.controller.resetToRoomDefault(h.room, target.threadId);
    expect(isConfirmedModelSendTarget(change, target, target)).toBe(false);
  });

  describe.each(['catalog', 'room offer'])('late picker acknowledgement (%s)', (source) => {
    it.each(['shown', 'away after recovery', 'away during recovery'])(
      'asks again after a timed-out command applies while %s',
      async (view) => {
        const h = setup();
        const old = { selection: { override: 'reset', inherited: [] } };
        if (source === 'room offer') (await h.discover(old, h.room, '$earlier'))();
        const close = h.controller.subscribe(h.room, '$root', () => {});
        await flush();
        if (source === 'catalog') {
          h.response(h.request(), old);
          await flush();
        }
        expect(h.snapshot()).toMatchObject({
          canMutate: true,
          selectionUnknown: source === 'room offer' ? true : undefined,
        });
        h.controller.selectModel(h.room, '$root', 'fast');
        const confirmation = h.controller.pendingThreadChange(h.room.roomId, '$root')!;
        await flush();
        expect(h.send).toHaveBeenCalledOnce();

        const collecting = view === 'away during recovery';
        if (collecting) {
          close();
          h.devices.get(router)!.set('SECOND', h.device(router, 'SECOND', 'curve2'));
        }
        await vi.advanceTimersByTimeAsync(MODEL_CONFIRMATION_TIMEOUT);
        await confirmation.settled;
        expect(confirmation.isApplied()).toBe(false);
        expect(h.snapshot()).toMatchObject({ pending: false, error: expect.any(String) });

        const recovery = h.request();
        h.response(recovery, old);
        await flush();
        expect(h.snapshot()).toMatchObject({ override: 'reset', loading: collecting });
        if (view === 'away after recovery') close();
        const sent = h.sent.length;
        h.ack();
        await flush();
        expect(h.snapshot().override).not.toBe('fast');
        expect(confirmation.isApplied()).toBe(false);

        if (view !== 'shown') {
          expect(h.sent).toHaveLength(sent);
          h.controller.subscribe(h.room, '$root', () => {});
          await flush();
        }
        const refreshed = h.request();
        expect(refreshed.request_id).not.toBe(recovery.request_id);
        if (collecting) h.response(recovery, old, { senderCurve25519KeyBase64: 'curve2' });
        h.response(refreshed, { selection: { override: 'fast', inherited: [] } });
        await vi.advanceTimersByTimeAsync(12000);
        expect(h.snapshot()).toMatchObject({ override: 'fast', canMutate: true, pending: false });
        expect(confirmation.isApplied()).toBe(false);
      }
    );
  });

  it('keeps only four commands to reprobe for, including a timed-out picker command', async () => {
    const h = setup();
    await h.discover();
    for (let i = 0; i < 4; i += 1) h.message(viewer, '!model fast', `$typed-${i}`);
    h.controller.selectModel(h.room, '$root', 'fast');
    await flush();
    await vi.advanceTimersByTimeAsync(MODEL_CONFIRMATION_TIMEOUT);
    const recovery = h.request();
    h.ack({ command_event_id: '$typed-0' }, { event_id: '$oldAnswer' });
    await flush();
    expect(h.request()).toEqual(recovery);
    h.ack({ command_event_id: '$typed-1' }, { event_id: '$nextAnswer' });
    await flush();
    expect(h.request().request_id).not.toBe(recovery.request_id);
  });

  it('exposes recovery-blocked mutation availability after a settled send loses its acknowledgement', async () => {
    const h = setup();
    await h.discover(undefined, h.room, '$earlier');
    h.controller.subscribe(h.room, '$root', () => {});
    await flush();
    expect(h.snapshot()).toMatchObject({ canMutate: true, selectionUnknown: true });
    h.controller.selectModel(h.room, '$root', 'fast');
    await flush();
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.snapshot().canMutate).toBe(false);
    await vi.advanceTimersByTimeAsync(MODEL_CONFIRMATION_TIMEOUT);
    expect(h.snapshot().pending).toBe(false);
    expect(h.snapshot().loading).toBe(true);
    expect(h.snapshot().canMutate).toBe(false);
    await vi.advanceTimersByTimeAsync(12000);
    expect(h.snapshot().pending).toBe(false);
    expect(h.snapshot().loading).toBe(false);
    expect(h.snapshot().error).toBeDefined();
    expect(h.snapshot().canMutate).toBe(false);
    h.controller.selectModel(h.room, '$root', 'fast');
    h.controller.resetToRoomDefault(h.room, '$root');
    await flush();
    expect(h.send).toHaveBeenCalledTimes(1);
    h.devices.get(router)!.set('SECOND', h.device(router, 'SECOND', 'curve2'));
    h.controller.refresh(h.room, '$root');
    await flush();
    h.response(h.request());
    await flush();
    // Only an authenticated answer to this post-settlement query unblocks the room offer.
    expect(h.snapshot()).toMatchObject({ loading: true, canMutate: true, error: undefined });
    await vi.advanceTimersByTimeAsync(12000);
    expect(h.snapshot().canMutate).toBe(true);
    h.controller.resetToRoomDefault(h.room, '$root');
    await flush();
    expect(h.send).toHaveBeenCalledTimes(2);
  });
  it('keeps Retry visible after a sibling refreshes the offer during mutation recovery', async () => {
    const h = setup();
    (await h.discover(undefined, h.room, '$earlier'))();
    h.controller.subscribe(h.room, '$root', () => {});
    h.controller.selectModel(h.room, '$root', 'fast');
    await flush();
    await vi.advanceTimersByTimeAsync(MODEL_CONFIRMATION_TIMEOUT);
    const { error } = h.snapshot();
    expect(error).toContain('Model selection unconfirmed');

    h.controller.subscribe(h.room, '$earlier', () => {});
    await flush();
    h.response(h.request(), { selection: { override: 'reset', inherited: [] } });
    await flush();
    for (const delay of [0, 3000, 10000, 30000, 60000]) {
      await vi.advanceTimersByTimeAsync(12000 + delay);
    }
    expect(h.snapshot()).toMatchObject({
      eligible: true,
      canMutate: false,
      loading: false,
      selectionUnknown: true,
      override: null,
      inherited: [],
      error,
    });
    h.controller.resetToRoomDefault(h.room, '$root');
    await flush();
    expect(h.send).toHaveBeenCalledOnce();
    h.controller.refresh(h.room, '$root');
    await flush();
    h.response(h.request());
    await flush();
    expect(h.snapshot()).toMatchObject({ canMutate: true, error: undefined });
  });
  it('forgets a confirmed offer pick when a subsequent reset goes unacknowledged', async () => {
    const h = setup();
    await h.discover(
      {
        models: [
          {
            key: 'fast',
            provider: 'openai',
            id: 'a',
            reasoning_levels: ['low'],
            reasoning_default: 'low',
          },
        ],
      },
      h.room,
      '$earlier'
    );
    h.controller.subscribe(h.room, '$root', () => {});
    h.controller.selectModel(h.room, '$root', 'fast', 'low');
    await flush();
    h.ack({ model: 'fast@low', override: 'fast@low' });
    await flush();
    expect(h.snapshot()).toMatchObject({ override: 'fast', reasoning: 'low', canMutate: true });
    const overrides = () => h.controller.getThreadModelOverrides(h.room.roomId, '$root');
    expect(overrides()).toEqual([{ runtimeId: h.snapshot().runtime?.id, override: 'fast' }]);

    h.send.mockResolvedValueOnce({ event_id: '$reset' });
    h.controller.resetToRoomDefault(h.room, '$root');
    await flush();
    expect(h.send).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(MODEL_CONFIRMATION_TIMEOUT);
    expect(h.snapshot()).toMatchObject({
      override: null,
      reasoning: null,
      selectionUnknown: true,
      pending: false,
      canMutate: false,
    });
    expect(overrides()).toEqual([]);
  });
  it('keeps mutation recovery across inactive scope eviction pressure after a settled send', async () => {
    const h = setup();
    (await h.discover(undefined, h.room, '$earlier'))();
    h.member('@someone:test');
    h.mx.emit(RoomMemberEvent.Membership, new MatrixEvent({}), h.room.getMember('@someone:test')!);
    expect(h.snapshot('$earlier').canMutate).toBe(false);

    const leave = h.controller.subscribe(h.room, '$root', () => {});
    await flush();
    h.controller.selectModel(h.room, '$root', 'fast');
    await flush();
    expect(h.send).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(MODEL_CONFIRMATION_TIMEOUT);
    const { error } = h.snapshot();
    expect(error).toContain('Model selection unconfirmed');
    expect(h.snapshot()).toMatchObject({ pending: false, canMutate: false });
    const abandoned = h.request();
    leave();

    for (let i = 0; i < 64; i += 1) h.snapshot('$cold-' + i);
    // Catalog revalidation alone does not pin the old scope. The room's offer is still live.
    expect(h.snapshot('$earlier')).toMatchObject({ canMutate: true, selectionUnknown: true });
    h.controller.subscribe(h.room, '$root', () => {});
    await flush();
    const reopened = h.request();
    expect(reopened.request_id).not.toBe(abandoned.request_id);
    h.response(abandoned);
    await flush();
    expect(h.snapshot()).toMatchObject({ canMutate: false, error });
    h.controller.selectModel(h.room, '$root', 'fast');
    h.controller.resetToRoomDefault(h.room, '$root');
    await flush();
    expect(h.send).toHaveBeenCalledOnce();

    h.response(reopened, { selection: { override: 'fast', inherited: [] } });
    await flush();
    expect(h.snapshot()).toMatchObject({ canMutate: true, override: 'fast', error: undefined });
    h.controller.resetToRoomDefault(h.room, '$root');
    await flush();
    expect(h.send).toHaveBeenCalledTimes(2);
  });
  it.each([
    ['timeout', 'resolve'],
    ['timeout', 'reject'],
    ['device invalidation', 'resolve'],
    ['device invalidation', 'reject'],
  ])(
    'retains unresolved SDK send ownership after %s until %s and fresh discovery',
    async (cause, settlement) => {
      const h = setup();
      await h.discover();
      h.devices.get(router)!.set('SECOND', h.device(router, 'SECOND', 'curve2'));
      let resolve!: (value: { event_id: string }) => void;
      let reject!: (error: Error) => void;
      h.send.mockImplementationOnce(
        () =>
          new Promise((done, fail) => {
            resolve = done;
            reject = fail;
          })
      );
      h.controller.selectModel(h.room, '$root', 'fast');
      await flush();
      const initialRequestId = h.request().request_id;
      if (cause === 'timeout') await vi.advanceTimersByTimeAsync(MODEL_CONFIRMATION_TIMEOUT);
      else {
        h.mx.emit(CryptoEvent.DevicesUpdated, [router], false);
        await flush();
      }
      expect(h.request().request_id).not.toBe(initialRequestId);
      const { error } = h.snapshot();
      h.response(h.request(), { selection: { override: 'reset', inherited: [] } });
      await flush();
      expect(h.snapshot()).toMatchObject({ loading: true, pending: true, canMutate: false, error });
      await vi.advanceTimersByTimeAsync(12000);
      expect(h.snapshot().override).toBe('reset');
      expect(h.snapshot().loading).toBe(false);
      h.controller.resetToRoomDefault(h.room, '$root');
      await flush();
      expect(h.send).toHaveBeenCalledTimes(1);
      expect(h.snapshot().pending).toBe(true);
      const requestBeforeSettlement = h.request().request_id;
      if (settlement === 'resolve') resolve({ event_id: '$command' });
      else reject(new Error('transport failed'));
      await flush();
      expect(h.snapshot()).toMatchObject({
        loading: true,
        pending: false,
        canMutate: false,
        error: 'Model selection unconfirmed. Try again once the models reload.',
      });
      expect(h.request().request_id).not.toBe(requestBeforeSettlement);
      h.controller.resetToRoomDefault(h.room, '$root');
      await flush();
      expect(h.send).toHaveBeenCalledTimes(1);
      h.response(h.request(), { selection: { override: 'fast', inherited: [] } });
      await flush();
      await vi.advanceTimersByTimeAsync(12000);
      expect(h.snapshot().override).toBe('fast');
      expect(h.snapshot().pending).toBe(false);
      h.controller.resetToRoomDefault(h.room, '$root');
      await flush();
      expect(h.send).toHaveBeenCalledTimes(2);
    }
  );
  it('retains the transport barrier through client remount and inactive cache eviction', async () => {
    const h = setup();
    const leave = await h.discover();
    let resolve!: (value: { event_id: string }) => void;
    h.send.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        })
    );
    h.controller.selectModel(h.room, '$root', 'fast');
    await flush();
    leave();
    h.mx.emit(ClientEvent.Sync, SyncState.Stopped, SyncState.Syncing);
    const release = h.controller.retain();
    for (let index = 0; index < 65; index += 1) {
      h.controller.getSnapshot(new Room('!cache' + index + ':test', h.mx, viewer), '$root');
    }
    h.controller.subscribe(h.room, '$root', () => {});
    await flush();
    const beforeSettlement = h.request();
    resolve({ event_id: '$command' });
    await flush();
    const afterSettlement = h.request();
    expect(afterSettlement.request_id).not.toBe(beforeSettlement.request_id);
    h.response(beforeSettlement);
    await flush();
    h.controller.resetToRoomDefault(h.room, '$root');
    await flush();
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.snapshot()).toMatchObject({ pending: false, canMutate: false });
    h.response(afterSettlement, { selection: { override: 'fast', inherited: [] } });
    await flush();
    await vi.advanceTimersByTimeAsync(12000);
    expect(h.snapshot().override).toBe('fast');
    expect(h.snapshot().pending).toBe(false);
    h.controller.resetToRoomDefault(h.room, '$root');
    await flush();
    expect(h.send).toHaveBeenCalledTimes(2);
    release();
  });
  it.each(['valid', 'wrong-key', 'unsigned', 'plaintext'])(
    'authenticates encrypted room acknowledgement: %s',
    async (kind) => {
      const h = setup();
      h.room.currentState.setStateEvents([
        new MatrixEvent({
          type: 'm.room.encryption',
          room_id: h.room.roomId,
          state_key: '',
          content: { algorithm: 'm.megolm.v1.aes-sha2' },
        }),
      ]);
      expect(h.room.currentState.getStateEvents('m.room.encryption', '')).not.toBeNull();
      await h.discover(undefined, h.room, '$earlier');
      h.controller.subscribe(h.room, '$root', () => {});
      h.controller.selectModel(h.room, '$root', 'fast');
      await flush();
      const clear = h.ack();
      await flush();
      if (kind !== 'plaintext') {
        const encrypted = new MatrixEvent({
          event_id: '$encrypted-ack',
          type: 'm.room.encrypted',
          sender: router,
          room_id: h.room.roomId,
          content: {
            algorithm: 'm.megolm.v1.aes-sha2',
            ciphertext: 'ciphertext',
            session_id: 'session',
            'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
          },
        });
        await encrypted.attemptDecryption({
          decryptEvent: async () => ({
            clearEvent: {
              type: 'm.room.message',
              room_id: h.room.roomId,
              content: clear.getContent(),
            },
            senderCurve25519Key: kind === 'wrong-key' ? 'other' : 'curve',
            claimedEd25519Key: 'edkey',
          }),
        } as unknown as CryptoBackend);
        expect(encrypted.getType()).toBe('m.room.message');
        expect(encrypted.getRelation()?.event_id).toBe('$root');
        if (kind === 'unsigned')
          h.crypto.getDeviceVerificationStatus.mockResolvedValue({ signedByOwner: false });
        h.mx.emit(MatrixEventEvent.Decrypted, encrypted);
        await flush();
      }
      expect(h.snapshot().override).toBe(kind === 'valid' ? 'fast' : null);
      expect(h.snapshot().pending).toBe(kind !== 'valid');
    }
  );
  it('does not send the command again after its send fails', async () => {
    const h = setup();
    await h.discover(undefined, h.room, '$earlier');
    h.controller.subscribe(h.room, '$root', () => {});
    expect(h.snapshot()).toMatchObject({ canMutate: true, selectionUnknown: true });
    h.send.mockRestore();
    // A synced client re-emits room local echo updates; the old fallback resent from those.
    h.mx.reEmitter.reEmit(h.room, [RoomEvent.LocalEchoUpdated]);
    const sends: string[] = [];
    vi.spyOn(h.mx.http, 'authedRequest').mockImplementation(async (_method, path) => {
      if (path.includes('/send/')) sends.push(path);
      throw new Error('offline');
    });
    h.controller.selectModel(h.room, '$root', 'fast');
    await flush();
    await vi.advanceTimersByTimeAsync(12000);
    expect(sends).toHaveLength(1);
    expect(h.snapshot()).toMatchObject({
      loading: false,
      pending: false,
      canMutate: false,
      selectionUnknown: true,
      error: 'Model selection unconfirmed. Try again once the models reload.',
    });
  });
  it('sends reset without a model key and applies only a confirmed null override', async () => {
    const h = setup();
    await h.discover();
    h.controller.selectModel(h.room, '$root', 'fast');
    await flush();
    h.ack();
    await flush();
    h.controller.resetToRoomDefault(h.room, '$root');
    await flush();
    expect(
      (h.send.mock.calls[1]![2] as unknown as Record<string, unknown>)[
        'io.mindroom.model_selection'
      ]
    ).toEqual({
      version: 1,
      runtime_user_id: router,
      runtime_device_id: 'DEVICE',
      operation: 'reset',
    });
    expect(h.snapshot().override).toBe('fast');
    h.ack({ operation: 'reset', model: undefined, override: null });
    await flush();
    expect(h.snapshot().override).toBeNull();
  });
  describe('reasoning levels', () => {
    const sol = {
      key: 'sol',
      display_name: 'Sol',
      provider: 'codex',
      id: 'gpt-sol',
      reasoning_levels: ['low', 'medium', 'high', 'xhigh'],
      reasoning_default: 'high',
    };
    const levelled = async (h: ReturnType<typeof setup>, selection: object) => {
      h.controller.subscribe(h.room, '$root', () => {});
      await flush();
      h.response(h.request(), {
        models: [{ key: 'fast', display_name: 'Quick', provider: 'openai', id: 'model' }, sol],
        selection,
      });
      await flush();
      await vi.advanceTimersByTimeAsync(12000);
    };
    const sent = (h: ReturnType<typeof setup>, call = 0) =>
      h.send.mock.calls[call]![2] as unknown as Record<string, any>;

    it.each([
      ['removes the model', [], 'after ACK', false],
      ['removes the level', [{ ...sol, reasoning_levels: ['high'] }], 'after ACK', false],
      ['removes the model before the ACK', [], 'before ACK', false],
      ['keeps the choice', [sol], 'after ACK', true],
      ['keeps a known reset', [], 'after ACK', true],
      ['adds an agent', [sol], 'after ACK', false],
      ['adds a team before the ACK', [sol], 'before ACK', false],
      ['adds a team before send', [sol], 'before send', false],
      ['reorders identities and changes defaults', [sol], 'after ACK', true],
    ] as const)(
      'rechecks an offer pick when a sibling catalog %s',
      async (change, models, timing, known) => {
        const h = setup();
        const fast = { key: 'fast', provider: 'openai', id: 'model' };
        const second = '@mindroom_second:test';
        const extra = change === 'adds an agent' ? '@mindroom_extra:test' : '@mindroom_team:test';
        const addsIdentity = change.startsWith('adds');
        h.member(second);
        h.member(extra); // Already joined; only its addressability changes in the new offer.
        const agentIds = [helper, second];
        const inherited = [
          { entity: 'helper', user_id: helper, model: 'fast' },
          { entity: 'second', user_id: second, model: 'fast' },
        ];
        await h.discover(
          {
            models: [fast, sol],
            agent_user_ids: agentIds,
            selection: { override: null, inherited },
          },
          h.room,
          '$earlier'
        );
        h.controller.subscribe(h.room, '$root', () => {});
        let resolveRoot: (() => void) | undefined;
        if (timing === 'before send') {
          const root = h.room.findEventById('$root')!.event;
          h.room.forgetKnownEvent('$root');
          h.fetchEvent.mockReturnValue(
            new Promise((resolve) => {
              resolveRoot = () => resolve(root);
            })
          );
        }
        const reset = change === 'keeps a known reset';
        if (reset) h.controller.resetToRoomDefault(h.room, '$root');
        else h.controller.selectModel(h.room, '$root', 'sol', 'xhigh');
        await flush();
        const ack = async () => {
          h.ack(
            reset
              ? { operation: 'reset', model: undefined, override: null }
              : { model: 'sol@xhigh', override: 'sol@xhigh' }
          );
          await flush();
        };
        if (timing === 'after ACK') await ack();

        h.controller.subscribe(h.room, '$reload', () => {});
        await flush();
        const nextAgents = [...agentIds];
        const nextInherited = [...inherited];
        if (change === 'adds an agent') nextAgents.push(extra);
        if (addsIdentity) nextInherited.push({ entity: 'extra', user_id: extra, model: 'fast' });
        const reordered = change === 'reorders identities and changes defaults';
        if (reordered) {
          nextAgents.reverse();
          nextInherited.reverse();
        }
        h.response(h.request(), {
          models: [fast, ...models],
          agent_user_ids: nextAgents,
          selection: {
            override: null,
            inherited: reordered
              ? nextInherited.map((entry) => ({ ...entry, model: 'sol' }))
              : nextInherited,
          },
        });
        await flush();
        if (timing === 'before ACK') await ack();
        if (timing === 'before send') {
          resolveRoot!();
          await flush();
          expect(h.send).not.toHaveBeenCalled();
        }
        expect(h.snapshot()).toMatchObject({
          pending: false,
          canMutate: true,
          override: known && !reset ? 'sol' : null,
          reasoning: known && !reset ? 'xhigh' : null,
          selectionUnknown: known ? undefined : true,
        });
        expect(h.controller.getThreadModelOverrides(h.room.roomId, '$root')).toEqual(
          reset || addsIdentity ? [] : [{ runtimeId: h.snapshot().runtime?.id, override: 'sol' }]
        );
      }
    );

    it('shows the level of the override and of each inherited model', async () => {
      const h = setup();
      await levelled(h, {
        override: 'sol',
        reasoning: 'xhigh',
        inherited: [{ entity: 'helper', model: 'sol', reasoning: 'low' }],
      });
      expect(h.snapshot().override).toBe('sol');
      expect(h.snapshot().reasoning).toBe('xhigh');
      expect(h.snapshot().inherited).toEqual([
        { entity: 'helper', model: 'sol', reasoning: 'low' },
      ]);
    });

    it('sends the model at a level as one reference and applies its echo', async () => {
      const h = setup();
      await levelled(h, { override: null, inherited: [{ entity: 'helper', model: 'sol' }] });
      h.controller.selectModel(h.room, '$root', 'sol', 'xhigh');
      await flush();
      expect(h.send).toHaveBeenCalledTimes(1);
      expect(sent(h).body).toBe('!model sol@xhigh');
      expect(sent(h)['io.mindroom.model_selection']).toEqual({
        version: 1,
        runtime_user_id: router,
        runtime_device_id: 'DEVICE',
        operation: 'set',
        model: 'sol@xhigh',
      });
      // A result for the plain key answers another command.
      h.ack({ model: 'sol', override: 'sol' });
      await flush();
      expect(h.snapshot().pending).toBe(true);
      h.ack({ model: 'sol@xhigh', override: 'sol@xhigh' });
      await flush();
      expect(h.snapshot()).toMatchObject({ pending: false, override: 'sol', reasoning: 'xhigh' });
    });

    it('names the default level too, since a stale catalog may name another default', async () => {
      const h = setup();
      await levelled(h, { override: 'sol', reasoning: 'low', inherited: [] });
      h.controller.selectModel(h.room, '$root', 'sol', 'high');
      await flush();
      expect(sent(h).body).toBe('!model sol@high');
      expect(sent(h)['io.mindroom.model_selection'].model).toBe('sol@high');
      h.ack({ model: 'sol', override: 'sol' });
      await flush();
      expect(h.snapshot().pending).toBe(true);
      h.ack({ model: 'sol@high', override: 'sol@high' });
      await flush();
      expect(h.snapshot()).toMatchObject({ pending: false, override: 'sol', reasoning: 'high' });
    });

    it('sends the plain key for a model without a level, which clears the level', async () => {
      const h = setup();
      await levelled(h, { override: 'sol', reasoning: 'low', inherited: [] });
      h.controller.selectModel(h.room, '$root', 'sol');
      await flush();
      expect(sent(h).body).toBe('!model sol');
      h.ack({ model: 'sol', override: 'sol' });
      await flush();
      expect(h.snapshot()).toMatchObject({ override: 'sol', reasoning: null });
    });

    it('refuses a level the model does not offer, and any level on a model without levels', async () => {
      const h = setup();
      await levelled(h, { override: null, inherited: [] });
      h.controller.selectModel(h.room, '$root', 'sol', 'max');
      h.controller.selectModel(h.room, '$root', 'fast', 'high');
      await flush();
      expect(h.send).not.toHaveBeenCalled();
      expect(h.snapshot().pending).toBe(false);
    });

    it('never sends a reference to a backend whose catalog has no levels', async () => {
      const h = setup();
      await h.discover();
      expect(h.snapshot().models.some((m) => m.reasoning_levels)).toBe(false);
      h.controller.selectModel(h.room, '$root', 'fast', 'high');
      await flush();
      expect(h.send).not.toHaveBeenCalled();
      h.controller.selectModel(h.room, '$root', 'fast');
      await flush();
      expect(sent(h).body).toBe('!model fast');
      expect(h.snapshot().reasoning).toBeNull();
    });
  });
  it('reports rejection without changing confirmed selection', async () => {
    const h = setup();
    await h.discover();
    h.controller.selectModel(h.room, '$root', 'fast');
    await flush();
    h.ack({ status: 'rejected', override: undefined, error: 'Selection denied' });
    await flush();
    expect(h.snapshot().pending).toBe(false);
    expect(h.snapshot().error).toBe('Selection denied');
    expect(h.snapshot().override).toBeNull();
  });
  it('sends stable key with exact thread/runtime metadata and waits for its own result', async () => {
    const h = setup();
    await h.discover();
    h.controller.selectModel(h.room, '$root', 'reset');
    await flush();
    expect(h.send).toHaveBeenCalledWith(
      '!room:test',
      '$root',
      expect.objectContaining({
        body: '!model reset',
        msgtype: 'm.text',
        'm.relates_to': {
          rel_type: 'm.thread',
          event_id: '$root',
          is_falling_back: true,
          'm.in_reply_to': { event_id: '$root' },
        },
        'io.mindroom.model_selection': {
          version: 1,
          runtime_user_id: router,
          runtime_device_id: 'DEVICE',
          operation: 'set',
          model: 'reset',
        },
      })
    );
    expect(h.snapshot().pending).toBe(true);
    expect(h.snapshot().override).toBeNull();
    h.ack({ model: 'reset', override: 'reset' });
    await flush();
    expect(h.snapshot().override).toBe('reset');
    expect(h.snapshot().pending).toBe(false);
  });
  it('applies only the matching early result to a choice made from the room offer', async () => {
    const h = setup();
    await h.discover(
      {
        models: [
          {
            key: 'fast',
            provider: 'openai',
            id: 'example-model',
            reasoning_levels: ['low'],
            reasoning_default: 'low',
          },
        ],
      },
      h.room,
      '$earlier'
    );
    h.controller.subscribe(h.room, '$root', () => {});
    h.controller.selectModel(h.room, '$root', 'fast', 'high');
    expect(h.snapshot().pending).toBe(false);
    let resolve!: (value: { event_id: string }) => void;
    h.send.mockImplementation(
      () =>
        new Promise((done) => {
          h.ack();
          h.ack({ command_event_id: '$other', model: 'fast@low', override: 'fast@low' });
          h.ack({ model: 'fast@low', override: 'fast@low' });
          resolve = done;
        })
    );
    h.controller.selectModel(h.room, '$root', 'fast', 'low');
    await flush();
    expect(h.send).toHaveBeenCalledExactlyOnceWith(
      h.room.roomId,
      '$root',
      expect.objectContaining({ body: '!model fast@low' })
    );
    expect(h.snapshot()).toMatchObject({ pending: true, selectionUnknown: true, override: null });
    expect(h.controller.getThreadModelOverrides(h.room.roomId, '$root')).toEqual([]);
    resolve({ event_id: '$command' });
    await flush();
    expect(h.snapshot()).toMatchObject({ pending: false, override: 'fast', reasoning: 'low' });
    expect(h.snapshot().selectionUnknown).toBeUndefined();
    expect(h.controller.getThreadModelOverrides(h.room.roomId, '$root')).toEqual([
      { runtimeId: h.snapshot().runtime?.id, override: 'fast' },
    ]);
  });
  it('does not pin the old runtime after a room-offer command is rejected', async () => {
    const h = setup();
    (await h.discover(undefined, h.room, '$earlier'))();
    const leave = h.controller.subscribe(h.room, '$root', () => {});
    h.controller.selectModel(h.room, '$root', 'fast');
    await flush();
    h.ack({ status: 'rejected', override: undefined, error: 'Selection denied' });
    await flush();
    expect(h.snapshot()).toMatchObject({ error: 'Selection denied', selectionUnknown: true });
    leave();

    h.devices.set(router, new Map([['NEXT', h.device(router, 'NEXT', 'curve-next')]]));
    h.mx.emit(CryptoEvent.DevicesUpdated, [router], false);
    h.controller.subscribe(h.room, '$earlier', () => {});
    await flush();
    h.response(h.request(), {}, { senderCurve25519KeyBase64: 'curve-next' });
    await flush();

    h.controller.subscribe(h.room, '$root', () => {});
    expect(h.snapshot()).toMatchObject({
      runtime: { deviceId: 'NEXT' },
      canMutate: true,
      selectionUnknown: true,
    });
    expect(h.send).toHaveBeenCalledOnce();
  });
  it('sends reset explicitly for an unknown selection and leaves rejection available for retry', async () => {
    const h = setup();
    await h.discover(undefined, h.room, '$earlier');
    h.controller.subscribe(h.room, '$root', () => {});
    h.controller.resetToRoomDefault(h.room, '$root');
    await flush();
    expect(h.send).toHaveBeenCalledExactlyOnceWith(
      h.room.roomId,
      '$root',
      expect.objectContaining({
        body: '!model reset',
        'io.mindroom.model_selection': {
          version: 1,
          operation: 'reset',
          runtime_user_id: router,
          runtime_device_id: 'DEVICE',
        },
      })
    );
    h.ack({
      operation: 'reset',
      model: undefined,
      override: undefined,
      status: 'rejected',
      error: 'Selection denied',
    });
    await flush();
    h.controller.refresh(h.room, '$root');
    await vi.advanceTimersByTimeAsync(12000);
    expect(h.snapshot()).toMatchObject({
      canMutate: true,
      selectionUnknown: true,
      error: 'Selection denied',
    });
    h.controller.resetToRoomDefault(h.room, '$root');
    await flush();
    h.ack({ operation: 'reset', model: undefined, override: null });
    await flush();
    expect(h.snapshot().selectionUnknown).toBeUndefined();
    expect(h.snapshot()).toMatchObject({
      canMutate: true,
      override: null,
      inherited: [],
      error: undefined,
    });
  });
  it.each([
    { command_event_id: '$other' },
    { runtime_device_id: 'OTHER' },
    { thread_id: '$other' },
    { runtime_user_id: helper },
    { model: 'reset', override: 'reset' },
    { room_id: '!other:test' },
  ])('ignores mismatched acknowledgement %j', async (changes) => {
    const h = setup();
    await h.discover();
    h.controller.selectModel(h.room, '$root', 'fast');
    await flush();
    h.ack(changes);
    await flush();
    expect(h.snapshot().pending).toBe(true);
    expect(h.snapshot().override).toBeNull();
  });
  it('keeps pending through unmount, serializes mutations, and isolates other thread', async () => {
    const h = setup();
    const leave = await h.discover();
    h.controller.selectModel(h.room, '$root', 'fast');
    await flush();
    leave();
    h.controller.resetToRoomDefault(h.room, '$root');
    await flush();
    expect(h.send).toHaveBeenCalledTimes(1);
    h.ack();
    await flush();
    expect(h.snapshot().override).toBe('fast');
    expect(h.snapshot('$other').override).toBeNull();
  });
  it('waits for a joined agent result for the typed !model, even from another runtime', async () => {
    const h = setup();
    await h.discover(undefined, h.room, '$earlier');
    h.controller.subscribe(h.room, '$root', () => {});
    await flush();
    expect(h.snapshot()).toMatchObject({ selectionUnknown: true, override: null });
    const asked = h.sent.length;
    h.message(viewer, '!model fast', '$typed');
    h.message(helper, 'Something else', '$unrelated');
    await flush();
    expect(h.sent.length).toBe(asked);
    h.ack({ command_event_id: '$older' }, { event_id: '$oldAnswer' });
    await flush();
    expect(h.sent.length).toBe(asked);
    h.ack({ command_event_id: '$typed', runtime_user_id: helper }, { sender: helper });
    await flush();
    expect(h.sent.length).toBe(asked + 1);
    expect(h.snapshot()).toMatchObject({ selectionUnknown: true, override: null });
    h.response(h.request(), { selection: { override: 'fast', inherited: [] } });
    await flush();
    expect(h.snapshot().override).toBe('fast');
    h.message(helper, 'Something else', '$later');
    await flush();
    expect(h.sent.length).toBe(asked + 1);
  });

  it.each([
    ['!model', 'open'],
    ['/model', 'open'],
    ['!model', 'away after command'],
    ['/model', 'away after command'],
    ['!model', 'away before command'],
    ['/model', 'away before command'],
  ])('drops an offer pick after a %s reply while %s', async (command, view) => {
    const h = setup();
    const { roomId } = h.room;
    const models = [
      {
        key: 'fast',
        provider: 'openai',
        id: 'a',
        reasoning_levels: ['low'],
        reasoning_default: 'low',
      },
      { key: 'deep', provider: 'anthropic', id: 'b' },
    ];
    await h.discover({ models, selection: { override: null, inherited: [] } }, h.room, '$earlier');
    const leave = h.controller.subscribe(h.room, '$root', () => {});
    h.controller.selectModel(h.room, '$root', 'fast', 'low');
    await flush();
    h.ack({ model: 'fast@low', override: 'fast@low' });
    await flush();
    expect(h.snapshot()).toMatchObject({ override: 'fast', reasoning: 'low' });

    const events: MatrixEvent[] = [];
    h.mx.on(ClientEvent.Event, (event) => events.push(event));
    vi.spyOn(h.room, 'getThread').mockReturnValue({ events } as ReturnType<Room['getThread']>);
    const badges = () =>
      resolveCompactThreadParticipantModels(h.room, '$root', undefined, [helper], viewer, {
        roomModel: undefined,
        catalogs: h.controller.getRoomModels(roomId),
        threadOverrides: (id) => h.controller.getThreadModelOverrides(roomId, id),
      });
    h.message(viewer, '!model deep', '$denied');
    h.ack({ command_event_id: '$denied', model: 'deep', status: 'rejected', override: undefined });
    await flush();
    expect(h.snapshot()).toMatchObject({ override: 'fast', reasoning: 'low' });
    expect(badges()).toEqual([{ provider: 'openai', id: 'a' }]);

    const previousQuery = h.request().request_id;
    if (view === 'away before command') leave();
    h.message(viewer, `${command} deep`, '$typed');
    if (view === 'away after command') leave();
    if (command === '!model') {
      h.ack(
        { command_event_id: '$typed', runtime_user_id: helper, model: 'deep', override: 'deep' },
        { sender: helper, event_id: '$typedAck' }
      );
    } else {
      h.message(helper, 'This thread now uses deep.', '$typedAck', {
        eventId: '$typed',
        isFallback: false,
      });
    }
    if (view !== 'open') {
      await flush();
      expect(h.request().request_id).toBe(previousQuery);
      h.controller.subscribe(h.room, '$root', () => {});
    }
    await vi.advanceTimersByTimeAsync(12000);
    expect(h.request().request_id).not.toBe(previousQuery);
    expect.soft(h.snapshot()).toMatchObject({
      selectionUnknown: true,
      override: null,
      reasoning: null,
      canMutate: true,
      models,
    });
    expect(badges()).toEqual([
      command === '!model' ? { provider: 'anthropic', id: 'b' } : undefined,
    ]);
  });

  it('reprobes once for each overlapping typed model command', async () => {
    const h = setup();
    await h.discover();
    const asked = h.sent.length;
    h.message(viewer, '!model fast', '$first');
    h.message(viewer, '/model reset', '$second');

    h.ack({ command_event_id: '$first' });
    await flush();
    expect(h.sent.length).toBe(asked + 1);
    h.ack({ command_event_id: '$first' }, { event_id: '$duplicateAnswer' });
    await flush();
    expect(h.sent.length).toBe(asked + 1);

    h.message(helper, 'This thread now uses reset.', '$secondAnswer', {
      eventId: '$second',
      isFallback: false,
    });
    await flush();
    expect(h.sent.length).toBe(asked + 2);
  });

  it('reprobes on a genuine legacy reply to /model, not a thread fallback', async () => {
    const h = setup();
    await h.discover();
    const asked = h.sent.length;
    h.message(viewer, '/model fast', '$typed');
    h.message(helper, 'Something else', '$unrelated', { eventId: '$typed', isFallback: true });
    await flush();
    expect(h.sent.length).toBe(asked);
    h.message(helper, 'This thread now uses fast.', '$answer', {
      eventId: '$typed',
      isFallback: false,
    });
    await flush();
    expect(h.sent.length).toBe(asked + 1);
  });
  it('shows the first answer before its window ends, and follows a !model typed inside it', async () => {
    const h = setup();
    h.devices.get(router)!.set('SECOND', h.device(router, 'SECOND', 'curve2'));
    h.controller.subscribe(h.room, '$root', () => {});
    await flush();
    h.response(h.request());
    await flush();
    // The chip shows the thread's selection at once rather than when the 12 s window ends.
    expect(h.snapshot()).toMatchObject({ eligible: true, override: null, loading: true });
    const asked = h.request().request_id;
    h.message(viewer, '!model fast', '$typed');
    h.ack({ command_event_id: '$typed' });
    await flush();
    expect(h.request().request_id).not.toBe(asked);
    h.response(h.request(), { selection: { override: 'fast', inherited: [] } });
    await flush();
    expect(h.snapshot().override).toBe('fast');
    // The answer from before the command never comes back when the window ends.
    await vi.advanceTimersByTimeAsync(12000);
    expect(h.snapshot()).toMatchObject({ eligible: true, override: 'fast', loading: false });
  });
  it('refreshes after timeout and prevents older discovery replacing acknowledged selection', async () => {
    const h = setup();
    await h.discover();
    h.controller.refresh(h.room, '$root');
    await flush();
    const older = h.request();
    h.controller.selectModel(h.room, '$root', 'fast');
    await flush();
    h.ack();
    await flush();
    h.response(older);
    await flush();
    expect(h.snapshot().override).toBe('fast');
    h.controller.resetToRoomDefault(h.room, '$root');
    await flush();
    await vi.advanceTimersByTimeAsync(MODEL_CONFIRMATION_TIMEOUT);
    expect(h.snapshot().override).toBe('fast');
    expect(h.snapshot().pending).toBe(false);
    expect(h.snapshot().error).toBeDefined();
    expect(h.snapshot().loading).toBe(true);
  });
  it('populates the Settings catalog view from a legacy runtime without enabling the room composer', async () => {
    const h = setup();
    const unsubSettings1 = h.controller.subscribeRoomCatalog(h.room, () => {});
    const unsubSettings2 = h.controller.subscribeRoomCatalog(h.room, () => {});
    await flush();
    expect(h.sent).toHaveLength(1);
    const settingsReq = h.request();
    expect(settingsReq.room_id).toBe(h.room.roomId);
    expect('thread_id' in settingsReq).toBe(false);

    // A thread-scoped response does not answer the room-settings catalog query.
    h.response(settingsReq, { thread_id: '$root' });
    await flush();
    expect(h.controller.getRoomCatalogSnapshot(h.room).models).toHaveLength(0);

    // A legacy runtime (model_selection only, no thread_model_on_root) populates Settings.
    h.response(settingsReq, { capabilities: ['model_selection'] });
    await flush();
    await vi.advanceTimersByTimeAsync(12000);
    const settingsSnap = h.controller.getRoomCatalogSnapshot(h.room);
    expect(settingsSnap.eligible).toBe(true);
    expect(settingsSnap.loading).toBe(false);
    expect(settingsSnap.models.map((m) => m.key)).toEqual(['fast', 'reset']);
    expect(settingsSnap.canMutate).toBe(true);

    // The room composer stays ineligible for that same legacy runtime.
    const unsubComposer = h.controller.subscribe(h.room, undefined, () => {});
    await flush();
    h.response(h.request(), { capabilities: ['model_selection'] });
    await flush();
    await vi.advanceTimersByTimeAsync(12000);
    expect(h.controller.getSnapshot(h.room, undefined).eligible).toBe(false);

    unsubComposer();
    unsubSettings1();
    unsubSettings2();
  });

  it('preserves a room composer draft while Settings discovers and switches runtimes', async () => {
    const h = setup();
    const secondDevice = new Device({
      userId: router,
      deviceId: 'DEVICE2',
      algorithms: ['m.olm.v1.curve25519-aes-sha2'],
      keys: new Map([['curve25519:DEVICE2', 'curve2']]),
    });
    h.devices.get(router)!.set('DEVICE2', secondDevice);

    const unsubComposer = h.controller.subscribe(h.room, undefined, () => {});
    await flush();
    const composerReq = h.request();
    const caps = ['model_selection', 'thread_model_on_root'];
    h.response(composerReq, { capabilities: caps });
    h.response(
      composerReq,
      {
        capabilities: caps,
        models: [{ key: 'alt', display_name: 'Alt', provider: 'openai', id: 'alt-1' }],
      },
      { senderCurve25519KeyBase64: 'curve2' }
    );
    await flush();
    await vi.advanceTimersByTimeAsync(12000);

    const [rt1, rt2] = h.controller.getSnapshot(h.room, undefined).runtimes.map((r) => r.id);
    expect(rt1).toBeTruthy();
    expect(rt2).toBeTruthy();
    h.controller.chooseRuntime(h.room, undefined, rt1!);
    h.controller.selectModel(h.room, undefined, 'fast');
    expect(h.controller.getSnapshot(h.room, undefined).override).toBe('fast');

    // Open Settings and switch Settings to the second runtime.
    const unsubSettings = h.controller.subscribeRoomCatalog(h.room, () => {});
    await flush();
    const settingsReq = h.request();
    h.response(settingsReq, { capabilities: caps });
    h.response(
      settingsReq,
      {
        capabilities: caps,
        models: [{ key: 'alt', display_name: 'Alt', provider: 'openai', id: 'alt-1' }],
      },
      { senderCurve25519KeyBase64: 'curve2' }
    );
    await flush();
    await vi.advanceTimersByTimeAsync(12000);

    h.controller.chooseRoomCatalogRuntime(h.room, rt2!);
    expect(h.controller.getRoomCatalogSnapshot(h.room).runtime?.id).toBe(rt2);
    expect(h.controller.getRoomCatalogSnapshot(h.room).models.map((m) => m.key)).toEqual(['alt']);

    // The room composer's runtime and pending next-thread draft remain intact.
    expect(h.controller.getSnapshot(h.room, undefined).runtime?.id).toBe(rt1);
    expect(h.controller.getSnapshot(h.room, undefined).override).toBe('fast');
    expect(h.controller.takeRootModelDraft(h.room)).toEqual({
      'io.mindroom.thread_model': {
        version: 1,
        runtime_user_id: router,
        runtime_device_id: 'DEVICE',
        model: 'fast',
      },
    });

    unsubSettings();
    unsubComposer();
  });

  it('does not overwrite the cached thread seed when Settings discovers a room catalog', async () => {
    const h = setup();
    const unsubThread = await h.discover({
      models: [{ key: 'seeded', display_name: 'Seeded', provider: 'openai', id: 'seeded-1' }],
      selection: { override: null, inherited: [{ entity: 'helper', model: 'seeded' }] },
    });
    unsubThread();

    // Settings discovers a different catalog; it must not replace the thread seed cache.
    h.devices.get(router)!.set('SECOND', h.device(router, 'SECOND', 'curve2'));
    const unsubSettings = h.controller.subscribeRoomCatalog(h.room, () => {});
    await flush();
    h.response(h.request(), {
      models: [{ key: 'room-only', display_name: 'Room Only', provider: 'openai', id: 'room-1' }],
      selection: { override: null, inherited: [] },
    });
    await flush();
    const during = h.controller.getSnapshot(h.room, '$second');
    expect(during.models.map((m) => m.key)).toEqual(['seeded']);
    await vi.advanceTimersByTimeAsync(12000);
    expect(h.controller.getRoomCatalogSnapshot(h.room).models.map((m) => m.key)).toEqual([
      'room-only',
    ]);

    // A new thread opened before its own discovery answers still sees the original thread seed.
    const nextThreadSnap = h.controller.getSnapshot(h.room, '$next-thread');
    expect(nextThreadSnap.eligible).toBe(true);
    expect(nextThreadSnap.models.map((m) => m.key)).toEqual(['seeded']);

    unsubSettings();
  });

  it('drops the Settings list after a refresh nobody answers, and shows the next answer at once', async () => {
    const h = setup();
    h.devices.get(router)!.set('SECOND', h.device(router, 'SECOND', 'curve2'));
    const snapshot = () => h.controller.getRoomCatalogSnapshot(h.room);
    const unsubSettings = h.controller.subscribeRoomCatalog(h.room, () => {});
    await flush();
    h.response(h.request());
    await vi.advanceTimersByTimeAsync(12000);
    expect(snapshot().canMutate).toBe(true);

    // A model menu opens with the runtime away: the models it had stay, unconfirmed.
    h.controller.refreshRoomCatalog(h.room);
    expect(snapshot()).toMatchObject({ loading: true, canMutate: false });
    expect(snapshot().models.map((m) => m.key)).toEqual(['fast', 'reset']);
    await vi.advanceTimersByTimeAsync(12000);
    expect(snapshot()).toMatchObject({
      loading: false,
      canMutate: false,
      runtimes: [],
      models: [],
    });
    expect(snapshot().runtime).toBeUndefined();

    await vi.advanceTimersByTimeAsync(3000);
    h.response(h.request(), {
      models: [{ key: 'new', display_name: 'New', provider: 'openai', id: 'new-1' }],
    });
    await flush();
    expect(snapshot()).toMatchObject({ loading: true, canMutate: true });
    expect(snapshot().models.map((m) => m.key)).toEqual(['new']);

    unsubSettings();
  });

  it('confirms each runtime of the Settings catalog by its own answer to the opening', async () => {
    const h = setup();
    h.devices.get(router)!.set(
      'DEVICE2',
      new Device({
        userId: router,
        deviceId: 'DEVICE2',
        algorithms: ['m.olm.v1.curve25519-aes-sha2'],
        keys: new Map([['curve25519:DEVICE2', 'curve2']]),
      })
    );
    const snapshot = () => h.controller.getRoomCatalogSnapshot(h.room);
    const keys = () => snapshot().models.map((m) => m.key);
    const second = (request: any, key: string) =>
      h.response(
        request,
        { models: [{ key, display_name: key, provider: 'openai', id: key }] },
        { senderCurve25519KeyBase64: 'curve2' }
      );
    const unsubSettings = h.controller.subscribeRoomCatalog(h.room, () => {});
    await flush();
    h.response(h.request());
    second(h.request(), 'alt');
    await vi.advanceTimersByTimeAsync(12000);
    const [first, other] = snapshot().runtimes.map((r) => r.id);
    h.controller.chooseRoomCatalogRuntime(h.room, first!);
    expect(snapshot().canMutate).toBe(true);

    // The menu opens and the first runtime answers: the second still shows the list it had.
    h.controller.refreshRoomCatalog(h.room);
    await flush();
    h.response(h.request());
    await flush();
    expect(snapshot().canMutate).toBe(true);
    h.controller.chooseRoomCatalogRuntime(h.room, other!);
    expect(keys()).toEqual(['alt']);
    expect(snapshot().canMutate).toBe(false);
    second(h.request(), 'alt-2');
    await flush();
    expect(keys()).toEqual(['alt-2']);
    expect(snapshot().canMutate).toBe(true);

    // An answer that came before its runtime was chosen shows with it, confirmed.
    h.controller.chooseRoomCatalogRuntime(h.room, first!);
    h.controller.refreshRoomCatalog(h.room);
    await flush();
    second(h.request(), 'alt-3');
    await flush();
    expect(keys()).toEqual(['fast', 'reset']);
    expect(snapshot().canMutate).toBe(false);
    h.controller.chooseRoomCatalogRuntime(h.room, other!);
    expect(keys()).toEqual(['alt-3']);
    expect(snapshot().canMutate).toBe(true);

    unsubSettings();
  });

  it('asks anew when a Settings menu opens while an earlier query still collects', async () => {
    const h = setup();
    h.devices.get(router)!.set('SECOND', h.device(router, 'SECOND', 'curve2'));
    const snapshot = () => h.controller.getRoomCatalogSnapshot(h.room);
    const unsubSettings = h.controller.subscribeRoomCatalog(h.room, () => {});
    await flush();
    const earlier = h.request();
    h.response(earlier);
    await flush();
    expect(snapshot()).toMatchObject({ loading: true, canMutate: true });

    h.controller.refreshRoomCatalog(h.room);
    await flush();
    expect(h.request().request_id).not.toBe(earlier.request_id);
    expect(snapshot().canMutate).toBe(false);
    // An answer to the earlier query is from before this opening.
    h.response(earlier);
    await flush();
    expect(snapshot().canMutate).toBe(false);
    h.response(h.request());
    await flush();
    expect(snapshot().canMutate).toBe(true);

    unsubSettings();
  });

  it('keeps a Settings list a refused refresh could not confirm, unconfirmed until the retry', async () => {
    const h = setup();
    const snapshot = () => h.controller.getRoomCatalogSnapshot(h.room);
    const unsubSettings = h.controller.subscribeRoomCatalog(h.room, () => {});
    await flush();
    h.response(h.request());
    await vi.advanceTimersByTimeAsync(12000);
    expect(snapshot().canMutate).toBe(true);

    const busy = Array.from({ length: 8 }, (_, index) =>
      h.controller.subscribe(h.room, '$busy' + index, () => {})
    );
    await flush();
    h.controller.refreshRoomCatalog(h.room);
    expect(snapshot()).toMatchObject({ loading: false, canMutate: false });
    expect(snapshot().error).toBeDefined();
    expect(snapshot().models.map((m) => m.key)).toEqual(['fast', 'reset']);

    busy.forEach((leave) => leave());
    await vi.advanceTimersByTimeAsync(3000);
    expect('thread_id' in h.request()).toBe(false);
    h.response(h.request());
    await flush();
    expect(snapshot().canMutate).toBe(true);

    unsubSettings();
  });
});

describe('ModelController main-room next-thread draft', () => {
  const rootCaps = ['model_selection', 'thread_model_on_root'];
  const reasoningModels = [
    {
      key: 'sonnet',
      display_name: 'Sonnet',
      provider: 'anthropic',
      id: 'claude-sonnet',
      reasoning_levels: ['low', 'medium', 'high'],
      reasoning_default: 'medium',
    },
    { key: 'fast', display_name: 'Quick', provider: 'openai', id: 'model' },
  ];

  const discoverMainRoom = async (
    h: ReturnType<typeof setup>,
    changes: Record<string, unknown> = {}
  ) => {
    const unsubscribe = h.controller.subscribe(h.room, undefined, () => {});
    await flush();
    h.response(h.request(), {
      capabilities: rootCaps,
      models: reasoningModels,
      ...changes,
    });
    await flush();
    await vi.advanceTimersByTimeAsync(12000);
    return unsubscribe;
  };

  it('stays ineligible in main-room scope when runtime lacks thread_model_on_root', async () => {
    const h = setup();
    h.controller.subscribe(h.room, undefined, () => {});
    await flush();
    const req = h.request();
    expect(req.thread_id).toBeUndefined();
    h.response(req, { capabilities: ['model_selection'] });
    await flush();
    expect(h.controller.getSnapshot(h.room, undefined)).toMatchObject({
      eligible: false,
      loading: false,
      canMutate: false,
      override: null,
      error: undefined,
    });
    expect(h.snapshot().models.map((m) => m.key)).toEqual(['fast', 'reset']);
  });

  it('blocks a sibling-backed pick and keeps an own-reply draft when another runtime answers', async () => {
    const h = setup();
    const snapshot = () => h.controller.getSnapshot(h.room, undefined);
    const close = await h.discover({ capabilities: rootCaps, models: reasoningModels });
    close();
    expect(snapshot()).toMatchObject({ eligible: true, canMutate: false });
    h.controller.selectModel(h.room, undefined, 'sonnet', 'high');
    expect(snapshot().override).toBeNull();

    h.devices.get(router)!.set('SECOND', h.device(router, 'SECOND', 'curve2'));
    h.controller.subscribe(h.room, undefined, () => {});
    await flush();
    const ownRequest = h.request();
    h.controller.subscribe(h.room, '$sibling', () => {});
    await flush();
    const siblingRequest = h.request();
    h.response(ownRequest, { capabilities: rootCaps, models: reasoningModels });
    await flush();
    h.controller.selectModel(h.room, undefined, 'sonnet', 'high');
    expect(snapshot()).toMatchObject({ override: 'sonnet', reasoning: 'high' });

    const second = { senderCurve25519KeyBase64: 'curve2' };
    h.response(siblingRequest, { capabilities: rootCaps }, second);
    h.response(ownRequest, { capabilities: rootCaps }, second);
    await flush();
    expect(snapshot()).toMatchObject({ override: 'sonnet', reasoning: 'high' });
    expect(h.controller.takeRootModelDraft(h.room)?.[THREAD_MODEL_KEY]).toMatchObject({
      runtime_device_id: 'DEVICE',
      model: 'sonnet@high',
    });
  });

  it.each(['cached rows', 'own catalog'])(
    'waits for the new-thread composer reply after a sibling refresh (%s)',
    async (source) => {
      const h = setup();
      const snapshot = () => h.controller.getSnapshot(h.room, undefined);
      await h.discover({ capabilities: rootCaps });
      h.controller.subscribe(h.room, undefined, () => {});
      await flush();
      if (source === 'own catalog') {
        h.response(h.request(), { capabilities: rootCaps });
        await flush();
        expect(snapshot().canMutate).toBe(true);
      }
      const { models } = snapshot();
      h.mx.emit(CryptoEvent.DevicesUpdated, [router], false);
      await flush();
      const ownRequest = h.sent.map(modelRequestOf).findLast((request) => !request?.thread_id);
      const siblingRequest = h.sent.map(modelRequestOf).findLast((request) => request?.thread_id);
      h.response(siblingRequest, { capabilities: rootCaps, models: reasoningModels });
      await flush();
      expect(h.snapshot().canMutate).toBe(true);
      expect(snapshot()).toMatchObject({ eligible: true, models, canMutate: false });
      h.response(ownRequest, { capabilities: rootCaps, models: reasoningModels });
      await flush();
      expect(snapshot().models.map((model) => model.key)).toEqual(['sonnet', 'fast']);
      expect(snapshot().canMutate).toBe(true);
    }
  );

  it('sets, updates with reasoning level, clears, and consumes the local draft without sending', async () => {
    const h = setup();
    await discoverMainRoom(h);
    expect(h.controller.getSnapshot(h.room, undefined)).toMatchObject({
      eligible: true,
      canMutate: true,
      override: null,
      reasoning: null,
    });

    h.controller.selectModel(h.room, undefined, 'sonnet', 'high');
    expect(h.send).not.toHaveBeenCalled();
    expect(h.controller.getSnapshot(h.room, undefined)).toMatchObject({
      override: 'sonnet',
      reasoning: 'high',
      pending: false,
    });

    const stamped = h.controller.takeRootModelDraft(h.room);
    expect(stamped).toEqual({
      [THREAD_MODEL_KEY]: {
        version: 1,
        runtime_user_id: router,
        runtime_device_id: 'DEVICE',
        model: 'sonnet@high',
      },
    });
    expect(h.controller.getSnapshot(h.room, undefined)).toMatchObject({
      override: null,
      reasoning: null,
    });
    expect(h.controller.takeRootModelDraft(h.room)).toBeUndefined();

    // Choosing Default clears the draft without sending.
    h.controller.selectModel(h.room, undefined, 'fast');
    expect(h.controller.getSnapshot(h.room, undefined).override).toBe('fast');
    h.controller.resetToRoomDefault(h.room, undefined);
    expect(h.send).not.toHaveBeenCalled();
    expect(h.controller.getSnapshot(h.room, undefined).override).toBeNull();
    expect(h.controller.takeRootModelDraft(h.room)).toBeUndefined();
  });

  it('preserves a valid draft across routine membership events', async () => {
    const h = setup();
    await discoverMainRoom(h);
    h.controller.selectModel(h.room, undefined, 'fast');

    h.member('@bystander:test', 'join');
    const bystander = h.room.getMember('@bystander:test')!;
    h.mx.emit(RoomMemberEvent.Membership, new MatrixEvent({}), bystander, 'leave');
    await flush();

    // Still stamped even if sent before the background re-probe answers.
    expect(h.controller.getSnapshot(h.room, undefined).override).toBe('fast');
    expect(h.controller.takeRootModelDraft(h.room)).toEqual({
      [THREAD_MODEL_KEY]: {
        version: 1,
        runtime_user_id: router,
        runtime_device_id: 'DEVICE',
        model: 'fast',
      },
    });
  });

  it('silently drops the draft and hides the picker when the runtime leaves', async () => {
    const h = setup();
    await discoverMainRoom(h);
    h.controller.selectModel(h.room, undefined, 'fast');

    h.member(router, 'leave');
    const routerMember = h.room.getMember(router)!;
    h.mx.emit(RoomMemberEvent.Membership, new MatrixEvent({}), routerMember, 'join');
    await flush();

    expect(h.controller.getSnapshot(h.room, undefined)).toMatchObject({
      eligible: false,
      override: null,
      reasoning: null,
    });
    expect(h.controller.takeRootModelDraft(h.room)).toBeUndefined();
  });

  it('silently drops the draft and hides the picker when thread_model_on_root disappears', async () => {
    const h = setup();
    await discoverMainRoom(h);
    h.controller.selectModel(h.room, undefined, 'fast');

    h.controller.refresh(h.room, undefined);
    await flush();
    h.response(h.request(), { capabilities: ['model_selection'] });
    await flush();
    await vi.advanceTimersByTimeAsync(12000);

    expect(h.controller.getSnapshot(h.room, undefined)).toMatchObject({
      eligible: false,
      override: null,
      reasoning: null,
    });
    expect(h.controller.takeRootModelDraft(h.room)).toBeUndefined();
  });

  it('keeps the draft through a completed routine-membership refresh when the same runtime answers', async () => {
    const h = setup();
    await discoverMainRoom(h);
    h.controller.selectModel(h.room, undefined, 'sonnet', 'high');

    h.member('@bystander:test', 'join');
    h.mx.emit(
      RoomMemberEvent.Membership,
      new MatrixEvent({}),
      h.room.getMember('@bystander:test')!,
      'leave'
    );
    await flush();
    h.response(h.request(), { capabilities: rootCaps, models: reasoningModels }, {}, router);
    await flush();
    await vi.advanceTimersByTimeAsync(12000);

    expect(h.controller.getSnapshot(h.room, undefined)).toMatchObject({
      eligible: true,
      canMutate: true,
      override: 'sonnet',
      reasoning: 'high',
    });
    expect(h.controller.takeRootModelDraft(h.room)).toEqual({
      [THREAD_MODEL_KEY]: {
        version: 1,
        runtime_user_id: router,
        runtime_device_id: 'DEVICE',
        model: 'sonnet@high',
      },
    });
  });

  it('drops the draft silently when another runtime becomes the shown catalog poster', async () => {
    const h = setup();
    await discoverMainRoom(h);
    h.controller.selectModel(h.room, undefined, 'sonnet', 'high');

    const alpha = '@mindroom_alpha:test';
    h.member(alpha, 'join');
    h.devices.set(alpha, new Map([['DEV_A', h.device(alpha, 'DEV_A', 'curve-a')]]));
    h.mx.emit(RoomMemberEvent.Membership, new MatrixEvent({}), h.room.getMember(alpha)!, 'leave');
    await flush();

    // Only A answers the refresh; picker switches to A and must never show B's draft against A.
    h.response(
      h.request(),
      { capabilities: rootCaps, models: reasoningModels },
      { senderCurve25519KeyBase64: 'curve-a' },
      alpha
    );
    await flush();
    await vi.advanceTimersByTimeAsync(12000);

    const snap = h.controller.getSnapshot(h.room, undefined);
    expect(snap).toMatchObject({
      eligible: true,
      canMutate: true,
      override: null,
      reasoning: null,
    });
    expect(snap.runtime?.userId).toBe(alpha);
    expect(h.controller.takeRootModelDraft(h.room)).toBeUndefined();
  });

  it('drops the draft silently on a device change or when another device of the same user answers', async () => {
    const h = setup();
    await discoverMainRoom(h);
    h.controller.selectModel(h.room, undefined, 'sonnet', 'high');

    // A device update for the draft runtime drops the draft immediately.
    h.devices.set(router, new Map([['DEV_NEW', h.device(router, 'DEV_NEW', 'curve-new')]]));
    h.mx.emit(CryptoEvent.DevicesUpdated, [router], false);
    await flush();

    expect(h.controller.getSnapshot(h.room, undefined)).toMatchObject({
      override: null,
      reasoning: null,
    });
    expect(h.controller.takeRootModelDraft(h.room)).toBeUndefined();

    // Even without DevicesUpdated, a refresh answered by a different device of the same user drops it.
    h.response(
      h.request(),
      { capabilities: rootCaps, models: reasoningModels },
      { senderCurve25519KeyBase64: 'curve-new' },
      router
    );
    await flush();
    await vi.advanceTimersByTimeAsync(12000);
    h.controller.selectModel(h.room, undefined, 'fast');

    h.devices.set(router, new Map([['DEV_THIRD', h.device(router, 'DEV_THIRD', 'curve-third')]]));
    h.controller.refresh(h.room, undefined);
    await flush();
    h.response(
      h.request(),
      { capabilities: rootCaps, models: reasoningModels },
      { senderCurve25519KeyBase64: 'curve-third' },
      router
    );
    await flush();
    await vi.advanceTimersByTimeAsync(12000);

    const snap = h.controller.getSnapshot(h.room, undefined);
    expect(snap.runtime?.deviceId).toBe('DEV_THIRD');
    expect(snap.override).toBeNull();
    expect(h.controller.takeRootModelDraft(h.room)).toBeUndefined();
  });

  it('drops the draft immediately if its exact runtime answers without thread_model_on_root after invalidation', async () => {
    const h = setup();
    await discoverMainRoom(h);
    h.devices.get(router)!.set('SECOND', h.device(router, 'SECOND', 'curve2'));
    h.controller.selectModel(h.room, undefined, 'fast');

    h.member('@bystander:test', 'join');
    h.mx.emit(
      RoomMemberEvent.Membership,
      new MatrixEvent({}),
      h.room.getMember('@bystander:test')!,
      'leave'
    );
    await flush();
    h.response(h.request(), { capabilities: ['model_selection'] }, {}, router);
    await flush();

    expect(h.controller.getSnapshot(h.room, undefined).override).toBeNull();
    expect(h.controller.takeRootModelDraft(h.room)).toBeUndefined();
  });

  it('drops the draft when the same runtime removes the picked model or level on refresh', async () => {
    const h = setup();
    await discoverMainRoom(h);
    h.controller.selectModel(h.room, undefined, 'sonnet', 'high');

    h.controller.refresh(h.room, undefined);
    await flush();
    h.response(
      h.request(),
      {
        capabilities: rootCaps,
        models: [{ key: 'fast', display_name: 'Quick', provider: 'openai', id: 'model' }],
      },
      {},
      router
    );
    await flush();
    await vi.advanceTimersByTimeAsync(12000);

    expect(h.controller.getSnapshot(h.room, undefined)).toMatchObject({
      eligible: true,
      override: null,
      reasoning: null,
    });
    expect(h.controller.takeRootModelDraft(h.room)).toBeUndefined();
  });

  it('keeps the draft when DevicesUpdated fires only for another runtime', async () => {
    const h = setup();
    const alpha = '@mindroom_alpha:test';
    h.member(alpha, 'join');
    h.devices.set(alpha, new Map([['DEV_A', h.device(alpha, 'DEV_A', 'curve-a')]]));

    h.controller.subscribe(h.room, undefined, () => {});
    await flush();
    const req = h.request();
    h.response(req, { capabilities: rootCaps, models: reasoningModels }, {}, router);
    h.response(
      req,
      { capabilities: rootCaps, models: reasoningModels },
      { senderCurve25519KeyBase64: 'curve-a' },
      alpha
    );
    await flush();
    await vi.advanceTimersByTimeAsync(12000);

    const routerRuntime = h.controller
      .getSnapshot(h.room, undefined)
      .runtimes.find((r) => r.userId === router)!;
    h.controller.chooseRuntime(h.room, undefined, routerRuntime.id);
    h.controller.selectModel(h.room, undefined, 'sonnet', 'high');

    h.mx.emit(CryptoEvent.DevicesUpdated, [alpha], false);
    await flush();

    expect(h.controller.getSnapshot(h.room, undefined)).toMatchObject({
      override: 'sonnet',
      reasoning: 'high',
    });
    expect(h.controller.takeRootModelDraft(h.room)).toEqual({
      [THREAD_MODEL_KEY]: {
        version: 1,
        runtime_user_id: router,
        runtime_device_id: 'DEVICE',
        model: 'sonnet@high',
      },
    });
  });

  it('drops the draft when its runtime replies with empty capabilities lacking model_selection', async () => {
    const h = setup();
    await discoverMainRoom(h);
    h.controller.selectModel(h.room, undefined, 'fast');

    h.controller.refresh(h.room, undefined);
    await flush();
    h.response(h.request(), { capabilities: [] }, {}, router);
    await flush();

    expect(h.controller.getSnapshot(h.room, undefined)).toMatchObject({
      eligible: false,
      loading: true,
      override: null,
      reasoning: null,
    });
    expect(h.controller.takeRootModelDraft(h.room)).toBeUndefined();
  });

  it('pins the shown runtime when picking before a second runtime answers discovery', async () => {
    const h = setup();
    const alpha = '@mindroom_alpha:test';
    h.member(alpha, 'join');
    h.devices.set(alpha, new Map([['DEV_A', h.device(alpha, 'DEV_A', 'curve-a')]]));

    h.controller.subscribe(h.room, undefined, () => {});
    await flush();
    const req = h.request();
    h.response(req, { capabilities: rootCaps, models: reasoningModels }, {}, router);
    await flush();
    h.controller.selectModel(h.room, undefined, 'sonnet', 'high');

    // Second runtime answers later in the same discovery window.
    h.response(
      req,
      { capabilities: rootCaps, models: reasoningModels },
      { senderCurve25519KeyBase64: 'curve-a' },
      alpha
    );
    await flush();
    await vi.advanceTimersByTimeAsync(12000);

    const snap = h.controller.getSnapshot(h.room, undefined);
    expect(snap.runtime?.userId).toBe(router);
    expect(snap).toMatchObject({ override: 'sonnet', reasoning: 'high' });
    expect(h.controller.takeRootModelDraft(h.room)).toEqual({
      [THREAD_MODEL_KEY]: {
        version: 1,
        runtime_user_id: router,
        runtime_device_id: 'DEVICE',
        model: 'sonnet@high',
      },
    });
  });

  it('clears stale chosenRuntimeId on fallback so the new sole runtime answers immediately', async () => {
    const h = setup();
    await discoverMainRoom(h);
    h.controller.selectModel(h.room, undefined, 'fast');

    // Alpha becomes sole poster; fallback switches shown runtime to alpha.
    const alpha = '@mindroom_alpha:test';
    h.member(alpha, 'join');
    h.devices.set(alpha, new Map([['DEV_A', h.device(alpha, 'DEV_A', 'curve-a')]]));
    h.mx.emit(RoomMemberEvent.Membership, new MatrixEvent({}), h.room.getMember(alpha)!, 'leave');
    await flush();
    h.response(
      h.request(),
      { capabilities: rootCaps, models: reasoningModels },
      { senderCurve25519KeyBase64: 'curve-a' },
      alpha
    );
    await flush();
    await vi.advanceTimersByTimeAsync(12000);
    expect(h.controller.getSnapshot(h.room, undefined).runtime?.userId).toBe(alpha);

    // Next refresh after membership invalidation accepts alpha immediately before the 12s window ends.
    h.member('@bystander:test', 'join');
    h.mx.emit(
      RoomMemberEvent.Membership,
      new MatrixEvent({}),
      h.room.getMember('@bystander:test')!,
      'leave'
    );
    await flush();
    h.response(
      h.request(),
      { capabilities: rootCaps, models: reasoningModels },
      { senderCurve25519KeyBase64: 'curve-a' },
      alpha
    );
    await flush();
    expect(h.controller.getSnapshot(h.room, undefined).canMutate).toBe(true);
  });

  it('keeps the room draft when the runtime withdraws model_selection but keeps thread_model_on_root', async () => {
    const h = setup();
    await discoverMainRoom(h);
    h.controller.selectModel(h.room, undefined, 'sonnet', 'high');

    h.controller.refresh(h.room, undefined);
    await flush();
    h.response(
      h.request(),
      { capabilities: ['thread_model_on_root'], models: reasoningModels },
      {},
      router
    );
    await flush();
    await vi.advanceTimersByTimeAsync(12000);

    expect(h.controller.getSnapshot(h.room, undefined)).toMatchObject({
      eligible: true,
      canMutate: true,
      override: 'sonnet',
      reasoning: 'high',
    });
    expect(h.controller.takeRootModelDraft(h.room)).toEqual({
      [THREAD_MODEL_KEY]: {
        version: 1,
        runtime_user_id: router,
        runtime_device_id: 'DEVICE',
        model: 'sonnet@high',
      },
    });
  });

  it('does not seed existing threads from a room-scope reply lacking model_selection', async () => {
    const h = setup();
    await discoverMainRoom(h, { capabilities: ['thread_model_on_root'] });
    expect(h.controller.getSnapshot(h.room, undefined).eligible).toBe(true);

    // A root-only runtime must not enter the shared room cache for existing threads.
    expect(h.controller.getSnapshot(h.room, '$existing-thread')).toMatchObject({
      eligible: false,
      runtimes: [],
      models: [],
    });
  });

  it.each(['root-only composer', 'room settings'])(
    'keeps chosen rows during a signed-device scan in the %s until a surviving runtime replies',
    async (surface) => {
      const h = setup();
      const settings = surface === 'room settings';
      const snapshot = () =>
        settings
          ? h.controller.getRoomCatalogSnapshot(h.room)
          : h.controller.getSnapshot(h.room, undefined);
      const survivingModels = [
        { key: 'fern', display_name: 'Fern', provider: 'local', id: 'fern' },
      ];
      const second = { senderCurve25519KeyBase64: 'curve2' };
      const capabilities = ['thread_model_on_root'];
      h.devices.get(router)!.set('SECOND', h.device(router, 'SECOND', 'curve2'));
      if (settings) h.controller.subscribeRoomCatalog(h.room, () => {});
      else h.controller.subscribe(h.room, undefined, () => {});
      await flush();
      const request = h.request();
      h.response(request, { capabilities });
      h.response(request, { capabilities, models: survivingModels }, second);
      await flush();
      expect(snapshot().runtimes).toHaveLength(2);
      const chosen = snapshot().runtimes.find(({ deviceId }) => deviceId === 'DEVICE')!;
      if (settings) h.controller.chooseRoomCatalogRuntime(h.room, chosen.id);
      else h.controller.chooseRuntime(h.room, undefined, chosen.id);
      expect(snapshot().canMutate).toBe(true);
      const { models } = snapshot();

      h.devices.get(router)!.delete('DEVICE');
      h.mx.emit(CryptoEvent.DevicesUpdated, [router], false);
      const retained = { eligible: true, runtime: chosen, models, canMutate: false };
      expect(snapshot()).toMatchObject(retained);
      await flush();
      expect(snapshot()).toMatchObject(retained);
      h.response(h.request(), { capabilities, models: survivingModels }, second);
      await flush();
      expect(snapshot()).toMatchObject({
        eligible: true,
        runtime: { deviceId: 'SECOND' },
        models: survivingModels,
        canMutate: true,
      });
    }
  );

  it('does not reset an existing thread chosenRuntimeId when a refresh falls back to another runtime', async () => {
    const h = setup();
    const alpha = '@mindroom_alpha:test';
    h.member(alpha, 'join');
    h.devices.set(alpha, new Map([['DEV_A', h.device(alpha, 'DEV_A', 'curve-a')]]));

    h.controller.subscribe(h.room, '$root', () => {});
    await flush();
    const req1 = h.request();
    h.response(req1, {}, {}, router);
    h.response(req1, {}, { senderCurve25519KeyBase64: 'curve-a' }, alpha);
    await flush();
    await vi.advanceTimersByTimeAsync(12000);

    const routerRuntime = h.snapshot('$root').runtimes.find((r) => r.userId === router)!;
    h.controller.chooseRuntime(h.room, '$root', routerRuntime.id);
    expect(h.snapshot('$root').runtime?.userId).toBe(router);

    // Refresh 2: only alpha answers, so the thread falls back temporarily to alpha.
    h.controller.refresh(h.room, '$root');
    await flush();
    h.response(h.request(), {}, { senderCurve25519KeyBase64: 'curve-a' }, alpha);
    await flush();
    await vi.advanceTimersByTimeAsync(12000);
    expect(h.snapshot('$root').runtime?.userId).toBe(alpha);

    // Refresh 3: both answer again; the thread must still remember its explicit choice (router).
    h.controller.refresh(h.room, '$root');
    await flush();
    const req3 = h.request();
    h.response(req3, {}, {}, router);
    h.response(req3, {}, { senderCurve25519KeyBase64: 'curve-a' }, alpha);
    await flush();
    await vi.advanceTimersByTimeAsync(12000);
    expect(h.snapshot('$root').runtime?.userId).toBe(router);
  });

  it('isolates drafts per account and clears on dispose', async () => {
    const h1 = setup(false, '@alice:test');
    const h2 = setup(false, '@bob:test');
    await discoverMainRoom(h1);
    h1.controller.selectModel(h1.room, undefined, 'fast');

    expect(h2.controller.getSnapshot(h2.room, undefined).override).toBeNull();
    expect(h2.controller.takeRootModelDraft(h2.room)).toBeUndefined();

    h1.controller.dispose();
    expect(h1.controller.takeRootModelDraft(h1.room)).toBeUndefined();
  });

  it('restores a consumed next-thread root model draft without clobbering a newer pick', async () => {
    const h = setup();
    await discoverMainRoom(h);
    h.controller.selectModel(h.room, undefined, 'sonnet', 'high');
    const taken = h.controller.takeRootModelDraft(h.room)!;
    expect(taken).toBeDefined();
    expect(h.controller.getSnapshot(h.room, undefined).override).toBeNull();

    // Restores model and reasoning level when no newer choice exists.
    h.controller.restoreRootModelDraft(h.room, taken);
    expect(h.controller.getSnapshot(h.room, undefined)).toMatchObject({
      override: 'sonnet',
      reasoning: 'high',
    });

    // Does not clobber a newer pick made after consumption.
    const takenAgain = h.controller.takeRootModelDraft(h.room)!;
    h.controller.selectModel(h.room, undefined, 'fast');
    h.controller.restoreRootModelDraft(h.room, takenAgain);
    expect(h.controller.getSnapshot(h.room, undefined)).toMatchObject({
      override: 'fast',
      reasoning: null,
    });
  });
});
