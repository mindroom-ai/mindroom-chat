export type OfflineRoomStatus =
  | 'idle'
  | 'saving'
  | 'ready'
  | 'offline'
  | 'hidden'
  | 'space'
  | 'read-only'
  | 'limited'
  | 'error'
  | 'unavailable';
export type OfflineRoomSnapshot = {
  status: OfflineRoomStatus;
  loaded: boolean;
  opened: boolean;
  storageAvailable: boolean;
  historyExhausted: boolean;
  historyComplete: boolean;
  hasGap: boolean;
  undecryptedEvents: number;
  unresolvedRelations: number;
  savedEvents: number;
  bytes: number;
  saved: number;
  missing: number;
  missingEssential: number;
  pinned: boolean;
  downloading: boolean;
};
export type OfflineRoomController = {
  getSnapshot(roomId: string): OfflineRoomSnapshot;
  subscribe(roomId: string, listener: () => void): () => void;
  download(roomId: string, options?: { includeAllMedia?: boolean }): void;
  cancel(roomId: string): void;
  setPinned(roomId: string, pinned: boolean): Promise<void>;
  clear(roomId: string): Promise<void>;
};
export const initialSnapshot = (): OfflineRoomSnapshot => ({
  status: 'idle',
  loaded: false,
  opened: false,
  storageAvailable: false,
  historyExhausted: false,
  historyComplete: false,
  hasGap: false,
  undecryptedEvents: 0,
  unresolvedRelations: 0,
  savedEvents: 0,
  bytes: 0,
  saved: 0,
  missing: 0,
  missingEssential: 0,
  pinned: false,
  downloading: false,
});
export type RoomIntent = {
  snapshot: OfflineRoomSnapshot;
  used: number;
  reserved: number;
  visit: number;
  explicit: boolean;
  fullScanPending: boolean;
  includeAllMedia: boolean;
  canceled: boolean;
  running: boolean;
  warmed: boolean;
  dirty: boolean;
};

export const initialRoomIntent = (): RoomIntent => ({
  snapshot: initialSnapshot(),
  used: 0,
  reserved: 0,
  visit: 0,
  explicit: false,
  fullScanPending: false,
  includeAllMedia: false,
  canceled: false,
  running: false,
  warmed: false,
  dirty: false,
});

export const createOfflineRoomRegistry = () => {
  const rooms = new Map<string, RoomIntent>();
  const listeners = new Map<string, Set<() => void>>();
  const state = (roomId: string) => {
    let intent = rooms.get(roomId);
    if (!intent) {
      intent = initialRoomIntent();
      rooms.set(roomId, intent);
    }
    return intent;
  };
  return {
    rooms,
    state,
    isObserved: (roomId: string) => listeners.has(roomId),
    publish: (roomId: string, patch: Partial<OfflineRoomSnapshot>) => {
      const intent = state(roomId);
      intent.snapshot = { ...intent.snapshot, ...patch, downloading: intent.explicit };
      listeners.get(roomId)?.forEach((notify) => notify());
    },
    subscribe: (roomId: string, listener: () => void) => {
      const subscriptions = listeners.get(roomId) ?? new Set();
      subscriptions.add(listener);
      listeners.set(roomId, subscriptions);
      return () => {
        subscriptions.delete(listener);
        if (!subscriptions.size) listeners.delete(roomId);
      };
    },
  };
};

export const summarizeOfflineHistory = (
  progress: {
    opened?: boolean;
    exhausted?: boolean;
    savedEvents?: number;
    undecryptedEventIds?: string[];
    unresolvedRelations?: Record<string, string>;
  },
  hasGap: boolean
) => ({
  opened: progress.opened === true,
  historyExhausted: progress.exhausted === true,
  historyComplete: progress.exhausted === true && !hasGap,
  hasGap,
  savedEvents: progress.savedEvents ?? 0,
  undecryptedEvents: progress.undecryptedEventIds?.length ?? 0,
  unresolvedRelations: Object.keys(progress.unresolvedRelations ?? {}).length,
});
