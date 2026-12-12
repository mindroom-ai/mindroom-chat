import type { EvictionResult } from './cacheEviction';
import { getCacheStoreByteBudget } from './cacheStoreSchema';

type Proof = {
  totalProtectedBytes: number;
  volatileOnlyRoomIds: Set<string>;
  db: IDBDatabase;
  revision: number;
  budget: number;
  expiresAt: number;
  result: EvictionResult;
};
type Session = {
  id: string;
  db?: IDBDatabase;
  revision: number;
  attachmentRevision: number;
  proof?: Proof;
  planning?: Set<string>;
  downloading: Set<string>;
  pendingOpens: Map<string, number>;
};
const sessions = new Map<string, Session>();
const connectionSessions = new WeakMap<IDBDatabase, Session>();
const sessionFor = (id: string): Session => {
  let session = sessions.get(id);
  if (!session) {
    session = {
      id,
      revision: 0,
      attachmentRevision: 0,
      downloading: new Set(),
      pendingOpens: new Map(),
    };
    sessions.set(id, session);
  }
  return session;
};
const invalidate = (session: Session): void => {
  session.revision += 1;
  delete session.proof;
};
type Invalidation = { sessionId?: string; all?: true };
let invalidationChannel: BroadcastChannel | undefined;
let invalidationChannelDisposed = false;
const getInvalidationChannel = (): BroadcastChannel | undefined => {
  if (invalidationChannelDisposed) return undefined;
  if (!invalidationChannel && typeof BroadcastChannel !== 'undefined') {
    try {
      invalidationChannel = new BroadcastChannel('mindroom-cache-eviction-proof');
      invalidationChannel.onmessage = ({ data }: MessageEvent<Invalidation | null>) => {
        if (data?.all === true) sessions.forEach(invalidate);
        else if (typeof data?.sessionId === 'string') {
          const existing = sessions.get(data.sessionId);
          if (existing) invalidate(existing);
        }
      };
    } catch {
      // Cross-tab invalidation is best effort when the channel is unavailable.
    }
  }
  return invalidationChannel;
};
const closeInvalidationChannel = (): void => {
  invalidationChannel?.close();
  invalidationChannel = undefined;
};
export const disposeEvictionProofChannel = (): void => {
  invalidationChannelDisposed = true;
  closeInvalidationChannel();
};
import.meta.hot?.dispose(disposeEvictionProofChannel);

const broadcastInvalidation = (message: Invalidation): void => {
  try {
    getInvalidationChannel()?.postMessage(message);
  } catch {
    // Local invalidation still applies if the channel is closed or unavailable.
  }
};
export const invalidateEvictionProof = (sessionId: string): void => {
  invalidate(sessionFor(sessionId));
  broadcastInvalidation({ sessionId });
};
const revoke = (session: Session): void => {
  session.attachmentRevision += 1;
  invalidate(session);
};
export const revokeEvictionSession = (sessionId: string): void => {
  revoke(sessionFor(sessionId));
  broadcastInvalidation({ sessionId });
};
export const revokeAllEvictionSessions = (): void => {
  sessions.forEach(revoke);
  broadcastInvalidation({ all: true });
};

export const registerEvictionConnection = (sessionId: string, db: IDBDatabase): void => {
  const session = sessionFor(sessionId);
  session.db = db;
  connectionSessions.set(db, session);
  invalidate(session);
  getInvalidationChannel();
};
export const forgetEvictionConnection = (db: IDBDatabase): void => {
  const session = connectionSessions.get(db);
  if (!session || session.db !== db) return;
  delete session.db;
  invalidate(session);
};
const currentSession = (db: IDBDatabase): Session | undefined => {
  const session = connectionSessions.get(db);
  return session?.db === db ? session : undefined;
};
export const getAttachmentRevision = (db: IDBDatabase): number | undefined =>
  currentSession(db)?.attachmentRevision;

export const noteEvictionAttachmentMutation = (db: IDBDatabase, external = true): void => {
  const session = currentSession(db);
  if (!session) return;
  session.attachmentRevision += 1;
  if (external) invalidate(session);
  // An eviction pass accounts for its own commits, but sibling tabs may hold proofs.
  broadcastInvalidation({ sessionId: session.id });
};

/** Subtract a conservative upper bound on protected bytes lost, for this connection only. */
export const noteEvictionBytesFreed = (
  db: IDBDatabase | undefined,
  freedBytes: number,
  attachmentsChanged = false
): void => {
  const session = db && currentSession(db);
  if (!session || !(freedBytes > 0)) return;
  if (attachmentsChanged) session.attachmentRevision += 1;
  broadcastInvalidation({ sessionId: session.id });
  session.revision += 1;
  const { proof } = session;
  if (!proof) return;
  proof.totalProtectedBytes -= freedBytes;
  if (proof.totalProtectedBytes <= proof.budget) delete session.proof;
  else proof.revision = session.revision;
};

export const getEvictionProof = (sessionId: string): EvictionResult | undefined => {
  const session = sessions.get(sessionId);
  const proof = session?.proof;
  if (!proof) return undefined;
  if (
    proof.db === session.db &&
    proof.revision === session.revision &&
    proof.budget === getCacheStoreByteBudget() &&
    Date.now() < proof.expiresAt
  )
    return proof.result;
  delete session.proof;
  return undefined;
};

export const beginEvictionProof = (sessionId: string, db: IDBDatabase) => {
  const session = sessionFor(sessionId);
  const { revision } = session;
  const volatileOnlyRoomIds = new Set<string>();
  session.planning = volatileOnlyRoomIds;
  const connected = () => session.db === db;
  const current = () => connected() && session.revision === revision;
  return {
    connected,
    current,
    volatileOnlyRoomIds,
    install: (data: Omit<Proof, 'db' | 'revision' | 'volatileOnlyRoomIds'>) => {
      if (current() && Date.now() < data.expiresAt)
        session.proof = { ...data, db, revision, volatileOnlyRoomIds };
    },
    finish: () => {
      if (session.planning === volatileOnlyRoomIds) delete session.planning;
    },
  };
};

let focused = new Set<string>();
const inUse = (session: Session, roomId: string): boolean =>
  focused.has(roomId) || session.downloading.has(roomId) || session.pendingOpens.has(roomId);
export const isRoomInUse = (sessionId: string, roomId: string): boolean =>
  inUse(sessionFor(sessionId), roomId);
const dropVolatileProtection = (session: Session, roomId: string): void => {
  if (
    !inUse(session, roomId) &&
    (session.planning?.has(roomId) || session.proof?.volatileOnlyRoomIds.has(roomId))
  )
    invalidate(session);
};
export const setEvictionProtectedRoomIds = (roomIds: readonly string[]): void => {
  const previous = focused;
  focused = new Set(roomIds);
  for (const roomId of previous)
    if (!focused.has(roomId))
      sessions.forEach((session) => dropVolatileProtection(session, roomId));
};
export const getEvictionProtectedRoomIds = (): string[] => [...focused];
export const setEvictionDownloadingRoomIds = (
  sessionId: string,
  roomIds: readonly string[]
): void => {
  const session = sessionFor(sessionId);
  const previous = session.downloading;
  session.downloading = new Set(roomIds);
  for (const roomId of previous) dropVolatileProtection(session, roomId);
};

/** Queued stamps protect immediately, but are not durable until committed to meta. */
export const holdEvictionOpenStamp = (sessionId: string, roomId: string): (() => void) => {
  const session = sessionFor(sessionId);
  const holds = session.pendingOpens;
  holds.set(roomId, (holds.get(roomId) ?? 0) + 1);
  return () => {
    const count = (holds.get(roomId) ?? 1) - 1;
    if (count) holds.set(roomId, count);
    else holds.delete(roomId);
    dropVolatileProtection(session, roomId);
  };
};

export const resetEvictionProofsForTests = (): void => {
  closeInvalidationChannel();
  invalidationChannelDisposed = false;
  for (const session of sessions.values()) {
    revoke(session);
    delete session.db;
  }
  sessions.clear();
  focused.clear();
};
