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

export function PinHistoryCard({
  room,
  actor,
  at,
  target,
  ignored,
}: {
  room: Room;
  actor: string | null;
  at: number;
  target: string;
  ignored: ReadonlySet<string>;
}) {
  const { t } = useTranslation();
  const event = useRoomEvent(room, target, undefined, { current: true });
  const open = useOpenPin(room.roomId);
  const [hour24Clock] = useSetting(settingsAtom, 'hour24Clock');
  const [dateFormatString] = useSetting(settingsAtom, 'dateFormatString');
  const preview = getPinPreview(room, event, ignored);
  // A failed fetch can use the local sender and thread for the jump, never the preview body.
  const jumpEvent = event === null ? room.findEventById(target) : event;
  const canOpenUnavailable = event === null && !ignored.has(jumpEvent?.getSender() ?? '');
  const canOpen = canOpenUnavailable || preview.kind === 'message' || preview.kind === 'deleted';
  const actorName = actor && (getMemberDisplayName(room, actor) ?? actor);
  const label = actorName
    ? t('mindroomUi.messages.pinHistory.pinnedBy', { name: actorName })
    : t('mindroomUi.messages.pinHistory.pinned');
  let text: string;
  switch (preview.kind) {
    case 'message': {
      const author = getMemberDisplayName(room, preview.sender) ?? preview.sender;
      const snippet = getReplyPreviewText(room, preview.content, t);
      text = snippet
        ? t('mindroomUi.messages.pinHistory.previewBy', { author, preview: snippet })
        : t('mindroomUi.messages.pinHistory.messageBy', { author });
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
      <Icon src={Icons.Pin} size="100" aria-hidden />
      <Text as="span" className={css.Line} size="T200" truncate dir="auto">
        {label}
      </Text>
      <Time ts={at} hour24Clock={hour24Clock} dateFormatString={dateFormatString || undefined} />
      <Text as="span" className={css.Preview} size="T200" truncate dir="auto">
        {text}
      </Text>
    </button>
  );
}
