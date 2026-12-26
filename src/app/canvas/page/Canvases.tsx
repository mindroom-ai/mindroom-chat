import { IconButton } from '../../ui/glass/GlassPrimitives';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Badge, Box, Icon, Icons, Text } from 'folds';
import { KnownMembership, type MatrixClient, type Room } from 'matrix-js-sdk';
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
import { useOpenDestination } from '../../navigation/destinationContext';
import { useRecentThreadViewModel } from '../../event-store/threads/recentThreadViewModel';
import * as css from './Canvases.css';
import { ownDirectionLine, revealDirectionControls } from '../../ui/directional';

type CanvasList = { entries?: CanvasListEntry[]; savedIds: Set<string> };

const COLUMNS = ['pinned', 'canvas', 'thread', 'room', 'agent', 'updated', 'created'] as const;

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
  const openDestination = useOpenDestination();
  const { entries, savedIds } = useCanvasList(canvasSessionId(mx));
  const trustVersion = useAgentTrustVersion();
  const { pins, toggle } = usePinnedCanvases();
  const tableId = useId();
  const [expanded, setExpanded] = useState(new Set<string>());
  const toggleDetails = (id: string) =>
    setExpanded((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const unmounted = useRef(false);
  useEffect(() => {
    unmounted.current = false;
    return () => {
      unmounted.current = true;
    };
  }, []);

  // Backfill pinned events missing from the index. Retry untrusted senders only after rediscovery.
  const fetched = useRef<{
    client: MatrixClient;
    done: Set<string>;
    skippedAtTrust: Map<string, { version: number }>;
  }>(undefined);
  useEffect(() => {
    if (!entries) return;
    if (fetched.current?.client !== mx) {
      fetched.current = { client: mx, done: new Set(), skippedAtTrust: new Map() };
    }
    const current = fetched.current;
    const { done, skippedAtTrust } = current;
    const pinnedIds = new Set(pins.map(({ canvasId }) => canvasId));
    for (const id of done) if (!pinnedIds.has(id)) done.delete(id);
    for (const id of skippedAtTrust.keys()) if (!pinnedIds.has(id)) skippedAtTrust.delete(id);
    for (const { roomId, canvasId } of pins) {
      if (entries.some((entry) => entry.canvasId === canvasId)) {
        // If the row disappears again, recheck the event rather than assuming it was redacted.
        done.delete(canvasId);
        skippedAtTrust.delete(canvasId);
        continue;
      }
      const room = mx.getRoom(roomId);
      if (!room || done.has(canvasId) || skippedAtTrust.get(canvasId)?.version === trustVersion)
        continue;
      // Identity distinguishes a re-pin from an older attempt at the same trust version.
      const attempt = { version: trustVersion };
      skippedAtTrust.set(canvasId, attempt);
      loadCanvasEvent(mx, room, canvasId)
        .then((event) => {
          if (
            unmounted.current ||
            fetched.current !== current ||
            skippedAtTrust.get(canvasId) !== attempt
          )
            return undefined;
          if (!event || event.isRedacted()) {
            done.add(canvasId);
            skippedAtTrust.delete(canvasId);
            return undefined;
          }
          return recordCanvasEvent(mx, event);
        })
        .catch(() => undefined);
    }
  }, [mx, entries, pins, trustVersion]);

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
    if (target === 'canvas') {
      openDestination({
        destination: 'room/panel/canvas',
        source: { roomId: entry.roomId, threadId: entry.threadId },
        params: { eventId: entry.canvasId },
        fillCanvas: true,
        returnToOrigin: true,
      });
    } else if (target === 'thread' && entry.threadId)
      navigateRoomThread(entry.roomId, entry.threadId);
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
              {/* Keep the table exposed in Safari when CSS switches its display to block. */}
              <table className={css.Table} role="table" aria-colcount={COLUMNS.length}>
                <thead>
                  <tr>
                    {COLUMNS.map((key, index) => {
                      const label = t(`mindroomUi.canvases.${key}`);
                      return (
                        <th
                          key={key}
                          scope="col"
                          id={`${tableId}-${key}`}
                          aria-colindex={index + 1}
                          aria-label={key === 'pinned' ? label : undefined}
                        >
                          {key !== 'pinned' && label}
                        </th>
                      );
                    })}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((entry, index) => {
                    const room = mx.getRoom(entry.roomId);
                    const pinned = pins.some((pin) => pin.canvasId === entry.canvasId);
                    const detailsOpen = expanded.has(entry.canvasId);
                    const threadCell = `${tableId}-thread-${index}`;
                    const createdCell = `${tableId}-created-${index}`;
                    // Only the requester's Chat shares the page with the agent.
                    const shared =
                      entry.shared &&
                      (entry.requesterId ?? mx.getSafeUserId()) === mx.getSafeUserId();
                    return (
                      <tr key={entry.canvasId} data-expanded={detailsOpen || undefined}>
                        <td headers={`${tableId}-pinned`} aria-colindex={1}>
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
                        <td headers={`${tableId}-canvas`} aria-colindex={2}>
                          <Box direction="Column" gap="100" alignItems="Start">
                            {/* eslint-disable-next-line mindroom/no-raw-button -- The canvas title wraps long directional text within its table cell. */}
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
                          <IconButton
                            size="300"
                            radii="300"
                            variant="Background"
                            aria-label={t('activity.actions.details')}
                            aria-expanded={detailsOpen}
                            aria-controls={
                              entry.threadId ? `${threadCell} ${createdCell}` : createdCell
                            }
                            onClick={() => toggleDetails(entry.canvasId)}
                          >
                            <Icon
                              size="100"
                              src={detailsOpen ? Icons.ChevronTop : Icons.ChevronBottom}
                              aria-hidden
                            />
                          </IconButton>
                        </td>
                        <td
                          headers={`${tableId}-thread`}
                          aria-colindex={3}
                          id={threadCell}
                          data-label={t('mindroomUi.canvases.thread')}
                        >
                          {room && entry.threadId && (
                            // eslint-disable-next-line mindroom/no-raw-button -- The source-thread label stays inside the canvas row's title lane.
                            <button
                              type="button"
                              className={css.Link}
                              onClick={() => open(entry, 'thread')}
                            >
                              <Text size="T300" as="span">
                                <bdi>
                                  <ThreadName room={room} threadId={entry.threadId} />
                                </bdi>
                              </Text>
                            </button>
                          )}
                        </td>
                        <td headers={`${tableId}-room`} aria-colindex={4}>
                          {/* eslint-disable-next-line mindroom/no-raw-button -- The room label retains bidi isolation within the narrow room metadata lane. */}
                          <button
                            type="button"
                            className={css.Link}
                            onClick={() => open(entry, 'room')}
                          >
                            <Text size="T300" as="span">
                              <bdi>{revealDirectionControls(room?.name ?? entry.roomId)}</bdi>
                            </Text>
                          </button>
                        </td>
                        <td headers={`${tableId}-agent`} aria-colindex={5}>
                          <Text size="T300">
                            <bdi>
                              <AgentName room={room} userId={entry.agentUserId} />
                            </bdi>
                          </Text>
                        </td>
                        <td headers={`${tableId}-updated`} aria-colindex={6}>
                          <Text
                            as="time"
                            size="T300"
                            dateTime={new Date(entry.updatedTs).toISOString()}
                          >
                            {date.format(entry.updatedTs)}
                          </Text>
                        </td>
                        <td
                          headers={`${tableId}-created`}
                          aria-colindex={7}
                          id={createdCell}
                          data-label={t('mindroomUi.canvases.created')}
                        >
                          <Text
                            as="time"
                            size="T300"
                            dateTime={new Date(entry.createdTs).toISOString()}
                          >
                            {date.format(entry.createdTs)}
                          </Text>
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
