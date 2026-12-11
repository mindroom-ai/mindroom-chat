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
import { matchesEnum } from '../../lib/matchesEnum';
import {
  isAgentTrustStateEvent,
  isAnchoredRoomAgent,
  isTrustedMindroomAgent as trustsAgent,
  isTrustedMindroomResponder as trustsResponder,
  roomBoundRoster,
} from './roomAgentTrust';

const clients = new Map<MatrixClient, string>();
const disposedClients = new WeakSet<MatrixClient>();
const knownAgents = new Map<string, ReadonlySet<string>>();
const roomVersions = new Map<string, number>();
const cachedRooms = new WeakMap<
  Exclude<RoomTrustContext, string | null>,
  ReturnType<typeof roomBoundRoster> | null
>();
const listeners = new Set<{ listener: (roomId?: string) => void; client?: MatrixClient }>();
let version = 0;
let globalVersion = 0;

export const getAgentTrustVersion = (roomId?: string): number =>
  roomId === undefined ? version : Math.max(globalVersion, roomVersions.get(roomId) ?? 0);

export const isTrustClientDisposed = (client: MatrixClient): boolean => disposedClients.has(client);

export const subscribeAgentTrust = (
  listener: (roomId?: string) => void,
  client?: MatrixClient
): (() => void) => {
  if (client && isTrustClientDisposed(client)) return () => {};
  const subscription = { listener, client };
  listeners.add(subscription);
  return () => listeners.delete(subscription);
};

const invalidate = (roomId?: string): void => {
  version += 1;
  if (roomId) roomVersions.set(roomId, version);
  else {
    globalVersion = version;
    roomVersions.clear();
  }
  listeners.forEach(({ listener }) => listener(roomId));
};

export const setKnownMindroomAgents = (viewerId: string, ids: ReadonlySet<string>): void => {
  const before = knownAgents.get(viewerId);
  if (ids.size === (before?.size ?? 0) && [...ids].every((id) => before?.has(id))) return;
  if (ids.size) knownAgents.set(viewerId, new Set(ids));
  else knownAgents.delete(viewerId);
  invalidate();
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

const cachedBinding = (room: Exclude<RoomTrustContext, string | null>) => {
  const cached = cachedRooms.get(room);
  if (cached !== undefined) return cached;
  const bound = roomBoundRoster(room) ?? null;
  cachedRooms.set(room, bound);
  return bound;
};

export const registerTrustClient = (client: MatrixClient): (() => void) => {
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
    if (previous === room) return;
    previous?.removeListener(RoomEvent.CurrentStateUpdated, refreshRoom);
    rooms.set(room.roomId, room);
    room.on(RoomEvent.CurrentStateUpdated, refreshRoom);
    refreshRoom(room);
  };
  const dropRoom = (id: string) => {
    const room = rooms.get(id);
    if (!room) return;
    room.removeListener(RoomEvent.CurrentStateUpdated, refreshRoom);
    rooms.delete(id);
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
  disposedClients.delete(client);
  clients.set(client, viewer);
  client.getRooms?.().forEach(attachRoom);
  client.on(ClientEvent.Room, attachRoom);
  client.on(ClientEvent.DeleteRoom, dropRoom);
  client.on(RoomStateEvent.Events, onState);
  client.on(RoomStateEvent.Members, onMember);
  client.on(RoomEvent.Redaction, onRedaction);
  client.on(RoomEvent.RedactionCancelled, onRedaction);
  invalidate();
  return () => {
    if (!clients.delete(client)) return;
    disposedClients.add(client);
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
    if (![...clients.values()].includes(viewer)) knownAgents.delete(viewer);
    invalidate();
  };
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

export type RoomTrustContext =
  Pick<Room, 'roomId' | 'myUserId' | 'currentState' | 'getMember'> | string | null;
const resolveRoom = (room: RoomTrustContext | undefined, viewerId: string) =>
  typeof room === 'string' ? roomForViewer(room, viewerId) : room;

const cachedAnchor: typeof isAnchoredRoomAgent = (room, sender, viewer) => {
  const bound = cachedBinding(room);
  return !!bound && isAnchoredRoomAgent(room, sender, viewer, bound);
};

const withTrustContext =
  (check: typeof trustsAgent) =>
  (sender: unknown, viewerId: string | null | undefined, context?: RoomTrustContext): boolean => {
    if (!viewerId) return false;
    const room = resolveRoom(context, viewerId);
    const registered = room && roomForViewer(room.roomId, viewerId) === room;
    return check(
      sender,
      viewerId,
      room,
      knownAgents.get(viewerId),
      registered ? cachedAnchor : undefined
    );
  };

export const isTrustedMindroomAgent = withTrustContext(trustsAgent);
export const isTrustedMindroomResponder = withTrustContext(trustsResponder);

/** Whether a joined or invited member is a trusted MindRoom agent for this room's viewer. */
export const hasActiveRoomMindroomAgent = (
  room: (Exclude<RoomTrustContext, string | null> & Pick<Room, 'getMembers'>) | null | undefined,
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
