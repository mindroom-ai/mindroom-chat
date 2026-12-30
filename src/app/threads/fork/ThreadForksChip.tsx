import { useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FocusTrap } from 'focus-trap-react';
import { Icon, Text, config, type RectCords } from 'folds';
import { useAppLanguageCode } from '../../i18n/useAppLanguageCode';
import type { Room } from 'matrix-js-sdk';
import { markOverlayDismissed, setOverlayOpenerFallback } from '../../lib/overlayFocus';
import { ForkIcon } from '../../messages/ForkIcon';
import * as reactionCss from '../../messages/reactions/Reaction.css';
import { useRelativeTime } from '../../i18n/useRelativeTime';
import { useRoomNavigate } from '../../navigation/useRoomNavigate';
import { Menu } from '../../ui/glass/GlassPrimitives';
import { MenuEntry, MenuGroup } from '../../ui/MenuEntry';
import { PopOut } from '../../ui/directional';
import { useThreadTitle } from './ThreadForkDivider';
import type { ThreadFork } from './useThreadForks';

function ForkEntry({ room, fork, onOpen }: { room: Room; fork: ThreadFork; onOpen: () => void }) {
  const title = useThreadTitle(room, fork.threadId, undefined, undefined);
  const time = useRelativeTime(fork.ts, 'compact');
  const language = useAppLanguageCode();
  return (
    <MenuEntry
      role="menuitem"
      label={title}
      after={
        <Text
          as="span"
          size="T200"
          priority="300"
          title={new Date(fork.ts).toLocaleString(language)}
        >
          {time}
        </Text>
      }
      data-fork-thread-id={fork.threadId}
      onSelect={onOpen}
    />
  );
}

/**
 * "2 forks" under the message a thread was forked at, beside its reactions. Its menu lists each
 * fork with its title and when it was made, and opens the one chosen.
 */
export function ThreadForksChip({
  room,
  forks,
  onOpen,
  getFocusFallback,
}: {
  room: Room;
  forks: ThreadFork[];
  onOpen?: (threadId: string) => void;
  getFocusFallback?: () => HTMLElement | null;
}) {
  const { t } = useTranslation();
  const { navigateRoomThread } = useRoomNavigate();
  const label = t(onOpen ? 'threadFork.sideQuestionCount' : 'threadFork.forkCount', {
    count: forks.length,
  });
  const [anchor, setAnchor] = useState<RectCords>();
  const menuHadFocus = useRef(false);
  const menuRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(
    () => () => {
      // The last grouped question can take its chip and the focused menu with it.
      const menu = menuRef.current;
      if (menu?.contains(menu.ownerDocument.activeElement)) markOverlayDismissed(menu);
    },
    []
  );
  // A click outside or Escape closes it; the trap then lets the click through.
  const closeMenu = () => {
    setAnchor(undefined);
    return true;
  };
  return (
    <>
      {/* eslint-disable-next-line mindroom/no-raw-button -- The fork count uses the reaction pill's layout and reach and measures its own menu anchor. */}
      <button
        type="button"
        className={reactionCss.Reaction}
        aria-haspopup="menu"
        aria-expanded={anchor !== undefined}
        data-thread-forks-chip
        // Never flush under the message, as the thread badge keeps off it.
        style={{ marginBlockStart: config.space.S200, ...(onOpen && { alignSelf: 'flex-start' }) }}
        onClick={({ currentTarget }) => {
          menuHadFocus.current = false;
          if (getFocusFallback)
            setOverlayOpenerFallback(currentTarget, () => getFocusFallback() ?? false);
          setAnchor(currentTarget.getBoundingClientRect());
        }}
      >
        <Icon size="100" src={ForkIcon} aria-hidden="true" />
        <Text as="span" size="L400">
          {label}
        </Text>
      </button>
      {anchor && (
        <PopOut
          ref={getFocusFallback ? menuRef : undefined}
          anchor={anchor}
          offset={4}
          align="Start"
          position="Bottom"
          content={
            <FocusTrap
              focusTrapOptions={{
                initialFocus: () => {
                  const doc = menuRef.current?.ownerDocument;
                  return menuHadFocus.current && doc && doc.activeElement === doc.body
                    ? undefined
                    : false;
                },
                returnFocusOnDeactivate: false,
                clickOutsideDeactivates: closeMenu,
                escapeDeactivates: closeMenu,
              }}
            >
              <Menu
                role="menu"
                aria-label={label}
                onFocus={() => {
                  menuHadFocus.current = true;
                }}
              >
                <MenuGroup>
                  {forks.map((fork) => (
                    <ForkEntry
                      key={fork.threadId}
                      room={room}
                      fork={fork}
                      onOpen={() => {
                        setAnchor(undefined);
                        if (onOpen) onOpen(fork.threadId);
                        else
                          navigateRoomThread(room.roomId, fork.threadId, undefined, {
                            preserveOverviewOrigin: true,
                          });
                      }}
                    />
                  ))}
                </MenuGroup>
              </Menu>
            </FocusTrap>
          }
        />
      )}
    </>
  );
}
