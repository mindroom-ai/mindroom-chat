import { useEffect, type ReactNode } from 'react';
import {
  IconHash,
  IconHistory,
  IconListDetails,
  IconMessageCircle,
  IconMessages,
} from '@tabler/icons-react';
import { Icon, Icons, Text } from 'folds';
import { useAtomValue } from 'jotai';
import type { Room } from 'matrix-js-sdk';
import { useTranslation } from 'react-i18next';
import { useLocation } from 'react-router-dom';
import { commandPaletteOpenAtom } from '../command-palette/commandPaletteState';
import { getResolvedRecentThreadRootId } from '../event-store/threads/recentThreadSummaryUtils';
import { makeRecentThreadsAtom } from '../event-store/threads/recentThreads';
import { useRecentThreadViewModel } from '../event-store/threads/recentThreadViewModel';
import { useRelativeTime } from '../i18n/useRelativeTime';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useRoomName } from '../matrix/hooks/useRoomMeta';
import { useStateEvent } from '../matrix/hooks/useStateEvent';
import { StateEvent } from '../matrix/types/room';
import { getCanonicalAliasOrRoomId } from '../matrix/matrix';
import { mDirectAtom } from '../matrix/state/mDirectList';
import { navigationRoomsAtom } from '../matrix/state/archivedRooms';
import { isJoinedRoom } from '../navigation/routeVisibility';
import { useRoomNavigate } from '../navigation/useRoomNavigate';
import { isRoomInClassicView } from '../navigation/useRoomViewMode';
import { getSpaceLobbyPath, getSpaceThreadsPath } from '../routes/pathUtils';
import { THREADS_PATH } from '../routes/paths';
import { DEFAULT_RECENTLY_OPENED_THREAD_LIMIT } from '../sidebar/threads/RecentlyOpenedNavCategory';
import { ownDirectionLine, revealDirectionControls } from '../ui/directional';
import { MenuItem } from '../ui/glass/GlassPrimitives';
import { PickerPopover, usePicker } from '../ui/kit/PickerPopover';
import type { InRoomEventRoute } from '../timeline/inRoomEventRoute';
import { titlebarPlaceKey, useTitlebarVisits, type TitlebarVisit } from './titlebarVisits';
import * as css from './DesktopTitlebarControls.css';

const recentIcon = (Glyph: typeof IconHistory) => <Glyph size={16} stroke={1.7} aria-hidden />;

function RecentRow({
  title,
  detail,
  icon,
  openedAt,
  select,
}: {
  title: string;
  detail?: string;
  icon: ReactNode;
  openedAt: number;
  select: () => void;
}) {
  const { t } = useTranslation();
  const time = useRelativeTime(openedAt);
  const date = new Date(openedAt);
  return (
    <MenuItem
      className={css.RecentRow}
      size="300"
      variant="Surface"
      radii="300"
      before={<span className={css.RecentIcon}>{icon}</span>}
      after={
        <Text
          as="time"
          size="T200"
          priority="300"
          className={css.Timestamp}
          dateTime={Number.isFinite(date.getTime()) ? date.toISOString() : undefined}
          aria-label={t('recentThreads.openedAt', { time })}
        >
          {time}
        </Text>
      }
      onClick={select}
    >
      <span className={css.RecentCopy}>
        <Text as="span" size="T300" truncate {...ownDirectionLine}>
          {title}
        </Text>
        {detail && (
          <Text as="span" size="T200" priority="300" truncate {...ownDirectionLine}>
            {detail}
          </Text>
        )}
      </span>
    </MenuItem>
  );
}

function ThreadRow({
  room,
  threadId,
  openedAt,
  summaryText,
  select,
}: {
  room: Room;
  threadId: string;
  openedAt: number;
  summaryText?: string;
  select: (threadId: string) => void;
}) {
  const encrypted =
    useStateEvent(room, StateEvent.RoomEncryption) || room.hasEncryptionStateEvent();
  const thread = useRecentThreadViewModel(
    room,
    threadId,
    openedAt,
    encrypted ? undefined : summaryText
  );
  return (
    <RecentRow
      title={thread.summaryText}
      detail={thread.roomName}
      icon={recentIcon(IconMessages)}
      openedAt={openedAt}
      select={() => select(thread.id.threadRootId)}
    />
  );
}

function RoomRow({
  room,
  kind,
  direct,
  openedAt,
  select,
}: {
  room: Room;
  kind: Exclude<TitlebarVisit['kind'], 'thread'>;
  direct: boolean;
  openedAt: number;
  select: () => void;
}) {
  const { t } = useTranslation();
  const name = revealDirectionControls(useRoomName(room));
  const isRoom = kind === 'room';
  const spaceOverview = kind === 'spaceOverview';
  const overviewLabel = spaceOverview ? 'featureUi.spaceNav.overview' : 'home.recent.allThreads';
  const roomLabel = direct ? 'nav.directMessage' : 'mindroomUi.titlebar.roomOverview';
  return (
    <RecentRow
      title={isRoom ? name : t(overviewLabel)}
      detail={isRoom ? t(roomLabel) : name}
      icon={
        spaceOverview ? (
          <Icon size="50" src={Icons.Category} aria-hidden />
        ) : (
          recentIcon(!isRoom ? IconListDetails : direct ? IconMessageCircle : IconHash)
        )
      }
      openedAt={openedAt}
      select={select}
    />
  );
}

function RecentRows({
  visits,
  currentKey,
  close,
}: {
  visits: TitlebarVisit[];
  currentKey?: string;
  close: () => void;
}) {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const threads = useAtomValue(makeRecentThreadsAtom(mx.getSafeUserId()));
  const visibleRooms = new Set(useAtomValue(navigationRoomsAtom));
  const directs = useAtomValue(mDirectAtom);
  const { navigatePath, navigateRoom, navigateRoomThread } = useRoomNavigate();
  const seen = new Set([currentKey]);
  const rows = [...visits, ...threads.map((thread) => ({ ...thread, kind: 'thread' as const }))]
    .sort((a, b) => b.openedAt - a.openedAt)
    .flatMap((visit) => {
      const room = visit.roomId ? mx.getRoom(visit.roomId) : undefined;
      if (visit.roomId && (!room || !isJoinedRoom(room) || !visibleRooms.has(visit.roomId)))
        return [];
      const threadId =
        visit.kind === 'thread' && room
          ? getResolvedRecentThreadRootId(room, visit.threadId)
          : undefined;
      const key = titlebarPlaceKey(
        threadId && visit.kind === 'thread' ? { ...visit, threadId } : visit
      );
      if (seen.has(key)) return [];
      seen.add(key);
      return [{ visit, key, room }];
    })
    .slice(0, DEFAULT_RECENTLY_OPENED_THREAD_LIMIT);

  return (
    <>
      <Text as="div" size="L400" className={css.RecentHeading} aria-hidden>
        {t('commandPalette.recentVisits.recentlyOpened')}
      </Text>
      <div className={css.RecentScroll}>
        {rows.length === 0 && (
          <Text as="p" size="T300" priority="300" className={css.RecentHeading}>
            {t('mindroomUi.titlebar.recentlyOpenedEmpty')}
          </Text>
        )}
        {rows.map(({ visit, key, room }) => {
          const { openedAt } = visit;
          if (!room)
            return (
              <RecentRow
                key={key}
                title={t('home.recent.allThreads')}
                icon={recentIcon(IconListDetails)}
                openedAt={openedAt}
                select={() => {
                  close();
                  navigatePath(THREADS_PATH);
                }}
              />
            );
          const { roomId } = room;
          const direct = directs.has(roomId);
          if (visit.kind === 'thread')
            return (
              <ThreadRow
                key={key}
                room={room}
                {...visit}
                select={(threadId) => {
                  close();
                  if (isRoomInClassicView(mx, roomId, direct)) navigateRoom(roomId, threadId);
                  else navigateRoomThread(roomId, threadId);
                }}
              />
            );
          return (
            <RoomRow
              key={key}
              room={room}
              openedAt={openedAt}
              direct={direct}
              kind={visit.kind}
              select={() => {
                close();
                if (visit.kind === 'room') navigateRoom(roomId);
                else {
                  const path =
                    visit.kind === 'spaceOverview' ? getSpaceLobbyPath : getSpaceThreadsPath;
                  navigatePath(path(getCanonicalAliasOrRoomId(mx, roomId)));
                }
              }}
            />
          );
        })}
      </div>
    </>
  );
}

const focusFirstRow = (menu: HTMLDivElement) => {
  const first = menu.querySelector<HTMLElement>('[role="menuitem"]');
  first?.focus({ preventScroll: true });
  return first !== null;
};

export function TitlebarRecentlyOpened({
  inRoomEventRoute,
}: {
  inRoomEventRoute: InRoomEventRoute | undefined;
}) {
  const { t } = useTranslation();
  const { visits, currentKey } = useTitlebarVisits(inRoomEventRoute);
  const { key } = useLocation();
  const paletteOpen = useAtomValue(commandPaletteOpenAtom) !== undefined;
  const { triggerProps, popoverProps, toggle } = usePicker('menu', paletteOpen);
  const { close, open } = popoverProps;
  useEffect(close, [close, key]);
  const label = t('commandPalette.recentVisits.recentlyOpened');
  return (
    <PickerPopover
      {...popoverProps}
      label={label}
      panelClassName={css.RecentMenu}
      focusOnOpen={focusFirstRow}
      trigger={
        // eslint-disable-next-line mindroom/no-raw-button -- The titlebar trigger anchors the compact recent-items popover and focus return.
        <button
          {...triggerProps}
          className={css.Button}
          aria-label={label}
          title={open ? undefined : label}
          onClick={toggle}
        >
          <IconHistory size={19} stroke={1.85} aria-hidden />
        </button>
      }
    >
      {open && <RecentRows visits={visits} currentKey={currentKey} close={close} />}
    </PickerPopover>
  );
}
