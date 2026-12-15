import type { Room } from 'matrix-js-sdk';
import { Icon, Icons, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import { getReplyPreviewText } from '../../event-store/threads/threadMessagePreview';
import { useRoomEvent } from '../../event-store/cache/useRoomEvent';
import { getMemberDisplayName } from '../../matrix/room';
import { useSetting } from '../../preferences/useSetting';
import { settingsAtom } from '../../preferences/settings';
import { Time } from '../Time';
import { useOpenPin } from './useOpenPin';
import { getPinPreview } from './pinContent';
import * as css from './PinHistoryCard.css';

export function PinHistoryTime({ at }: { at: number }) {
  const [hour24Clock] = useSetting(settingsAtom, 'hour24Clock');
  const [dateFormatString] = useSetting(settingsAtom, 'dateFormatString');
  return (
    <Time
      ts={at}
      hour24Clock={hour24Clock}
      dateFormatString={dateFormatString || undefined}
      dir="auto"
      className={css.Stamp}
    />
  );
}

export function PinHistoryCard({
  room,
  actor,
  at,
  target,
  ignored,
}: {
  room: Room;
  actor?: string | null;
  /** Omit the action line when the group already identifies the pin update. */
  at?: number;
  target: string;
  ignored: ReadonlySet<string>;
}) {
  const { t } = useTranslation();
  const event = useRoomEvent(room, target, undefined, { current: true });
  const open = useOpenPin(room.roomId);
  const preview = getPinPreview(room, event, ignored);
  // A failed fetch can use the local sender and thread for the jump, never the preview body.
  const jumpEvent = event === null ? room.findEventById(target) : event;
  const canOpenUnavailable = event === null && !ignored.has(jumpEvent?.getSender() ?? '');
  const canOpen = canOpenUnavailable || preview.kind === 'message' || preview.kind === 'deleted';
  const actorName = actor && (getMemberDisplayName(room, actor) ?? actor);
  const label = actorName
    ? t('mindroomUi.messages.pinHistory.pinnedBy', { name: actorName })
    : t('mindroomUi.messages.pinHistory.pinned');
  let quoteAuthor: string | undefined;
  let text: string;
  switch (preview.kind) {
    case 'message': {
      const author = getMemberDisplayName(room, preview.sender) ?? preview.sender;
      const snippet = getReplyPreviewText(room, preview.content, t);
      quoteAuthor = snippet ? author : undefined;
      text = snippet || t('mindroomUi.messages.pinHistory.messageBy', { author });
      break;
    }
    case 'deleted':
      text = t('sharedUi.fallbackContent.thisMessageHasBeenDeleted');
      break;
    case 'loading':
      text = t('mindroomUi.messages.pinHistory.loading');
      break;
    default:
      text = t('mindroomUi.messages.pinHistory.unavailable');
  }
  return (
    <button
      type="button"
      data-pin-history-card
      className={css.Card}
      aria-disabled={!canOpen}
      tabIndex={canOpen ? undefined : -1}
      onClick={() => {
        if (canOpen) open(target, jumpEvent?.threadRootId);
      }}
    >
      {at !== undefined && (
        <>
          <Icon className={css.Pin} src={Icons.Pin} size="100" aria-hidden />
          <span className={css.Meta}>
            <Text as="span" size="T200" priority="300" truncate dir="auto">
              {label}
            </Text>{' '}
            <PinHistoryTime at={at} />
          </span>
        </>
      )}
      <span className={css.Quote}>
        {quoteAuthor && (
          <>
            <Text as="bdi" className={css.Author} size="T300" truncate>
              {quoteAuthor}
            </Text>{' '}
          </>
        )}
        <Text as="bdi" size="T300" truncate>
          {text}
        </Text>
      </span>
    </button>
  );
}
