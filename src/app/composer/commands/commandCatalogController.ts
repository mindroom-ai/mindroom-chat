import {
  ClientEvent,
  EventType,
  MatrixEventEvent,
  RelationType,
  RoomEvent,
  RoomMemberEvent,
  SyncState,
  type MatrixClient,
  type MatrixEvent,
  type Room,
  type RoomMember,
} from 'matrix-js-sdk';
import { CryptoEvent } from 'matrix-js-sdk/lib/crypto-api';
import type { ReceivedToDeviceMessage } from 'matrix-js-sdk/lib/sync-accumulator';
import { isRecord } from '../../lib/isRecord';
import { matchesEnum } from '../../lib/matchesEnum';
import { randomUuid } from '../../lib/randomUuid';
import { isClientClosed, onClientClose } from '../../matrix/client/closeClient';
import { isMindroomAgentUserIdForViewer } from '../../matrix/protocol/agentIdentity';
import {
  isCurrentModelRuntime,
  joinedModelCandidates,
  signedModelDevices,
  type ModelRuntime,
} from '../../matrix/runtimeDeviceTrust';
import { sendEncryptedToDeviceRequest } from '../../matrix/runtimeToDeviceTransport';
import { LEGACY_MINDROOM_COMMANDS, type AgentCommandItem } from './agentCommands';
import {
  COMMAND_CATALOG_REQUEST,
  COMMAND_CATALOG_RESPONSE,
  commandCatalogRequest,
  parseCommandCatalogResponse,
} from './commandCatalogProtocol';
import { loadCommandCatalogStorage, type RuntimeCommandCatalog } from './commandCatalogStorage';

const TTL = 60_000;
const QUERY_TIMEOUT = 12_000;
const RELOAD_REPLY_FALLBACK = 5_000;

type Query = {
  id: string;
  abort: AbortController;
  timer: ReturnType<typeof setTimeout>;
  devices?: ModelRuntime[];
  responses: Map<string, RuntimeCommandCatalog>;
};
type WatchedRoom = {
  room: Room;
  commands: readonly AgentCommandItem[];
  listeners: Set<() => void>;
  lastRefresh: number;
  query?: Query;
  reload?: {
    command: MatrixEvent;
    timer: ReturnType<typeof setTimeout>;
    replied?: true;
  };
};

const repliesTo = (content: Record<string, unknown>, eventId: string | undefined): boolean => {
  const relation = content['m.relates_to'];
  if (!eventId || !isRecord(relation) || relation.is_falling_back === true) return false;
  // MindRoom sends an unquoted reply outside threads, and a standard reply inside threads.
  const reply = relation['m.in_reply_to'] ?? relation['io.mindroom.in_reply_to'];
  return isRecord(reply) && reply.event_id === eventId;
};

const merge = (catalogs: RuntimeCommandCatalog[]): readonly AgentCommandItem[] => {
  if (!catalogs.length) return LEGACY_MINDROOM_COMMANDS;
  const commands = new Map<string, AgentCommandItem>();
  // Stable runtime order, regardless of reply order. The first entry supplies display text.
  for (const { commands: entries } of [...catalogs].sort((a, b) =>
    a.runtimeId < b.runtimeId ? -1 : a.runtimeId === b.runtimeId ? 0 : 1
  )) {
    for (const entry of entries) {
      const previous = commands.get(entry.name);
      commands.set(
        entry.name,
        previous
          ? {
              ...previous,
              builtin: previous.builtin || entry.builtin,
              aliases: [...new Set([...(previous.aliases ?? []), ...(entry.aliases ?? [])])],
            }
          : entry
      );
    }
  }
  return [...commands.values()];
};

class CommandCatalogController {
  private readonly userId: string | null;
  private readonly cache: ReturnType<typeof loadCommandCatalogStorage>;
  private readonly watched = new Map<string, WatchedRoom>();
  private unhookClose?: () => void;
  private refreshTimer?: ReturnType<typeof setTimeout>;
  private disposed = false;

  constructor(private readonly mx: MatrixClient) {
    this.userId = mx.getUserId();
    this.cache = loadCommandCatalogStorage(this.userId);
  }

  private active = () => !this.disposed && this.userId === this.mx.getUserId();

  private joinedCatalogs(room: Room) {
    const catalogs = this.cache.rooms.get(room.roomId);
    if (!catalogs?.length || !this.active()) return [];
    const candidates = joinedModelCandidates(this.mx, room);
    return catalogs.filter(({ userId }) => candidates.includes(userId));
  }

  seed = (room: Room) => merge(this.joinedCatalogs(room));
  snapshot = (room: Room) =>
    this.disposed ? LEGACY_MINDROOM_COMMANDS : this.watched.get(room.roomId)?.commands;

  subscribe(room: Room, listener: () => void): () => void {
    if (!this.active() || isClientClosed(this.mx) || this.mx.getSyncState() === SyncState.Stopped)
      return () => undefined;
    if (!this.unhookClose) {
      this.unhookClose = onClientClose(this.mx, this.dispose);
      this.mx.on(ClientEvent.ReceivedToDeviceMessage, this.onResponse);
      this.mx.on(ClientEvent.Sync, this.onSync);
      this.mx.on(RoomMemberEvent.Membership, this.onMembership);
      this.mx.on(CryptoEvent.DevicesUpdated, this.onDevices);
      this.mx.on(ClientEvent.Event, this.onMessage);
      this.mx.on(MatrixEventEvent.Decrypted, this.onMessage);
      this.mx.on(RoomEvent.LocalEchoUpdated, this.onMessage);
      window.addEventListener('focus', this.refreshWatched);
      document.addEventListener('visibilitychange', this.refreshWatched);
    }
    let state = this.watched.get(room.roomId);
    if (!state) {
      const catalogs = this.joinedCatalogs(room);
      state = {
        room,
        commands: merge(catalogs),
        listeners: new Set(),
        lastRefresh: catalogs.length
          ? Math.min(...catalogs.map(({ updatedAt }) => updatedAt))
          : -Infinity,
      };
      this.watched.set(room.roomId, state);
      this.refresh(room);
      this.scheduleRefresh();
    }
    state.listeners.add(listener);
    return () => {
      state.listeners.delete(listener);
      if (state.listeners.size || this.watched.get(room.roomId) !== state) return;
      this.stopQuery(state);
      clearTimeout(state.reload?.timer);
      this.watched.delete(room.roomId);
      this.scheduleRefresh();
    };
  }

  private publish(state: WatchedRoom) {
    state.commands = this.seed(state.room);
    state.listeners.forEach((listener) => listener());
  }

  private save(state: WatchedRoom, catalogs: RuntimeCommandCatalog[]) {
    this.cache.save(state.room.roomId, catalogs);
    this.publish(state);
  }

  private finishQuery(state: WatchedRoom, query: Query) {
    this.stopQuery(state);
    // An offline probe proves nothing about which verified devices still serve the room.
    if (query.responses.size) this.save(state, [...query.responses.values()]);
  }

  private stopQuery(state: WatchedRoom) {
    const query = state.query;
    state.query = undefined;
    clearTimeout(query?.timer);
    query?.abort.abort();
  }

  refresh(room: Room, { force = false }: { force?: boolean } = {}): void {
    const state = this.watched.get(room.roomId);
    if (!state || !this.active() || !this.mx.getCrypto()) return;
    if (!force && (state.query || Date.now() - state.lastRefresh < TTL)) return;
    this.stopQuery(state);
    state.lastRefresh = Date.now();
    const query: Query = {
      id: randomUuid(),
      abort: new AbortController(),
      responses: new Map(),
      timer: setTimeout(() => this.finishQuery(state, query), QUERY_TIMEOUT),
    };
    state.query = query;
    void this.request(state, query).catch(() => {
      if (state.query === query) this.finishQuery(state, query);
    });
  }

  private async request(state: WatchedRoom, query: Query) {
    const { room } = state;
    if (!room.membersLoaded()) {
      await room.loadMembersIfNeeded();
      if (!this.active() || state.query !== query) return;
      this.publish(state);
    }
    const devices = await signedModelDevices(this.mx, joinedModelCandidates(this.mx, room));
    if (!this.active() || state.query !== query) return;
    const candidates = joinedModelCandidates(this.mx, room);
    query.devices = devices.filter(({ userId }) => candidates.includes(userId));
    const cached = this.cache.rooms.get(room.roomId);
    if (cached) {
      const signedIds = new Set(query.devices.map(({ id }) => id));
      const kept = cached.filter(({ runtimeId }) => signedIds.has(runtimeId));
      if (kept.length !== cached.length) this.save(state, kept);
    }
    if (!query.devices.length) return this.stopQuery(state);
    await sendEncryptedToDeviceRequest(
      this.mx,
      COMMAND_CATALOG_REQUEST,
      query.devices,
      commandCatalogRequest(query.id, room.roomId),
      query.abort.signal,
      (id) => query.responses.has(id)
    );
  }

  private onResponse = ({ message, encryptionInfo }: ReceivedToDeviceMessage): void => {
    if (
      !this.active() ||
      message.type !== COMMAND_CATALOG_RESPONSE ||
      !encryptionInfo ||
      encryptionInfo.sender !== message.sender
    )
      return;
    const response = parseCommandCatalogResponse(message.content);
    const state = response && this.watched.get(response.room_id);
    const query = state?.query;
    if (!response || !state || !query || response.request_id !== query.id) return;
    const runtime = query.devices?.find(
      (d) =>
        d.userId === message.sender &&
        d.deviceId === encryptionInfo.senderDevice &&
        d.curveKey === encryptionInfo.senderCurve25519KeyBase64
    );
    const joined = () => {
      const room = this.mx.getRoom(response.room_id);
      return !!room && !!runtime && joinedModelCandidates(this.mx, room).includes(runtime.userId);
    };
    if (!runtime || query.responses.has(runtime.id) || !joined()) return;
    void isCurrentModelRuntime(this.mx, runtime)
      .then((current) => {
        if (
          !current ||
          !this.active() ||
          state.query !== query ||
          query.responses.has(runtime.id) ||
          !joined()
        )
          return;
        const { id: runtimeId, userId, deviceId, curveKey } = runtime;
        const { revision, commands } = response;
        query.responses.set(runtimeId, {
          runtimeId,
          userId,
          deviceId,
          curveKey,
          revision,
          commands,
          updatedAt: Date.now(),
        });
        if (query.responses.size === query.devices?.length) {
          this.finishQuery(state, query);
        } else {
          const cached = this.joinedCatalogs(state.room).filter(
            ({ runtimeId: id }) => !query.responses.has(id)
          );
          this.save(state, [...cached, ...query.responses.values()]);
        }
      })
      .catch(() => undefined);
  };

  private onMessage = (event: MatrixEvent): void => {
    const roomId = event.getRoomId();
    const state = roomId ? this.watched.get(roomId) : undefined;
    const sender = event.getSender();
    if (
      !state ||
      !sender ||
      !this.active() ||
      event.status ||
      !matchesEnum(event.getType(), EventType.RoomMessage) ||
      event.isRedacted() ||
      event.getRelation()?.rel_type === RelationType.Replace ||
      state.room.getMember(sender)?.membership !== 'join'
    )
      return;
    const { room, reload } = state;
    const content = event.getOriginalContent<Record<string, unknown>>();
    const { msgtype, body } = content;
    if (
      msgtype === 'm.text' &&
      typeof body === 'string' &&
      /^[!/]reload[-_]plugins$/i.test(body.trim())
    ) {
      // Sync, decryption and the confirmed local echo can all report the same command.
      const eventId = event.getId();
      if (!eventId || eventId === reload?.command.getId() || event.getLocalAge() >= TTL) return;
      clearTimeout(reload?.timer);
      state.reload = {
        command: event,
        timer: setTimeout(() => this.refresh(room, { force: true }), RELOAD_REPLY_FALLBACK),
      };
    } else if (
      reload &&
      !reload.replied &&
      reload.command.getLocalAge() < TTL &&
      isMindroomAgentUserIdForViewer(sender, this.userId) &&
      repliesTo(content, reload.command.getId())
    ) {
      // The backend publishes before it replies. Still accept a reply after the fallback probe.
      reload.replied = true;
      clearTimeout(reload.timer);
      this.refresh(room, { force: true });
    }
  };

  private onDevices = (users: string[]) => {
    this.watched.forEach(({ room }) => {
      if (joinedModelCandidates(this.mx, room).some((id) => users.includes(id))) {
        this.refresh(room, { force: true });
      }
    });
  };

  private onMembership = (_event: unknown, { roomId, userId, membership }: RoomMember) => {
    if (
      !this.active() ||
      (userId !== this.userId && !isMindroomAgentUserIdForViewer(userId, this.userId))
    )
      return;
    const catalogs = this.cache.rooms.get(roomId);
    if (catalogs && membership !== 'join') {
      const kept = catalogs.filter((c) => userId !== this.userId && c.userId !== userId);
      if (kept.length !== catalogs.length) this.cache.save(roomId, kept);
    }
    const state = this.watched.get(roomId);
    if (state) {
      this.publish(state);
      if (state.room.membersLoaded()) this.refresh(state.room, { force: true });
    }
  };

  private scheduleRefresh() {
    clearTimeout(this.refreshTimer);
    if (this.disposed || !this.watched.size || document.visibilityState !== 'visible') return;
    const now = Date.now();
    let next = TTL;
    for (const { lastRefresh } of this.watched.values()) {
      const remaining = TTL - (now - lastRefresh);
      // A room that could not probe (e.g. crypto isn't ready) tries again on the next check.
      if (remaining > 0) next = Math.min(next, remaining);
    }
    this.refreshTimer = setTimeout(this.refreshWatched, next);
  }

  private refreshWatched = () => {
    if (document.visibilityState === 'visible') {
      this.watched.forEach(({ room }) => this.refresh(room));
    }
    this.scheduleRefresh();
  };
  private onSync = (state: SyncState, previous: SyncState | null) => {
    if (state === SyncState.Stopped) this.dispose();
    else if (state === SyncState.Prepared || (state === SyncState.Syncing && previous !== state)) {
      this.refreshWatched();
    }
  };

  private dispose = () => {
    this.disposed = true;
    this.unhookClose?.();
    this.mx.removeListener(ClientEvent.ReceivedToDeviceMessage, this.onResponse);
    this.mx.removeListener(ClientEvent.Sync, this.onSync);
    this.mx.removeListener(RoomMemberEvent.Membership, this.onMembership);
    window.removeEventListener('focus', this.refreshWatched);
    this.mx.removeListener(CryptoEvent.DevicesUpdated, this.onDevices);
    this.mx.removeListener(ClientEvent.Event, this.onMessage);
    this.mx.removeListener(MatrixEventEvent.Decrypted, this.onMessage);
    this.mx.removeListener(RoomEvent.LocalEchoUpdated, this.onMessage);
    document.removeEventListener('visibilitychange', this.refreshWatched);
    clearTimeout(this.refreshTimer);
    this.watched.forEach((view) => {
      this.stopQuery(view);
      clearTimeout(view.reload?.timer);
      this.publish(view);
    });
    this.watched.clear();
    this.cache.rooms.clear();
  };
}

const controllers = new WeakMap<MatrixClient, CommandCatalogController>();
export const getCommandCatalogController = (mx: MatrixClient) => {
  let controller = controllers.get(mx);
  if (!controller) controllers.set(mx, (controller = new CommandCatalogController(mx)));
  return controller;
};

export const refreshRoomCommands = (mx: MatrixClient, room: Room) =>
  controllers.get(mx)?.refresh(room);
