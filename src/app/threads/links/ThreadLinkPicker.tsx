import { useEffect, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import { Icon, Icons, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import {
  MatrixEventEvent,
  RoomEvent,
  ThreadEvent,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import { isThreadHistoryUnavailable } from '../../event-store/engine/threadRelationsFetcher';
import { endpointKey } from '../../event-store/thread-links/threadLinkIndex';
import { isZeroReplyStandaloneThreadRootEvent } from '../../event-store/threads/compactThreadRootData';
import {
  getRoomStandaloneRoots,
  subscribeRoomStandaloneRoots,
} from '../../event-store/threads/roomStandaloneRoots';
import {
  getThreadSummaryStateSnapshot,
  subscribeToThreadSummaryState,
} from '../../event-store/threads/threadSummaryState';
import { useForceUpdate } from '../../lib/hooks/useForceUpdate';
import { isEventId } from '../../lib/matrixIds';
import { useIgnoredUsers } from '../../matrix/hooks/useIgnoredUsers';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useActiveSession } from '../../matrix/session/useSessionStore';
import { allRoomsAtom } from '../../matrix/state/roomList';
import { ownDirectionLine, revealDirectionControls } from '../../ui/directional';
import { moveMenuFocus } from '../../ui/glass/menuBehaviour';
import { KitButton } from '../../ui/kit/Button';
import { FormSheet } from '../../ui/kit/FormSheet';
import { PickerOptions } from '../../ui/kit/PickerOptions';
import { SheetActions } from '../../ui/kit/PropertyList';
import { TextField } from '../../ui/kit/TextField';
import {
  addThreadLink,
  canWriteThreadLink,
  isLinkableMessage,
  resolvePastedThread,
} from './threadLinkActions';
import { getThreadLinkDetail, getThreadLinkTitle } from './threadLinkTitle';
import { useThreadLinks } from './useThreadLinks';
import * as css from './ThreadLinks.css';

const ROOM_CHANGES = [
  ThreadEvent.New,
  ThreadEvent.Update,
  RoomEvent.KnownEventsChanged,
  RoomEvent.Timeline,
] as const;

export function ThreadLinkPicker({
  room,
  threadId,
  discover,
  onClose,
}: {
  room: Room;
  threadId: string;
  discover: boolean;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const mx = useMatrixClient();
  const sessionId = useActiveSession()?.sessionId;
  const joinedRooms = useAtomValue(allRoomsAtom);
  const ignored = useIgnoredUsers();
  const links = useThreadLinks(room, threadId, discover);
  const [, refresh] = useForceUpdate();
  const [selected, select] = useState<string>();
  const [href, setHref] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<'invalid' | 'failed'>();
  const attempt = useRef<AbortController>(undefined);
  useEffect(() => {
    const onDecrypted = (event: MatrixEvent) => {
      const roomId = event.getRoomId();
      if (roomId && joinedRooms.includes(roomId) && isLinkableMessage(event)) refresh();
    };
    mx.on(MatrixEventEvent.Decrypted, onDecrypted);
    const stops = joinedRooms.map((id) => {
      const candidate = mx.getRoom(id);
      const stopRoots = candidate && subscribeRoomStandaloneRoots(candidate, refresh);
      ROOM_CHANGES.forEach((change) => candidate?.on(change, refresh));
      const stopTitle = subscribeToThreadSummaryState(sessionId, id, refresh);
      return () => {
        ROOM_CHANGES.forEach((change) => candidate?.off(change, refresh));
        stopRoots?.();
        stopTitle();
      };
    });
    return () => {
      mx.off(MatrixEventEvent.Decrypted, onDecrypted);
      stops.forEach((stop) => stop());
    };
  }, [joinedRooms, mx, refresh, sessionId]);
  useEffect(() => () => attempt.current?.abort(), []);

  const source = { roomId: room.roomId, threadId };
  const omit = new Set([endpointKey(source), ...links.map(({ other }) => endpointKey(other))]);
  const options = joinedRooms
    .flatMap((id) => {
      const candidate = mx.getRoom(id);
      if (!canWriteThreadLink(mx, candidate)) return [];
      const roots = new Map<string, MatrixEvent>();
      const add = (root: MatrixEvent | undefined) => {
        const id = root?.getId();
        if (root && isEventId(id) && isLinkableMessage(root)) roots.set(id, root);
      };
      getRoomStandaloneRoots(candidate).forEach(add);
      for (const event of candidate.getLiveTimeline().getEvents()) {
        if (isZeroReplyStandaloneThreadRootEvent(event, undefined, candidate)) add(event);
      }
      candidate.getThreads().forEach(({ rootEvent }) => add(rootEvent));
      const summaries = getThreadSummaryStateSnapshot(sessionId, id);
      return [...roots].flatMap(([rootId, root]) => {
        const endpoint = { roomId: id, threadId: rootId };
        const value = endpointKey(endpoint);
        const sender = root.getSender();
        if (omit.has(value) || (sender && ignored.includes(sender))) return [];
        const title = getThreadLinkTitle(
          candidate,
          root,
          candidate.getThread(rootId),
          summaries.get(rootId)
        );
        return [
          {
            value,
            endpoint,
            ts: root.getTs(),
            label: revealDirectionControls(title ?? t('threadLinks.untitled')),
            detail: revealDirectionControls(
              getThreadLinkDetail(candidate, i18n.language, title ? undefined : root.getTs())
            ),
            disabled: busy,
          },
        ];
      });
    })
    .sort((a, b) => b.ts - a.ts);
  const selection = options.find(({ value }) => value === selected)?.endpoint;

  const submit = async () => {
    if (attempt.current) return;
    const controller = new AbortController();
    attempt.current = controller;
    setBusy(true);
    setError(undefined);
    try {
      const target =
        selection ??
        (await resolvePastedThread(mx, href, controller.signal).catch((error: unknown) => {
          if (isThreadHistoryUnavailable(error)) return undefined;
          throw error;
        }));
      if (controller.signal.aborted) return;
      if (!target || endpointKey(target) === endpointKey(source)) {
        setError('invalid');
        return;
      }
      await addThreadLink(mx, source, target, controller.signal);
      if (!controller.signal.aborted) onClose();
    } catch {
      if (!controller.signal.aborted) setError('failed');
    } finally {
      attempt.current = undefined;
      if (!controller.signal.aborted) setBusy(false);
    }
  };
  return (
    <FormSheet
      title={t('threadLinks.choose')}
      closeLabel={t('sharedUi.textViewer.close')}
      onClose={() => onClose()}
      footer={
        <SheetActions>
          <KitButton
            tone="primary"
            disabled={busy || (!selection && !href.trim())}
            onClick={() => void submit()}
          >
            {t('threadLinks.link')}
          </KitButton>
        </SheetActions>
      }
    >
      <div
        role="menu"
        tabIndex={-1}
        aria-label={t('threadLinks.choose')}
        className={css.Options}
        onInput={() => select(undefined)}
        onKeyDown={(event) => moveMenuFocus(event, event.currentTarget)}
      >
        <PickerOptions
          searchable
          maxVisibleOptions={80}
          options={options}
          selected={(value) => selected === value}
          onChoose={(value) => {
            setHref('');
            select(value);
            setError(undefined);
          }}
        />
      </div>
      <form
        className={css.Paste}
        onSubmit={(event) => {
          event.preventDefault();
          if (href.trim()) void submit();
        }}
      >
        <TextField
          label={t('threadLinks.paste')}
          value={href}
          disabled={busy}
          error={error === 'invalid' ? t('threadLinks.invalid') : undefined}
          before={<Icon src={Icons.Link} size="100" aria-hidden />}
          onChange={(event) => {
            setHref(event.currentTarget.value);
            select(undefined);
            setError(undefined);
          }}
          {...ownDirectionLine}
        />
      </form>
      {error === 'failed' && (
        <Text role="alert" size="T300">
          {t('threadLinks.failed')}
        </Text>
      )}
    </FormSheet>
  );
}
