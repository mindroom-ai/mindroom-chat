import type { EventTimeline, Room } from 'matrix-js-sdk';
import { Icon, Icons, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import { getReplyPreviewText } from '../../event-store/threads/threadMessagePreview';
import {
  observedRoomEvent,
  SENDER_IGNORED,
  useRoomEvent,
} from '../../event-store/cache/useRoomEvent';
import { getMemberDisplayName } from '../../matrix/room';
import { useSetting } from '../../preferences/useSetting';
import { settingsAtom } from '../../preferences/settings';
import { Time } from '../Time';
import { useOpenPin } from './useOpenPin';
import { getEligiblePinSender, getPinPreview } from './pinContent';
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
  linkedTimelines,
  isPinThreadHidden,
}: {
  room: Room;
  actor?: string | null;
  /** Omit the action line when the group already identifies the pin update. */
  at?: number;
  target: string;
  ignored: ReadonlySet<string>;
  linkedTimelines?: readonly EventTimeline[];
  isPinThreadHidden?: (id: string, threadRootId?: string) => boolean;
}) {
  const { t } = useTranslation();
  const result = useRoomEvent(room, target, undefined, {
    current: true,
    linkedTimelines,
    ignoredUsers: ignored,
  });
  const observation = result === SENDER_IGNORED ? null : result;
  const open = useOpenPin(room.roomId);
  // An unavailable read can use a validated local copy for navigation only, unless the
  // server refused the read because the sender is ignored.
  const known = result === null ? room.findEventById(target) : undefined;
  const threadRootId = (observedRoomEvent(observation) ?? known)?.threadRootId;
  // A detached reply can reveal its ignored root after the timeline has placed the card.
  const hidden = isPinThreadHidden?.(target, threadRootId);
  const preview = getPinPreview(room, hidden ? null : observation, ignored);
  const canOpenKnown =
    !hidden && !!known && known.getId() === target && !!getEligiblePinSender(room, known, ignored);
  const canOpen = canOpenKnown || preview.kind === 'message' || preview.kind === 'deleted';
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
    // eslint-disable-next-line mindroom/no-raw-button -- Pin history uses the whole card and makes only actionable rows tabbable.
    <button
      type="button"
      data-pin-history-card
      className={css.Card}
      aria-disabled={!canOpen}
      tabIndex={canOpen ? undefined : -1}
      onClick={() => {
        if (canOpen) open(target, threadRootId);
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
