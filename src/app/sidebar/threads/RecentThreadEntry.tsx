import { memo, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { Box, Text } from 'folds';
import { useStore } from 'jotai';
import type { Room } from 'matrix-js-sdk';
import { NavButton, NavItem, NavItemContent } from '../../ui/nav/NavItem';
import { useRoomNavigate } from '../../navigation/useRoomNavigate';
import { useRelativeTime } from '../../i18n/useRelativeTime';
import {
  rekeyRecentThread,
  updateRecentThreadSummary,
} from '../../event-store/threads/recentThreads';
import { useRecentThreadViewModel } from '../../event-store/threads/recentThreadViewModel';
import { useRoomViewMode } from '../../navigation/useRoomViewMode';
import { useInitializeShownThread } from '../../threads/useInitializeShownThread';
import * as css from './threadNav.css';
import classNames from 'classnames';
import { rowControlsShift } from '../../ui/nav/NavItem.css';
import { useThreadRowMenu, type ThreadRowMenuControl } from './ThreadRowMenu';
import {
  crossRoomThreadIndexAtom,
  getCrossRoomThreadIndexKey,
} from '../../threads/cross-room/crossRoomThreadIndex';
import './threadNavReveal.css';

type RecentThreadEntryProps = {
  room: Room;
  threadId: string;
  openedAt: number;
  summaryText?: string;
  openMenu: ThreadRowMenuControl['open'];
  activeMenuKey?: string;
};

export const RecentThreadEntry = memo(
  ({ room, threadId, openedAt, summaryText, openMenu, activeMenuKey }: RecentThreadEntryProps) => {
    const { t } = useTranslation();
    const viewModel = useRecentThreadViewModel(room, threadId, openedAt, summaryText);
    const { threadRootId: rootId } = viewModel.id;
    const shownRef = useInitializeShownThread(room.roomId, rootId);
    const store = useStore();
    const key = getCrossRoomThreadIndexKey(room.roomId, rootId);
    const expanded = activeMenuKey === key;
    const relativeTime = useRelativeTime(openedAt);
    const { navigateRoom, navigateRoomThreadDirect } = useRoomNavigate();
    const { viewMode } = useRoomViewMode(room.roomId);
    const ariaLabel = [
      t('thread.aria.openThread', { title: viewModel.summaryText }),
      viewModel.roomName,
      relativeTime ? t('recentThreads.openedAt', { time: relativeTime }) : undefined,
    ]
      .filter(Boolean)
      .join('. ');

    useEffect(() => {
      if (!viewModel.shouldRekey) return;

      rekeyRecentThread(room.roomId, viewModel.storedThreadId, rootId);
    }, [room.roomId, rootId, viewModel.shouldRekey, viewModel.storedThreadId]);

    useEffect(() => {
      if (!viewModel.persistableSummaryText) return;
      if (viewModel.persistableSummaryText === summaryText) return;

      updateRecentThreadSummary(room.roomId, rootId, viewModel.persistableSummaryText);
    }, [room.roomId, summaryText, rootId, viewModel.persistableSummaryText]);

    const open = () => {
      if (viewMode === 'classic') navigateRoom(room.roomId, rootId);
      else navigateRoomThreadDirect(room.roomId, rootId);
    };
    const { rowMenu, more } = useThreadRowMenu(
      () => ({
        room,
        rootId,
        threadRecord:
          store.get(crossRoomThreadIndexAtom).entries.get(key)?.threadRecord ?? viewModel.record,
        summaryText: viewModel.record.presentation.primarySummaryText,
        onOpenThread: open,
      }),
      { expanded, open: openMenu }
    );

    return (
      <NavItem
        className={classNames(css.RecentlyOpenedEntry, css.Entry)}
        data-scroll-anchor={`${room.roomId}|${threadId}`}
        variant="Background"
        radii="400"
      >
        <NavButton
          type="button"
          {...rowMenu}
          onClick={open}
          title={`${viewModel.roomName}: ${viewModel.summaryText}`}
          aria-label={ariaLabel}
        >
          <NavItemContent as="span">
            <Box as="span" grow="Yes" direction="Column" style={{ minWidth: 0 }}>
              <Text as="span" size="T300" truncate ref={shownRef}>
                {viewModel.summaryText}
              </Text>
              <Box as="span" alignItems="Center" justifyContent="SpaceBetween" gap="100">
                <Text as="span" size="T200" priority="300" truncate>
                  {viewModel.roomName}
                </Text>
                {relativeTime && (
                  <Text
                    as="span"
                    size="T200"
                    priority="400"
                    style={{ flexShrink: 0, whiteSpace: 'nowrap' }}
                  >
                    {relativeTime}
                  </Text>
                )}
              </Box>
            </Box>
          </NavItemContent>
        </NavButton>
        <Box
          as="span"
          alignItems="Center"
          className={classNames(css.EntryActions, rowControlsShift)}
          data-shown={expanded || undefined}
        >
          {more}
        </Box>
      </NavItem>
    );
  }
);

RecentThreadEntry.displayName = 'RecentThreadEntry';
