import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import type { Relations, Room } from 'matrix-js-sdk';
import { Box, Icon, IconButton, Icons } from 'folds';
import classNames from 'classnames';
import { MenuEntry } from '../../ui/MenuEntry';
import { IconTooltip } from '../../ui/IconTooltip';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useRelevantImagePacks } from '../../emoji/useImagePacks';
import { AuthenticatedImage } from '../../avatars/AuthenticatedImage';
import { mxcUrlToHttp } from '../../matrix/mediaUrl';
import { useMediaAuthentication } from '../../matrix/hooks/useMediaAuthentication';
import { ImageUsage } from '../../emoji/custom/types';
import { useRecentEmoji } from '../../emoji/useRecentEmoji';
import { type RecentEmoji, withQuickReactionDefaults } from '../../emoji/recent-emoji-list';
import { useEmojiData } from '../../emoji/emojiData';
import { emojiSkinToneAtom } from '../../emoji/emojiSkinTone';
import { ownReactionKey } from './reactionToggle';
import { useRelationsUpdates } from './useRelationsUpdates';
import { ReactionsDialog } from './ReactionViewer';
import * as css from '../styles.css';
import { MIN_QUICK_REACTION_WIDTH } from '../layout/config';

const MENU_QUICK_REACTION_COUNT = 4;
const TOOLBAR_QUICK_REACTION_COUNT = 3;

/** Toggles a reaction by its exact key. Free-text picks opt out of recording usage. */
export type ReactionHandler = (key: string, shortcode?: string, recordUsage?: boolean) => void;

type QuickReactionProps = {
  label: string;
  onSelect: () => void;
  children: ReactNode;
};

function QuickReaction({ label, onSelect, children }: QuickReactionProps) {
  return (
    <IconButton
      // One of the message menu's rows.
      role="menuitem"
      className={css.MessageQuickReaction}
      size="300"
      radii="300"
      variant="SurfaceVariant"
      aria-label={label}
      title={label}
      onClick={onSelect}
    >
      {children}
    </IconButton>
  );
}

function QuickReactionItems({
  items,
  onReaction,
  toolbar,
  placeholder,
  relations,
}: {
  items: RecentEmoji[];
  onReaction: ReactionHandler;
  toolbar?: boolean;
  placeholder?: boolean;
  relations?: Relations;
}) {
  const client = useMatrixClient();
  const authenticatedMedia = useMediaAuthentication();
  const emojiData = useEmojiData();
  return items.map((emoji) => {
    const custom = 'url' in emoji;
    const key = custom ? emoji.url : emoji.unicode;
    if (placeholder) return <span key={key} className={css.MessageToolbarButton} />;
    const label = custom
      ? emoji.shortcode
      : (('label' in emoji ? emoji.label : emojiData?.getEmojiByUnicode(key)?.label) ?? key);
    const activeKey = toolbar ? ownReactionKey(relations, key, client.getUserId()) : undefined;
    const onSelect = () => onReaction(activeKey ?? key, custom ? emoji.shortcode : undefined);
    // Use original media: Tuwunel's default thumbnails flatten animated emoji.
    const glyph = custom ? (
      <AuthenticatedImage
        client={client}
        src={mxcUrlToHttp(client, key, authenticatedMedia) ?? key}
        loading="lazy"
        alt={label}
        className={css.MessageQuickReactionImage}
      />
    ) : (
      <span aria-hidden="true" className={css.MessageQuickReactionGlyph}>
        {key}
      </span>
    );
    return toolbar ? (
      <IconTooltip key={key} position="Top" label={label}>
        {(tooltipRef) => (
          <IconButton
            ref={tooltipRef}
            className={classNames(css.MessageToolbarButton, css.MessageToolbarQuickReaction)}
            variant="SurfaceVariant"
            fill="None"
            aria-label={label}
            aria-pressed={!!activeKey}
            onClick={onSelect}
          >
            {glyph}
          </IconButton>
        )}
      </IconTooltip>
    ) : (
      <QuickReaction key={key} label={label} onSelect={onSelect}>
        {glyph}
      </QuickReaction>
    );
  });
}

/** The hover pill keeps its original reaction choices until it closes. */
export function MessageToolbarQuickReactions({
  rowRef,
  imagePackRooms,
  relations,
  onReaction,
  trailingSeparator,
  readingFit,
}: {
  rowRef: RefObject<HTMLElement | null>;
  imagePackRooms: Room[];
  relations?: Relations;
  onReaction: ReactionHandler;
  trailingSeparator?: boolean;
  readingFit?: boolean;
}) {
  const client = useMatrixClient();
  const packs = useRelevantImagePacks(ImageUsage.Emoticon, imagePackRooms);
  const ranked = useRecentEmoji(client, TOOLBAR_QUICK_REACTION_COUNT, packs);
  const tone = useAtomValue(emojiSkinToneAtom);
  const [items] = useState(() => withQuickReactionDefaults(ranked, tone));
  const stripRef = useRef<HTMLDivElement>(null);
  const [fits, setFits] = useState(false);
  const measureOwnFit = readingFit === undefined;
  useRelationsUpdates(relations);
  useLayoutEffect(() => {
    if (!measureOwnFit) return undefined;
    const row = rowRef.current;
    const strip = stripRef.current;
    const toolbar = strip?.closest('[data-message-toolbar]')?.parentElement;
    if (!row || !strip || !toolbar) return undefined;
    const measure = () => {
      const rowWidth = row.getBoundingClientRect().width;
      if (rowWidth < MIN_QUICK_REACTION_WIDTH) {
        setFits(false);
        return;
      }
      // Lay out the full pill for measurement, then restore visibility before paint.
      const hidden = strip.hidden;
      strip.hidden = false;
      const width = toolbar.getBoundingClientRect().width;
      const inset = parseFloat(getComputedStyle(toolbar).insetInlineEnd) || 0;
      strip.hidden = hidden;
      setFits(width + inset <= rowWidth);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    // Optional controls and Page Zoom can resize the pill while the row keeps its width.
    observer.observe(toolbar);
    return () => observer.disconnect();
  }, [rowRef, measureOwnFit]);
  return (
    <div
      ref={stripRef}
      className={css.MessageToolbarQuickReactionStrip}
      data-reading-action={measureOwnFit ? undefined : 'quick'}
      hidden={measureOwnFit && !fits}
    >
      <QuickReactionItems
        items={items}
        onReaction={onReaction}
        toolbar
        placeholder={readingFit === false}
        relations={relations}
      />
      {trailingSeparator && <span aria-hidden="true" className={css.MessageToolbarSeparator} />}
    </div>
  );
}

/** The message menu's four frecency-ranked emoji, Unicode and custom. */
export function MessageQuickReactions({
  imagePackRooms,
  onReaction,
  onAddReaction,
}: {
  imagePackRooms: Room[];
  /** Called with the chosen emoji; custom emoji come from the packs of `imagePackRooms`. */
  onReaction: ReactionHandler;
  /** Opens the full emoji picker at the strip's end, or as a fallback row when recent is empty. */
  onAddReaction?: () => void;
}) {
  const { t } = useTranslation();
  const client = useMatrixClient();
  const packs = useRelevantImagePacks(ImageUsage.Emoticon, imagePackRooms);
  const recent = useRecentEmoji(client, MENU_QUICK_REACTION_COUNT, packs);

  if (recent.length === 0) {
    if (!onAddReaction) return null;
    return (
      <MenuEntry
        label={t('mindroomUi.messages.mindroomMessage.addReaction')}
        icon={Icons.SmilePlus}
        onSelect={onAddReaction}
      />
    );
  }

  return (
    <Box alignItems="Center" justifyContent="Center" gap="100">
      <QuickReactionItems items={recent} onReaction={onReaction} />
      {onAddReaction && (
        <QuickReaction
          label={t('mindroomUi.messages.mindroomMessage.addReaction')}
          onSelect={onAddReaction}
        >
          <Icon size="100" src={Icons.SmilePlus} />
        </QuickReaction>
      )}
    </Box>
  );
}

/** "View reactions": every reaction on the message and who sent it. */
export function MessageAllReactionItem({
  room,
  relations,
  onClose,
}: {
  room: Room;
  relations: Relations;
  onClose?: () => void;
}) {
  const { t } = useTranslation();
  const [viewing, setViewing] = useState(false);

  // Leaving the viewer also closes the message menu it was opened from.
  const stopViewing = () => {
    setViewing(false);
    onClose?.();
  };

  return (
    <>
      <ReactionsDialog room={room} relations={relations} open={viewing} onDismiss={stopViewing} />
      <MenuEntry
        label={t('mindroomUi.messages.messageReactionActions.viewReactions')}
        icon={Icons.Smile}
        aria-haspopup="dialog"
        aria-expanded={viewing}
        onSelect={() => setViewing(true)}
      />
    </>
  );
}
