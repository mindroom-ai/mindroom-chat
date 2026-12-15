import { Icon, Icons, Text } from 'folds';
import type { MatrixEvent, Room } from 'matrix-js-sdk';
import { useTranslation } from 'react-i18next';
import type { ThreadConnection } from '../../event-store/thread-links/threadLinkEvidence';
import { threadLinkIndex } from '../../event-store/thread-links/threadLinkIndex';
import { getLocalizedThreadMessagePreviewText } from '../../event-store/threads/threadMessagePreview';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useRoomNavigate } from '../../navigation/useRoomNavigate';
import { ownDirectionLine } from '../../ui/directional';
import { KitButton } from '../../ui/kit/Button';
import { useThreadTitle } from '../fork/ThreadForkDivider';
import { distinctThreadLinkJumps, type ThreadLinkJump } from './threadLinkJumps';
import * as css from './ThreadLinks.css';

type NumberedJump = ThreadLinkJump & { ordinal: number | undefined };
export function threadOriginsByEvent(links: readonly ThreadConnection[]) {
  const byEvent = new Map<string, { above: ThreadLinkJump[]; below: ThreadLinkJump[] }>();
  for (const { other, evidence } of links) {
    for (const item of evidence) {
      if (item.kind !== 'started' && item.kind !== 'sent') continue;
      const row = byEvent.get(item.here) ?? { above: [], below: [] };
      (item.outgoing ? row.below : row.above).push({ other, item });
      byEvent.set(item.here, row);
    }
  }
  return byEvent;
}

function OriginChip({ other, item, ordinal }: NumberedJump) {
  const mx = useMatrixClient();
  const index = threadLinkIndex(mx);
  const root = index.root(other);
  const room = root && mx.getRoom(other.roomId);
  return room && root ? (
    <JoinedOriginChip other={other} item={item} ordinal={ordinal} room={room} root={root} />
  ) : null;
}

function JoinedOriginChip({
  other,
  item,
  ordinal,
  room,
  root,
}: NumberedJump & { room: Room; root: MatrixEvent }) {
  const { t, i18n } = useTranslation();
  const mx = useMatrixClient();
  const index = threadLinkIndex(mx);
  const { navigateRoomThread } = useRoomNavigate();
  const title = useThreadTitle(room, other.threadId, root, undefined);
  const reason =
    item.kind === 'started'
      ? item.outgoing
        ? 'started'
        : 'startedFrom'
      : item.outgoing
        ? 'sent'
        : 'sentFrom';
  const label = t(`threadLinks.marker.${reason}`, { title });
  const target = ordinal !== undefined && index.event(other.roomId, item.there);
  const preview =
    target &&
    (getLocalizedThreadMessagePreviewText(index.currentContent(other.roomId, target), t) ??
      new Date(target.getTs()).toLocaleString(i18n.language));
  return (
    <KitButton
      size="sm"
      fill="Soft"
      data-thread-origin={reason}
      className={css.MarkerButton}
      title={preview || label}
      before={<Icon src={Icons.Link} size="100" aria-hidden />}
      onClick={() => {
        if (index.locate(other.roomId, item.there, other.threadId)) {
          navigateRoomThread(other.roomId, other.threadId, item.there, {
            preserveOverviewOrigin: true,
          });
        }
      }}
    >
      <span className={css.MarkerText}>
        <span className={css.MarkerTitle}>
          {ordinal !== undefined && <bdi>{ordinal.toLocaleString(i18n.language)}</bdi>}
          <Text as="span" truncate {...ownDirectionLine}>
            {label}
          </Text>
        </span>
        {preview && (
          <Text as="span" size="T200" priority="300" truncate {...ownDirectionLine}>
            {preview}
          </Text>
        )}
      </span>
    </KitButton>
  );
}

export function ThreadOriginChips({ jumps }: { jumps: readonly ThreadLinkJump[] }) {
  return (
    <div className={css.Markers}>
      {distinctThreadLinkJumps(jumps).map(({ key, other, item, ordinal }) => (
        <OriginChip key={key} other={other} item={item} ordinal={ordinal} />
      ))}
    </div>
  );
}
