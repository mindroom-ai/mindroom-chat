import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Badge, Box, Icon, IconButton, Icons, Text } from 'folds';
import {
  ClientEvent,
  KnownMembership,
  RoomEvent,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import { Page, PageContent, PageHeader } from '../../ui/page/Page';
import { PageScroll } from '../../ui/page/PageScroll';
import { useAccountData } from '../../matrix/hooks/useAccountData';
import { useAgentTrustVersion } from '../../matrix/hooks/useAgentTrustVersion';
import { useAppLanguageCode } from '../../i18n/useAppLanguageCode';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useRoomNavigate } from '../../navigation/useRoomNavigate';
import { getMxIdLocalPart } from '../../matrix/matrix';
import { useMemberDisplayName } from '../../matrix/hooks/useMemberDisplayName';
import {
  canvasSessionId,
  isTrustedCanvasEntry,
  loadCanvasEvent,
  recordCanvasEvent,
  watchCanvasIndex,
} from '../canvasIndex';
import { listCanvases, type CanvasListEntry } from '../canvasIndexStore';
import { listSavedCanvasIds } from '../../messages/canvas/canvasStateStore';
import {
  PINNED_CANVASES_TYPE,
  readPinnedCanvases,
  setCanvasPinned,
  type PinnedCanvas,
} from '../pinnedCanvases';
import { cancelCanvasOpen, requestCanvasOpen } from '../useCanvasOpenRequest';
import { useRecentThreadViewModel } from '../../event-store/threads/recentThreadViewModel';
import * as css from './Canvases.css';
import { ownDirectionLine, revealDirectionControls } from '../../ui/directional';
import { useForceUpdate } from '../../lib/hooks/useForceUpdate';

type CanvasList = { entries?: CanvasListEntry[]; savedIds: Set<string> };

/** This session's listed canvases and which hold saved state, re-read after each change. */
const useCanvasList = (sessionId: string): CanvasList => {
  const [list, setList] = useState<CanvasList>({ savedIds: new Set() });
  useEffect(
    () =>
      watchCanvasIndex(
        () =>
          Promise.all([
            listCanvases(sessionId).catch(() => []),
            listSavedCanvasIds(sessionId).catch(() => []),
          ]),
        ([entries, savedIds]) => setList({ entries, savedIds: new Set(savedIds) })
      ),
    [sessionId]
  );
  return list;
};

/** Pins from account data, showing each change here at once until its write settles. */
const usePinnedCanvases = () => {
  const mx = useMatrixClient();
  const pinEvent = useAccountData(PINNED_CANVASES_TYPE);
  const stored = useMemo(() => readPinnedCanvases(pinEvent?.getContent()), [pinEvent]);
  const [wanted, setWanted] = useState(new Map<string, { pin: PinnedCanvas; pinned: boolean }>());
  const pins = useMemo(
    () => [
      ...stored.filter((pin) => wanted.get(pin.canvasId)?.pinned !== false),
      ...[...wanted.values()]
        .filter(
          (change) => change.pinned && !stored.some((pin) => pin.canvasId === change.pin.canvasId)
        )
        .map((change) => change.pin),
    ],
    [stored, wanted]
  );
  const toggle = (entry: CanvasListEntry) => {
    const change = {
      pin: { roomId: entry.roomId, canvasId: entry.canvasId },
      pinned: !pins.some((pin) => pin.canvasId === entry.canvasId),
    };
    setWanted((current) => new Map(current).set(entry.canvasId, change));
    setCanvasPinned(mx, change.pin, change.pinned)
      .catch(() => undefined)
      .finally(() =>
        setWanted((current) => {
          // A later click on the same canvas still waits for its own write.
          if (current.get(entry.canvasId) !== change) return current;
          const next = new Map(current);
          next.delete(entry.canvasId);
          return next;
        })
      );
  };
  return { pins, toggle };
};

/** The thread's name as the sidebar's Threads list shows it: its summary, or its first message. */
function ThreadName({ room, threadId }: { room: Room; threadId: string }) {
  return <>{useRecentThreadViewModel(room, threadId, 0).summaryText}</>;
}

/** The agent's name as the rest of the app shows it, also before this start loaded the members. */
function AgentName({ room, userId }: { room: Room | null; userId: string }) {
  const mx = useMatrixClient();
  return <>{useMemberDisplayName(mx, room, userId) ?? getMxIdLocalPart(userId) ?? userId}</>;
}

export function Canvases() {
  const { t } = useTranslation();
  const language = useAppLanguageCode();
  const mx = useMatrixClient();
  const { navigateRoom, navigateRoomThread } = useRoomNavigate();
  const { entries, savedIds } = useCanvasList(canvasSessionId(mx));
  const trustVersion = useAgentTrustVersion();
  const { pins, toggle } = usePinnedCanvases();
  const [pinFetchVersion, refetchPins] = useForceUpdate();
  // Coming back here abandons a canvas this page asked a room to open.
  useEffect(() => cancelCanvasOpen(), []);

  // A pin's event may not be on any timeline. Keep its fetch until the index accepts it so
  // discovery can make it eligible without another Matrix request.
  const fetched = useRef<{
    client: MatrixClient;
    events: Map<string, Promise<MatrixEvent | undefined> | 'recheck' | null>;
  }>(undefined);
  useEffect(() => {
    if (!pins.length) return undefined;
    const onRedaction = (event: MatrixEvent) => {
      if (!event.isRedaction() || event.status) return;
      const target = event.event.redacts ?? event.getWireContent().redacts;
      const pending = fetched.current;
      if (
        typeof target === 'string' &&
        pending?.client === mx &&
        pending.events.has(target) &&
        pins.some(({ roomId, canvasId }) => roomId === event.getRoomId() && canvasId === target)
      ) {
        // A detached target may not have been checked by the SDK. Ask for its current copy
        // rather than treating the redaction's target ID as proof that the pin was deleted.
        pending.events.set(target, 'recheck');
        refetchPins();
      }
    };
    mx.on(ClientEvent.Event, onRedaction);
    mx.on(RoomEvent.Timeline, onRedaction);
    mx.on(RoomEvent.Redaction, onRedaction);
    return () => {
      mx.off(ClientEvent.Event, onRedaction);
      mx.off(RoomEvent.Timeline, onRedaction);
      mx.off(RoomEvent.Redaction, onRedaction);
    };
  }, [mx, pins, refetchPins]);
  useEffect(() => {
    if (!entries) return undefined;
    if (fetched.current?.client !== mx) fetched.current = { client: mx, events: new Map() };
    const { events } = fetched.current;
    const pinnedIds = new Set(pins.map(({ canvasId }) => canvasId));
    for (const [canvasId, pending] of events) {
      if (pending !== null && !pinnedIds.has(canvasId)) events.delete(canvasId);
    }
    let active = true;
    for (const { roomId, canvasId } of pins) {
      let pending = events.get(canvasId);
      if (entries.some((entry) => entry.canvasId === canvasId)) {
        // Keep a redaction's invalidation until the index reports the removal.
        if (pending !== 'recheck') events.set(canvasId, null);
        continue;
      }
      const room = mx.getRoom(roomId);
      if (!room) continue;
      if (pending === undefined || pending === 'recheck') {
        pending = loadCanvasEvent(mx, room, canvasId);
        events.set(canvasId, pending);
      }
      pending
        ?.then((event) => {
          if (!active || events.get(canvasId) !== pending) return undefined;
          const write = event && recordCanvasEvent(mx, event);
          if (!event || write || event.isRedacted()) events.set(canvasId, null);
          return write;
        })
        .catch(() => undefined);
    }
    return () => {
      active = false;
    };
  }, [mx, entries, pins, trustVersion, pinFetchVersion]);

  const rows = useMemo(() => {
    void trustVersion;
    const pinOrder = new Map(pins.map((pin, index) => [pin.canvasId, index]));
    return (entries ?? [])
      .filter(
        (entry) =>
          mx.getRoom(entry.roomId)?.getMyMembership() === KnownMembership.Join &&
          isTrustedCanvasEntry(mx, entry)
      )
      .sort(
        (a, b) =>
          (pinOrder.get(a.canvasId) ?? Infinity) - (pinOrder.get(b.canvasId) ?? Infinity) ||
          b.updatedTs - a.updatedTs
      );
  }, [mx, entries, pins, trustVersion]);

  const date = useMemo(
    () => new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeStyle: 'short' }),
    [language]
  );
  const open = (entry: CanvasListEntry, target: 'canvas' | 'thread' | 'room') => {
    if (target === 'canvas') requestCanvasOpen(entry.roomId, entry.canvasId);
    else cancelCanvasOpen();
    if (target !== 'room' && entry.threadId) navigateRoomThread(entry.roomId, entry.threadId);
    else navigateRoom(entry.roomId);
  };

  return (
    <Page data-testid="canvases-view">
      <PageHeader>
        <Box grow="Yes" alignItems="Center" gap="200">
          <Icon src={Icons.Category} size="300" />
          <Text as="h1" size="H3" truncate>
            {t('mindroomUi.canvases.title')}
          </Text>
        </Box>
      </PageHeader>
      <PageScroll>
        <PageContent>
          <Text size="T300" priority="300" className={css.Note}>
            {t('mindroomUi.canvases.note')}
          </Text>
          {entries && rows.length === 0 && (
            <Text size="T300" className={css.Empty}>
              {t('mindroomUi.canvases.empty')}
            </Text>
          )}
          {rows.length > 0 && (
            <div className={css.TableScroll}>
              <table className={css.Table}>
                <thead>
                  <tr>
                    <th aria-label={t('mindroomUi.canvases.pinned')} />
                    <th>{t('mindroomUi.canvases.canvas')}</th>
                    <th>{t('mindroomUi.canvases.thread')}</th>
                    <th>{t('mindroomUi.canvases.room')}</th>
                    <th>{t('mindroomUi.canvases.agent')}</th>
                    <th>{t('mindroomUi.canvases.updated')}</th>
                    <th>{t('mindroomUi.canvases.created')}</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((entry) => {
                    const room = mx.getRoom(entry.roomId);
                    const pinned = pins.some((pin) => pin.canvasId === entry.canvasId);
                    // Only the requester's Chat shares the page with the agent.
                    const shared =
                      entry.shared &&
                      (entry.requesterId ?? mx.getSafeUserId()) === mx.getSafeUserId();
                    return (
                      <tr key={entry.canvasId}>
                        <td>
                          <IconButton
                            size="300"
                            radii="300"
                            variant={pinned ? 'Primary' : 'Background'}
                            aria-pressed={pinned}
                            aria-label={t(
                              pinned ? 'mindroomUi.canvases.unpin' : 'mindroomUi.canvases.pin',
                              { title: entry.title }
                            )}
                            onClick={() => toggle(entry)}
                          >
                            <Icon size="100" src={Icons.Pin} filled={pinned} />
                          </IconButton>
                        </td>
                        <td>
                          <Box direction="Column" gap="100" alignItems="Start">
                            <button
                              type="button"
                              className={css.Link}
                              onClick={() => open(entry, 'canvas')}
                            >
                              <Text size="T300" as="span">
                                <b {...ownDirectionLine}>{entry.title}</b>
                              </Text>
                            </button>
                            {(shared || savedIds.has(entry.canvasId)) && (
                              <Box gap="100" wrap="Wrap">
                                {shared && (
                                  <Badge variant="Secondary" fill="Soft" radii="300">
                                    <Text size="L400">{t('mindroomUi.canvases.shared')}</Text>
                                  </Badge>
                                )}
                                {savedIds.has(entry.canvasId) && (
                                  <Badge variant="Secondary" fill="Soft" radii="300">
                                    <Text size="L400">{t('mindroomUi.canvases.saved')}</Text>
                                  </Badge>
                                )}
                              </Box>
                            )}
                          </Box>
                        </td>
                        <td data-label={t('mindroomUi.canvases.thread')}>
                          {room && entry.threadId && (
                            <button
                              type="button"
                              className={css.Link}
                              onClick={() => open(entry, 'thread')}
                            >
                              <Text size="T300" as="span">
                                <ThreadName room={room} threadId={entry.threadId} />
                              </Text>
                            </button>
                          )}
                        </td>
                        <td data-label={t('mindroomUi.canvases.room')}>
                          <button
                            type="button"
                            className={css.Link}
                            onClick={() => open(entry, 'room')}
                          >
                            <Text size="T300" as="span">
                              {revealDirectionControls(room?.name ?? entry.roomId)}
                            </Text>
                          </button>
                        </td>
                        <td data-label={t('mindroomUi.canvases.agent')}>
                          <Text size="T300">
                            <AgentName room={room} userId={entry.agentUserId} />
                          </Text>
                        </td>
                        <td data-label={t('mindroomUi.canvases.updated')}>
                          <Text size="T300">{date.format(entry.updatedTs)}</Text>
                        </td>
                        <td data-label={t('mindroomUi.canvases.created')}>
                          <Text size="T300">{date.format(entry.createdTs)}</Text>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </PageContent>
      </PageScroll>
    </Page>
  );
}
