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
import { RoomFilesError, type RoomFilesStatus } from './types';

type Availability =
  | { kind: 'loading' | 'encrypted' | 'unavailable' | 'error' }
  | { kind: 'ready'; status: RoomFilesStatus };

const isEncryptionFailure = (error: RoomFilesError) =>
  error.code === 'encrypted_room' || error.code === 'encryption_state_unavailable';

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
  const origin = transport?.directOrigin;
  const eligible = !encrypted && !pending && Boolean(userId && transport?.hasDirect && origin);
  const scope = useMemo(
    () => ({ mx, room, userId, transport, origin, eligible, accessGeneration: 0 }),
    [mx, room, userId, transport, origin, eligible]
  );
  const liveScope = useLatestRef(scope);
  const [result, setResult] = useState<{ scope: typeof scope; state: Availability }>();
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);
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
      },
      (error) => {
        const kind = isEncryptionFailure(error)
          ? 'encrypted'
          : error.code === 'not_joined'
            ? 'unavailable'
            : undefined;
        if (kind) {
          scope.accessGeneration += 1;
          setResult((previous) =>
            previous?.scope === scope ? { scope, state: { kind } } : previous
          );
        }
      }
    );
  }, [scope, liveScope]);

  useEffect(() => {
    if (!api) return undefined;
    const controller = new AbortController();
    const generation = scope.accessGeneration;
    const update = (state: Availability) => {
      if (
        !controller.signal.aborted &&
        (state.kind !== 'ready' || generation === scope.accessGeneration)
      ) {
        setResult({ scope, state });
      }
    };
    void api.status(controller.signal).then(
      (status) =>
        update(
          status.enabled && status.reason !== 'encrypted_room'
            ? { kind: 'ready', status }
            : { kind: 'encrypted' }
        ),
      (error: RoomFilesError) =>
        update({
          kind: isEncryptionFailure(error)
            ? 'encrypted'
            : error.status === 404 || error.code === 'not_joined'
              ? 'unavailable'
              : 'error',
        })
    );
    return () => controller.abort();
  }, [api, scope, revision]);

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

export type Mutation = (signal: AbortSignal) => Promise<unknown>;
type MutationResult = { kind: 'done' | 'ignored' } | { kind: 'failed'; error: RoomFilesError };

export function useRoomFilesMutations(api: RoomFilesApi, refresh: () => void) {
  // Folder move/trash and a descendant write can conflict even with different entry IDs.
  // Serialize writes across the scoped tree, including uploads and trash operations.
  const running = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<'stale' | 'uncertain'>();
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

  const mutate = async (
    action: Mutation,
    uploadController?: AbortController
  ): Promise<MutationResult> => {
    if (running.current || blocked.current) return { kind: 'ignored' };
    const controller = uploadController ?? new AbortController();
    running.current = controller;
    setBusy(true);
    try {
      await action(controller.signal);
      if (running.current !== controller) return { kind: 'ignored' };
      refresh();
      return { kind: 'done' };
    } catch (cause) {
      if (running.current !== controller) return { kind: 'ignored' };
      const error = cause instanceof RoomFilesError ? cause : new RoomFilesError(0);
      if (error.status === 409 && error.code === 'stale_etag') {
        blocked.current = true;
        setNotice('stale');
      } else if (controller.signal.aborted || error.outcomeUnknown || error.status === 0) {
        setNotice('uncertain');
        refresh();
        return { kind: 'ignored' };
      } else if (error.code === 'write_forbidden' || error.code === 'purge_forbidden') refresh();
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
    busy,
    notice,
    reloading,
    disabled: busy || notice === 'stale' || reloading,
    // Give the caller a chance to drop stale dialog targets and refresh every mounted list.
    reload: () => {
      setReloading(true);
      refresh();
    },
    finishReload: () => {
      if (!reloading) return;
      blocked.current = false;
      setNotice(undefined);
      setReloading(false);
    },
  };
}

export type RoomFilesMutations = ReturnType<typeof useRoomFilesMutations>;
