import {
  EventType,
  RoomEvent,
  RoomStateEvent,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useRoomMindroomServer } from '../../computer/useRoomMindroomServer';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
import { roomFilesApi, type RoomFilesApi } from './api';
import { RoomFilesError, type EntryInfo, type RoomFilesStatus } from './types';
import { useCursorPage } from './useCursorPage';

type Availability =
  | { kind: 'loading' | 'encrypted' | 'unavailable' | 'error' }
  | { kind: 'ready'; status: RoomFilesStatus };

export function roomFilesAccessDenial(error: RoomFilesError) {
  if (error.code === 'encrypted_room' || error.code === 'encryption_state_unavailable')
    return 'encrypted';
  if (error.code === 'not_joined') return 'unavailable';
  return undefined;
}

function useEncrypted(room: Room) {
  const read = useCallback(() => Boolean(room.hasEncryptionStateEvent?.()), [room]);
  const subscribe = useCallback(
    (change: () => void) => {
      const onState = (event: MatrixEvent) => {
        if (event.getType() === (EventType.RoomEncryption as string)) change();
      };
      room.on(RoomStateEvent.Events, onState);
      room.on(RoomEvent.CurrentStateUpdated, change);
      return () => {
        room.removeListener(RoomStateEvent.Events, onState);
        room.removeListener(RoomEvent.CurrentStateUpdated, change);
      };
    },
    [room]
  );
  return useSyncExternalStore(subscribe, read);
}

export function useRoomFiles(mx: MatrixClient, room: Room) {
  const encrypted = useEncrypted(room);
  const { pending, transport } = useRoomMindroomServer(mx, room.roomId, !encrypted);
  const userId = mx.getUserId();
  const eligible =
    !encrypted && !pending && Boolean(userId && transport?.hasDirect && transport.directOrigin);
  const scope = useMemo(
    () => ({
      mx,
      room,
      userId,
      transport,
      eligible,
      denial: undefined as RoomFilesError | undefined,
    }),
    [mx, room, userId, transport, eligible]
  );
  const liveScope = useLatestRef(scope);
  const [result, setResult] = useState<{ scope: typeof scope; state: Availability }>();
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  const denyAccess = useCallback(
    (error: RoomFilesError) => {
      const kind = roomFilesAccessDenial(error);
      if (!kind || scope.denial) return;
      // Pending continuations must stop before React commits the access notice.
      scope.denial = error;
      if (liveScope.current === scope) setResult({ scope, state: { kind } });
    },
    [scope, liveScope]
  );
  const api = useMemo(() => {
    if (!scope.eligible || !scope.transport) return undefined;
    return roomFilesApi(
      scope.transport,
      scope.room.roomId,
      () => {
        // Cover async continuations started before Matrix delivered a render.
        if (scope.room.hasEncryptionStateEvent?.()) throw new RoomFilesError(403, 'encrypted_room');
        if (scope !== liveScope.current || scope.mx.getUserId() !== scope.userId)
          throw new RoomFilesError(0);
        if (scope.denial) throw scope.denial;
      },
      denyAccess
    );
  }, [scope, liveScope, denyAccess]);

  useEffect(() => {
    if (!api) return undefined;
    const controller = new AbortController();
    const canUpdate = () =>
      !controller.signal.aborted && !scope.denial && liveScope.current === scope;
    void api.status(controller.signal).then(
      (status) => {
        if (controller.signal.aborted) return;
        if (!status.enabled || status.reason === 'encrypted_room')
          denyAccess(new RoomFilesError(403, 'encrypted_room'));
        else if (canUpdate()) setResult({ scope, state: { kind: 'ready', status } });
      },
      (error: RoomFilesError) => {
        if (!canUpdate()) return;
        const { status } = error;
        const transient = status === 0 || status === 408 || status === 429 || status >= 500;
        if (status === 404) setResult({ scope, state: { kind: 'unavailable' } });
        else
          setResult((prev) =>
            transient && prev?.scope === scope && prev.state.kind === 'ready'
              ? prev
              : { scope, state: { kind: 'error' } }
          );
      }
    );
    return () => controller.abort();
  }, [api, scope, revision, liveScope, denyAccess]);

  const state: Availability = encrypted
    ? { kind: 'encrypted' }
    : pending
      ? { kind: 'loading' }
      : !api
        ? { kind: 'unavailable' }
        : result?.scope === scope
          ? result.state
          : { kind: 'loading' };
  return { state, api, refresh, revision };
}

export type Crumb = { entry_id: string; name: string };

export function useFolderPath() {
  const [crumbs, setCrumbs] = useState<Crumb[]>([]);
  return {
    crumbs,
    parent: crumbs.at(-1)?.entry_id ?? null,
    goTo: useCallback((depth: number) => setCrumbs((current) => current.slice(0, depth)), []),
    enter: ({ entry_id, name }: Crumb) => setCrumbs((current) => [...current, { entry_id, name }]),
  };
}

export function useFolderEntries(
  api: RoomFilesApi,
  { parent, goTo }: ReturnType<typeof useFolderPath>,
  revision: number,
  filter?: (entry: EntryInfo) => boolean
) {
  const load = useCallback(
    async (cursor: string | null, signal: AbortSignal) => {
      const { entries, next_cursor } = await api.entries(parent, cursor, signal);
      return { items: filter ? entries.filter(filter) : entries, next: next_cursor };
    },
    [api, parent, filter]
  );
  const page = useCursorPage(load, revision);
  useEffect(() => {
    if (parent !== null && page.error instanceof RoomFilesError && page.error.status === 404)
      goTo(0);
  }, [parent, page.error, goTo]);
  return page;
}

export type Mutation = (signal: AbortSignal) => Promise<unknown>;
type MutationResult =
  { kind: 'done' | 'ignored' | 'uncertain' } | { kind: 'failed'; error: RoomFilesError };
type MutationNotice =
  { kind: 'stale' } | { kind: 'uncertain' } | { kind: 'forbidden'; error: RoomFilesError };

const isStaleError = (error: RoomFilesError) => error.status === 409 && error.code === 'stale_etag';
const isForbiddenError = (error: RoomFilesError) =>
  error.code === 'write_forbidden' || error.code === 'purge_forbidden';
export const isPanelNoticeError = (error: RoomFilesError) =>
  isStaleError(error) || isForbiddenError(error);

export function useRoomFilesMutations(api: RoomFilesApi, refresh: () => void) {
  // Folder move/trash and a descendant write can conflict even with different entry IDs.
  // Serialize writes across the scoped tree, including uploads and trash operations.
  const running = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<MutationNotice>();
  const [reloading, setReloading] = useState(false);
  const blocked = useRef(false);
  useLayoutEffect(
    () => () => {
      const controller = running.current;
      running.current = null;
      controller?.abort();
    },
    [api]
  );
  useEffect(() => {
    if (!reloading) return;
    blocked.current = false;
    setNotice(undefined);
    setReloading(false);
  }, [reloading]);

  const dismissNotice = () =>
    setNotice((current) => (current?.kind === 'stale' ? current : undefined));
  const mutate = async (
    action: Mutation,
    uploadController?: AbortController
  ): Promise<MutationResult> => {
    if (running.current || blocked.current) return { kind: 'ignored' };
    const controller = uploadController ?? new AbortController();
    running.current = controller;
    setBusy(true);
    setNotice((current) => (current?.kind === 'forbidden' ? undefined : current));
    try {
      await action(controller.signal);
      if (running.current !== controller) return { kind: 'ignored' };
      dismissNotice();
      refresh();
      return { kind: 'done' };
    } catch (cause) {
      if (running.current !== controller) return { kind: 'ignored' };
      const error = cause instanceof RoomFilesError ? cause : new RoomFilesError(0);
      if (roomFilesAccessDenial(error)) return { kind: 'failed', error };
      if (isStaleError(error)) {
        blocked.current = true;
        setNotice({ kind: 'stale' });
      } else if (isForbiddenError(error)) {
        setNotice({ kind: 'forbidden', error });
        refresh();
      } else if (controller.signal.aborted || error.outcomeUnknown || error.status === 0) {
        setNotice({ kind: 'uncertain' });
        refresh();
        return { kind: 'uncertain' };
      }
      return { kind: 'failed', error };
    } finally {
      if (running.current === controller) {
        running.current = null;
        setBusy(false);
      }
    }
  };

  return {
    mutate,
    notice,
    dismissNotice,
    disabled: busy || notice?.kind === 'stale' || reloading,
    // Give the caller a chance to drop stale dialog targets and refresh every mounted list.
    reload: () => {
      setReloading(true);
      refresh();
    },
  };
}

export type RoomFilesMutations = ReturnType<typeof useRoomFilesMutations>;
