import { Icon, Icons, Text } from 'folds';
import type { MatrixEvent, Room } from 'matrix-js-sdk';
import { useTranslation } from 'react-i18next';
import {
  endpointKey,
  type LinkEvidence,
  type ThreadConnection,
  type ThreadEndpoint,
} from '../../event-store/thread-links/threadLinkEvidence';
import { threadLinkIndex } from '../../event-store/thread-links/threadLinkIndex';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useRoomNavigate } from '../../navigation/useRoomNavigate';
import { ownDirectionLine } from '../../ui/directional';
import { KitButton } from '../../ui/kit/Button';
import { useThreadTitle } from '../fork/ThreadForkDivider';
import * as css from './ThreadLinks.css';

type OriginJump = { other: ThreadEndpoint; item: LinkEvidence };
export function threadOriginsByEvent(links: readonly ThreadConnection[]) {
  const byEvent = new Map<string, { above: OriginJump[]; below: OriginJump[] }>();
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

function OriginChip({ other, item }: OriginJump) {
  const mx = useMatrixClient();
  const index = threadLinkIndex(mx);
  const root = index.root(other);
  const room = root && mx.getRoom(other.roomId);
  return room && root ? (
    <JoinedOriginChip other={other} item={item} room={room} root={root} />
  ) : null;
}

function JoinedOriginChip({
  other,
  item,
  room,
  root,
}: OriginJump & { room: Room; root: MatrixEvent }) {
  const { t } = useTranslation();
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
  return (
    <KitButton
      size="sm"
      fill="Soft"
      data-thread-origin={reason}
      title={label}
      before={<Icon src={Icons.Link} size="100" aria-hidden />}
      onClick={() => {
        if (index.locate(other.roomId, item.there, other.threadId)) {
          navigateRoomThread(other.roomId, other.threadId, item.there, {
            preserveOverviewOrigin: true,
            returnToOrigin: true,
          });
        }
      }}
    >
      <Text as="span" truncate {...ownDirectionLine}>
        {label}
      </Text>
    </KitButton>
  );
}

export function ThreadOriginChips({ jumps }: { jumps: readonly OriginJump[] }) {
  return (
    <div className={css.Markers}>
      {jumps.map(({ other, item }) => (
        <OriginChip
          key={JSON.stringify([endpointKey(other), item.kind, item.there])}
          other={other}
          item={item}
        />
      ))}
    </div>
  );
}
