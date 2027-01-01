import {
  ClientEvent,
  EventType,
  RoomEvent,
  RoomStateEvent,
  type MatrixClient,
  type MatrixEvent,
  type Room,
  type RoomMember,
  type RoomState,
} from 'matrix-js-sdk';
import { getMxIdServer, isUserId } from '../../lib/matrixIds';
import { matchesEnum } from '../../lib/matchesEnum';
import { isClientClosed, notifyRoomAccessRevoked, onClientClose } from '../client/closeClient';
import { isMindroomAgentUserIdForViewer } from './agentIdentity';
import {
  isAgentTrustStateEvent,
  isTrustedMindroomAgent as trustsAgent,
  isTrustedMindroomResponder as trustsResponder,
  roomBoundRoster,
  type TrustRoom,
} from './roomAgentTrust';

const clients = new Map<MatrixClient, string>();
const knownAgents = new Map<string, ReadonlySet<string>>();
const roomVersions = new Map<string, number>();
const cachedRooms = new WeakMap<TrustRoom, ReturnType<typeof roomBoundRoster> | null>();
const listeners = new Set<{ listener: (roomId?: string) => void; client?: MatrixClient }>();
const knownAgentListeners = new Set<() => void>();
let version = 0;
let globalVersion = 0;
let knownAgentsVersion = 0;

export const getAgentTrustVersion = (roomId?: string): number =>
  roomId === undefined ? version : Math.max(globalVersion, roomVersions.get(roomId) ?? 0);

export const subscribeAgentTrust = (
  listener: (roomId?: string) => void,
  client?: MatrixClient
): (() => void) => {
  if (client && isClientClosed(client)) return () => {};
  const subscription = { listener, client };
  listeners.add(subscription);
  return () => listeners.delete(subscription);
};

export const subscribeRoomAgentTrust = (
  roomId: string,
  listener: () => void,
  client?: MatrixClient
): (() => void) =>
  subscribeAgentTrust((changedRoomId) => {
    if (!changedRoomId || changedRoomId === roomId) listener();
  }, client);

const invalidate = (roomId?: string): void => {
  version += 1;
  if (roomId) roomVersions.set(roomId, version);
  else {
    globalVersion = version;
    roomVersions.clear();
  }
  listeners.forEach(({ listener }) => listener(roomId));
};

export const getKnownMindroomAgentsVersion = (): number => knownAgentsVersion;

export const subscribeKnownMindroomAgents = (listener: () => void): (() => void) => {
  knownAgentListeners.add(listener);
  return () => knownAgentListeners.delete(listener);
};

const notifyKnownAgents = (): void => {
  knownAgentsVersion += 1;
  knownAgentListeners.forEach((listener) => listener());
};

const affectsAgentTrust = (viewerId: string, id: string): boolean =>
  isUserId(id) &&
  isUserId(viewerId) &&
  getMxIdServer(id) === getMxIdServer(viewerId) &&
  !isMindroomAgentUserIdForViewer(id, viewerId);

export const setKnownMindroomAgents = (viewerId: string, ids: ReadonlySet<string>): void => {
  const before = knownAgents.get(viewerId);
  if (ids.size === (before?.size ?? 0) && [...ids].every((id) => before?.has(id))) return;
  const trustChanged =
    [...ids].some((id) => !before?.has(id) && affectsAgentTrust(viewerId, id)) ||
    [...(before ?? [])].some((id) => !ids.has(id) && affectsAgentTrust(viewerId, id));
  if (ids.size) knownAgents.set(viewerId, new Set(ids));
  else knownAgents.delete(viewerId);
  notifyKnownAgents();
  if (trustChanged) invalidate();
};

export const getKnownMindroomAgents = (viewerId: string | null) =>
  viewerId ? knownAgents.get(viewerId) : undefined;

/** A query finishing after stop must not restore the signed-out account's roster. */
export const publishKnownMindroomAgents = (
  client: MatrixClient,
  ids: ReadonlySet<string>
): void => {
  const viewerId = clients.get(client);
  if (viewerId) setKnownMindroomAgents(viewerId, ids);
};

const readBinding = (room: TrustRoom, populate: boolean) => {
  const cached = cachedRooms.get(room);
  if (cached !== undefined) return cached;
  const bound = roomBoundRoster(room) ?? null;
  if (populate) cachedRooms.set(room, bound);
  return bound;
};

const cachedBinding = (room: TrustRoom) => readBinding(room, true);
const peekBinding = (room: TrustRoom) => readBinding(room, false);

export const registerTrustClient = (client: MatrixClient): (() => void) => {
  if (isClientClosed(client) || clients.has(client)) return () => {};
  const viewer = client.getUserId?.();
  if (!viewer) return () => {};
  const rooms = new Map<string, Room>();
  const joined = new WeakMap<RoomMember, boolean>();
  const refreshRoom = (room: Room) => {
    cachedRooms.delete(room);
    invalidate(room.roomId);
  };
  const attachRoom = (room: Room) => {
    const previous = rooms.get(room.roomId);
    if (previous === room || isClientClosed(client)) return;
    if (previous) {
      previous.removeListener(RoomEvent.CurrentStateUpdated, refreshRoom);
      notifyRoomAccessRevoked(client, previous);
    }
    rooms.set(room.roomId, room);
    room.on(RoomEvent.CurrentStateUpdated, refreshRoom);
    refreshRoom(room);
  };
  const dropRoom = (id: string) => {
    const room = rooms.get(id);
    if (!room) return;
    room.removeListener(RoomEvent.CurrentStateUpdated, refreshRoom);
    rooms.delete(id);
    notifyRoomAccessRevoked(client, room);
    refreshRoom(room);
  };
  const onState = (event: MatrixEvent, state: RoomState) => {
    const room = client.getRoom(state.roomId);
    if (room?.currentState === state && isAgentTrustStateEvent(event.getType())) refreshRoom(room);
  };
  const onMember = (event: MatrixEvent, state: RoomState, member: RoomMember) => {
    if (!matchesEnum(event.getType(), EventType.RoomMember)) return;
    const room = client.getRoom(state.roomId);
    if (!room || room.currentState !== state) return;
    // Lazy member loads can repeat the same state, including its old prev_content.
    const isJoined = member.membership === 'join';
    if (joined.get(member) === isJoined) return;
    joined.set(member, isJoined);
    const bound = cachedBinding(room);
    if (bound && (bound.roster.has(member.userId) || bound.boundUserId === member.userId))
      refreshRoom(room);
  };
  const onRedaction = (event: MatrixEvent, room: Room) => {
    const target: unknown = event.event.redacts ?? event.getWireContent().redacts;
    if (
      target &&
      [...room.currentState.events].some(
        ([type, events]) =>
          isAgentTrustStateEvent(type) &&
          [...events.values()].some((state) => state.getId() === target)
      )
    )
      refreshRoom(room);
  };
  let unsubscribeClose: (() => void) | undefined = undefined;
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    clients.delete(client);
    unsubscribeClose?.();
    for (const subscription of listeners) {
      if (subscription.client === client) listeners.delete(subscription);
    }
    client.removeListener(ClientEvent.Room, attachRoom);
    client.removeListener(ClientEvent.DeleteRoom, dropRoom);
    client.removeListener(RoomStateEvent.Events, onState);
    client.removeListener(RoomStateEvent.Members, onMember);
    client.removeListener(RoomEvent.Redaction, onRedaction);
    client.removeListener(RoomEvent.RedactionCancelled, onRedaction);
    for (const room of rooms.values()) {
      room.removeListener(RoomEvent.CurrentStateUpdated, refreshRoom);
      cachedRooms.delete(room);
    }
    rooms.clear();
    if (![...clients.values()].includes(viewer) && knownAgents.delete(viewer)) notifyKnownAgents();
    invalidate();
  };
  clients.set(client, viewer);
  client.on(ClientEvent.Room, attachRoom);
  client.on(ClientEvent.DeleteRoom, dropRoom);
  client.on(RoomStateEvent.Events, onState);
  client.on(RoomStateEvent.Members, onMember);
  client.on(RoomEvent.Redaction, onRedaction);
  client.on(RoomEvent.RedactionCancelled, onRedaction);
  unsubscribeClose = onClientClose(client, dispose);
  client.getRooms?.().forEach(attachRoom);
  invalidate();
  return dispose;
};

const roomForViewer = (roomId: string, viewerId: string): Room | undefined => {
  for (const [client, viewer] of clients) {
    if (viewer === viewerId) {
      const room = client.getRoom?.(roomId);
      if (room) return room;
    }
  }
  return undefined;
};

export type RoomTrustContext = TrustRoom | string | null;

export const roomTrustContextFor = (
  roomId: string | undefined,
  room?: TrustRoom
): RoomTrustContext | undefined => (!roomId || roomId === room?.roomId ? room : roomId);

const resolveRoom = (room: RoomTrustContext | undefined, viewerId: string) =>
  typeof room === 'string' ? roomForViewer(room, viewerId) : room;

const withTrustContext =
  (check: typeof trustsAgent) =>
  (
    sender: unknown,
    viewerId: string | null | undefined,
    context?: RoomTrustContext,
    cacheBinding = true
  ): boolean => {
    if (!viewerId) return false;
    const room = resolveRoom(context, viewerId);
    const registered = room && roomForViewer(room.roomId, viewerId) === room;
    const binding = cacheBinding ? cachedBinding : peekBinding;
    return check(
      sender,
      viewerId,
      room,
      knownAgents.get(viewerId),
      registered ? binding : undefined
    );
  };

export const isTrustedMindroomAgent = withTrustContext(trustsAgent);
export const isTrustedMindroomResponder = withTrustContext(trustsResponder);

/** Whether a joined or invited member is a trusted MindRoom agent for this room's viewer. */
export const hasActiveRoomMindroomAgent = (
  room: (TrustRoom & Pick<Room, 'getMembers'>) | null | undefined,
  members: readonly Pick<RoomMember, 'membership' | 'userId'>[] = room?.getMembers?.() ?? []
): boolean =>
  !!room &&
  members.some(
    ({ membership, userId }) =>
      (membership === 'join' || membership === 'invite') &&
      isTrustedMindroomAgent(userId, room.myUserId, room)
  );

/** Events without an explicit viewer must not borrow another account's room trust. */
export const eventTrustContext = (roomId?: string): [string, Room?] | undefined => {
  let owner: [string, Room] | undefined;
  let onlyViewer: string | undefined;
  for (const [client, viewer] of clients) {
    onlyViewer = onlyViewer === undefined || onlyViewer === viewer ? viewer : '';
    const room = roomId ? client.getRoom?.(roomId) : undefined;
    if (!room) continue;
    if (owner && owner[1] !== room) return undefined;
    owner = [viewer, room];
  }
  return owner ?? (onlyViewer ? [onlyViewer] : undefined);
};
