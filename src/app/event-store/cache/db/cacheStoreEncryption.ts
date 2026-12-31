import { EventType, type MatrixEvent, type Room } from 'matrix-js-sdk';

type EncryptedRoomCheck = (roomId: string) => boolean;
export type EncryptedEventDecryptor = (event: MatrixEvent) => Promise<void>;

export const sessions = new Map<
  string,
  { check: EncryptedRoomCheck; decryptEvent?: EncryptedEventDecryptor }
>();

/**
 * Lets the cache of `sessionId` ask its client whether a room is encrypted and decrypt cached
 * summary notices on load. Returns a function that forgets this registration again.
 */
export const registerEncryptedRoomCheck = (
  sessionId: string,
  check: EncryptedRoomCheck,
  decryptEvent?: EncryptedEventDecryptor
): (() => void) => {
  const entry = { check, decryptEvent };
  sessions.set(sessionId, entry);
  return () => {
    if (sessions.get(sessionId) === entry) sessions.delete(sessionId);
  };
};

export const isEncryptedRoom = (sessionId: string, roomId: string): boolean =>
  sessions.get(sessionId)?.check(roomId) ?? false;

/** A missing room or stripped state does not prove that plaintext may be retained. */
export const isConfirmedPlaintextRoom = (room: Room | null | undefined) => {
  if (!room || room.hasEncryptionStateEvent() || room.getMyMembership() !== 'join') return false;
  const creation = room.currentState?.getStateEvents(EventType.RoomCreate, '');
  return !!creation?.getId() && !creation.status && creation.getRoomId() === room.roomId;
};
