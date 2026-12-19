import { IconButton } from '../../ui/glass/GlassPrimitives';
import { useRef, useState } from 'react';
import classNames from 'classnames';
import { Icon, Icons, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import {
  ComposerMenuButton,
  ComposerRadioMenuEntry,
  type ComposerMenuControls,
} from '../../composer/ComposerMenuButton';
import { ConversationTool } from '../../composer/RoomInput.css';
import { ScreenSize, useScreenSizeContext } from '../../lib/hooks/useScreenSize';
import { isComposingKey } from '../../lib/keyboard';
import { ownDirectionLine } from '../../ui/directional';
import { moveMenuFocus } from '../../ui/glass/menuBehaviour';
import { Button as kitButton } from '../../ui/kit/Button.css';
import { TextField } from '../../ui/kit/TextField';
import { normalizeThreadSearchText } from '../cross-room/crossRoomThreadIndex';
import type { SpaceRoomItem, ThreadRoomItem } from './roomCatalog';
import * as css from './SpaceThreads.css';
import { ThreadRoomAvatar } from './ThreadRoomAvatar';

function DestinationOptions({
  rooms,
  targetId,
  choose,
  onSelect,
}: {
  rooms: readonly ThreadRoomItem[];
  targetId?: string;
  choose: ComposerMenuControls['choose'];
  onSelect: (id: string) => void;
}) {
  const { t } = useTranslation();
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const needle = normalizeThreadSearchText(query);
  const matches = needle
    ? rooms.filter(({ badgeLabel, name, room }) =>
        [badgeLabel, name, room.getCanonicalAlias?.(), ...(room.getAltAliases?.() ?? [])].some(
          (label) => label && normalizeThreadSearchText(label).includes(needle)
        )
      )
    : rooms;
  return (
    <div className={css.ComposerRoomOptions}>
      <div className={css.ComposerRoomSearch}>
        <TextField
          ref={searchInputRef}
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (isComposingKey(event) || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp'))
              return;
            const menu = event.currentTarget.closest<HTMLElement>('[role="menu"]');
            if (menu)
              moveMenuFocus(
                { ...event, target: menu, preventDefault: () => event.preventDefault() },
                menu
              );
          }}
          placeholder={t('allThreads.composer.searchRooms')}
          ariaLabel={t('allThreads.composer.searchRooms')}
          before={<Icon size="100" src={Icons.Search} aria-hidden />}
          after={
            query ? (
              // The menu's ArrowDown navigation must skip the clear button.
              <IconButton
                type="button"
                tabIndex={-1}
                size="300"
                variant="Surface"
                fill="None"
                radii="Pill"
                className={css.ComposerSearchClear}
                aria-label={t('sharedUi.kit.clear')}
                onClick={() => {
                  setQuery('');
                  searchInputRef.current?.focus();
                }}
              >
                <Icon size="50" src={Icons.Cross} aria-hidden />
              </IconButton>
            ) : undefined
          }
        />
      </div>
      {matches.map((item) => (
        <ComposerRadioMenuEntry
          key={item.room.roomId}
          label={item.badgeLabel}
          checked={item.room.roomId === targetId}
          before={<ThreadRoomAvatar item={item} />}
          onSelect={choose(() => onSelect(item.room.roomId))}
        />
      ))}
      {matches.length === 0 && (
        <Text size="T200" role="status" className={css.ComposerRoomSearch}>
          {t('allThreads.composer.noMatches')}
        </Text>
      )}
    </div>
  );
}

type Target = SpaceRoomItem & Pick<ThreadRoomItem, 'badgeLabel'>;

export function ComposerDestinationBar({
  target,
  rooms,
  previousRoomId,
  onSelect,
}: {
  target?: Target;
  rooms: readonly ThreadRoomItem[];
  previousRoomId?: string;
  /** No selection while the destination is held by an in-flight send. */
  onSelect?: (roomId: string) => void;
}) {
  const { t } = useTranslation();
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const targetId = target?.room.roomId;
  const postTo = (room: string) => t('allThreads.composer.postToRoom', { room });
  const label = t(target ? 'spaceThreads.composer.chooseRoomAria' : 'allThreads.scope.moveDraft');
  if (!target && (!onSelect || rooms.length === 0)) return null;

  const shortcutRooms =
    target && onSelect
      ? rooms.filter((item) => item.room.roomId !== targetId && !item.hasTrailingDisambiguator)
      : [];
  const recent = shortcutRooms.slice(0, 3);
  // Leave a way back after a manual switch, without changing the menu's ranked order.
  const previous = shortcutRooms.find(({ room }) => room.roomId === previousRoomId);
  if (previous && !recent.includes(previous)) recent[2] = previous;
  const recentLabel = t('allThreads.composer.recent');
  const face = target ? (
    <>
      <ThreadRoomAvatar item={target} size="control" />
      <Text as="span" size="B300" truncate {...ownDirectionLine}>
        {target.badgeLabel}
      </Text>
    </>
  ) : (
    <Text as="span" size="T200" truncate>
      {label}
    </Text>
  );

  return (
    <div
      className={recent.length > 0 ? css.ComposerDestinationFrame : undefined}
      style={{ maxInlineSize: '100%' }}
    >
      <div className={css.ComposerDestinations}>
        <div className={css.ComposerDestination}>
          {target && (
            <Text as="span" size="T200" priority="300" className={css.DestinationLabel}>
              {t('spaceThreads.composer.postTo')}
            </Text>
          )}
          {onSelect && rooms.length > 0 ? (
            <span className={css.DestinationPicker} data-space-composer-picker="true">
              <ComposerMenuButton
                label={label}
                icon={Icons.ChevronBottom}
                phoneSheetCloseLabel={phone ? t('sharedUi.textViewer.close') : undefined}
                face={{
                  content: face,
                  label: target ? postTo(target.badgeLabel) : label,
                  className: classNames(css.DestinationTrigger, ConversationTool),
                }}
                triggerButtonRef={triggerRef}
              >
                {({ choose }) => (
                  <DestinationOptions
                    rooms={rooms}
                    targetId={targetId}
                    choose={choose}
                    onSelect={onSelect}
                  />
                )}
              </ComposerMenuButton>
            </span>
          ) : (
            <span className={css.DestinationLocked}>{face}</span>
          )}
        </div>
        {onSelect && recent.length > 0 && (
          <div className={css.RecentDestinations} role="group" aria-label={recentLabel}>
            <Text as="span" size="T200" priority="300" className={css.DestinationLabel}>
              {recentLabel}
            </Text>
            <span className={css.RecentDestinationClock} aria-hidden="true">
              <Icon size="50" src={Icons.RecentClock} />
            </span>
            {recent.map((item) => (
              // eslint-disable-next-line mindroom/no-raw-button -- Recent destinations keep direct avatar and clipped label geometry as focus transfers.
              <button
                key={item.room.roomId}
                type="button"
                className={classNames(
                  kitButton({ tone: 'neutral', size: 'sm', fill: 'None' }),
                  css.RecentDestination
                )}
                aria-label={postTo(item.badgeLabel)}
                title={item.badgeLabel}
                onClick={() => {
                  // This button disappears (the selected room is no longer a shortcut).
                  triggerRef.current?.focus();
                  onSelect(item.room.roomId);
                }}
              >
                <ThreadRoomAvatar item={item} size="recent" />
                <Text
                  as="span"
                  size="T200"
                  className={css.RecentDestinationName}
                  truncate
                  {...ownDirectionLine}
                >
                  {item.badgeLabel}
                </Text>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
