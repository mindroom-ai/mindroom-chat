import {
  ClientEvent,
  RoomMemberEvent,
  SyncState,
  type MatrixClient,
  type Room,
  type RoomMember,
} from 'matrix-js-sdk';
import type { ReceivedToDeviceMessage } from 'matrix-js-sdk/lib/sync-accumulator';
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
const RELOAD_DELAY = 2_000;

type Query = {
  id: string;
  abort: AbortController;
  timer: ReturnType<typeof setTimeout>;
  devices?: ModelRuntime[];
  answered: Set<string>;
};
type WatchedRoom = {
  room: Room;
  commands: readonly AgentCommandItem[];
  listeners: Set<() => void>;
  lastRefresh: number;
  query?: Query;
  reloadTimer?: ReturnType<typeof setTimeout>;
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
      window.addEventListener('focus', this.refreshWatched);
      document.addEventListener('visibilitychange', this.onVisibility);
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
      // A second subscriber (including the bang menu opening on a keystroke) does not probe.
      this.refresh(room);
    }
    state.listeners.add(listener);
    return () => {
      state.listeners.delete(listener);
      if (state.listeners.size || this.watched.get(room.roomId) !== state) return;
      this.stopQuery(state);
      clearTimeout(state.reloadTimer);
      this.watched.delete(room.roomId);
    };
  }

  private publish(state: WatchedRoom) {
    state.commands = this.seed(state.room);
    state.listeners.forEach((listener) => listener());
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
      answered: new Set(),
      timer: globalThis.setTimeout(() => this.stopQuery(state), QUERY_TIMEOUT),
    };
    state.query = query;
    void this.request(state, query).catch(() => {
      if (state.query === query) this.stopQuery(state);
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
    if (!query.devices.length) return this.stopQuery(state);
    await sendEncryptedToDeviceRequest(
      this.mx,
      COMMAND_CATALOG_REQUEST,
      query.devices,
      commandCatalogRequest(query.id, room.roomId),
      query.abort.signal,
      (id) => query.answered.has(id)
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
    if (!runtime || query.answered.has(runtime.id) || !joined()) return;
    void isCurrentModelRuntime(this.mx, runtime)
      .then((current) => {
        if (
          !current ||
          !this.active() ||
          state.query !== query ||
          query.answered.has(runtime.id) ||
          !joined()
        )
          return;
        query.answered.add(runtime.id);
        const { id: runtimeId, userId, deviceId, curveKey } = runtime;
        const catalogs = this.joinedCatalogs(state.room).filter(
          (c) => c.userId !== userId || c.deviceId !== deviceId
        );
        const { revision, commands } = response;
        catalogs.push({
          runtimeId,
          userId,
          deviceId,
          curveKey,
          revision,
          commands,
          updatedAt: Date.now(),
        });
        this.cache.save(response.room_id, catalogs);
        this.publish(state);
        if (query.devices?.every(({ id }) => query.answered.has(id))) this.stopQuery(state);
      })
      .catch(() => undefined);
  };

  queueReloadRefresh(room: Room): void {
    const state = this.watched.get(room.roomId);
    if (!state || !this.active()) return;
    clearTimeout(state.reloadTimer);
    state.reloadTimer = setTimeout(() => this.refresh(room, { force: true }), RELOAD_DELAY);
  }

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

  private refreshWatched = () => this.watched.forEach(({ room }) => this.refresh(room));
  private onVisibility = () => {
    if (document.visibilityState === 'visible') this.refreshWatched();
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
    document.removeEventListener('visibilitychange', this.onVisibility);
    this.watched.forEach((view) => {
      this.stopQuery(view);
      clearTimeout(view.reloadTimer);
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

export const refreshRoomCommands = (mx: MatrixClient, room: Room, options?: { force?: boolean }) =>
  controllers.get(mx)?.refresh(room, options);

/** Only react to text that actually went to the room, not a local plugin with the same name. */
export const refreshAfterPluginReload = (mx: MatrixClient, room: Room, body: unknown): void => {
  if (typeof body !== 'string' || !/^[!/]reload-plugins(?:\s|$)/i.test(body)) return;
  refreshRoomCommands(mx, room, { force: true });
  controllers.get(mx)?.queueReloadRefresh(room);
};
