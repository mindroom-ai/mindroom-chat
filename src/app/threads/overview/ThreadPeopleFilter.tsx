import { useEffect, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import type { Room } from 'matrix-js-sdk';
import { removeHiddenChars } from 'matrix-js-sdk/lib/utils';
import { Avatar, Icon, Icons, Text } from 'folds';
import { UserAvatar } from '../../avatars/UserAvatar';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useMediaAuthentication } from '../../matrix/hooks/useMediaAuthentication';
import { getMxIdLocalPart, mxcUrlToHttp } from '../../matrix/matrix';
import { getMemberAvatarMxc, getMemberDisplayName, splitUserIdSuffix } from '../../matrix/room';
import { isTrustedMindroomResponder } from '../../matrix/protocol/agentTrustStore';
import { useAgentTrustVersion } from '../../matrix/hooks/useAgentTrustVersion';
import { ThreadFilterPanel } from './ThreadFilterDropdown';
import * as css from './ThreadFilterDropdown.css';
import {
  buildThreadPeopleActivity,
  matchesThreadPersonSearch,
} from '../../event-store/threads/threadPeopleFilter';
import type { ThreadRecord } from '../../event-store/threads/types';

type ThreadEntries = ReadonlyMap<string, { threadRecord: ThreadRecord }>;

function* entryRecords(entries: ThreadEntries) {
  for (const entry of entries.values()) yield entry.threadRecord;
}

// Both sources cover the scope before result filtering, not just the displayed cards.
export type ThreadPeopleFilterProps = (
  { room: Room; rooms?: never } | { rooms: readonly Room[]; room?: never }
) &
  (
    | { records: ReadonlyMap<string, ThreadRecord>; entries?: never }
    | { entries: ThreadEntries; records?: never }
  ) & {
    countPending?: boolean;
    selected: readonly string[] | undefined;
    /** Called when the list opens: its counts need every thread's writers. */
    onShown?: () => void;
    membersVersion?: number;
    onToggle: (userId: string) => void;
  };

type PersonOption = {
  userId: string;
  displayName: string;
  disambiguator?: string;
  avatarUrl?: string;
  agent: boolean;
  threadCount: number;
};

const normalizeDisplayNameKey = (name: string): string =>
  removeHiddenChars(name).normalize('NFKC').trim().toLocaleLowerCase();

const resolvePersonName = (rooms: readonly Room[], userId: string): string => {
  for (const room of rooms) {
    if (!room.getMember?.(userId)) continue;
    const name = getMemberDisplayName(room, userId);
    if (name) return name;
  }
  return (
    rooms.map((room) => getMemberDisplayName(room, userId)).find(Boolean) ??
    getMxIdLocalPart(userId) ??
    userId
  );
};

export const resolveSelectedPersonLabels = (rooms: readonly Room[], selected: readonly string[]) =>
  new Map(selected.map((id) => [id, resolvePersonName(rooms, id)]));

export function PeoplePanel({
  room,
  rooms,
  records,
  entries,
  countPending,
  selected,
  onShown,
  membersVersion,
  onToggle,
}: ThreadPeopleFilterProps) {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const trustVersion = useAgentTrustVersion(room?.roomId);
  const authenticatedMedia = useMediaAuthentication();
  useEffect(() => {
    onShown?.();
  }, [onShown]);

  const lookupRooms = useMemo<readonly Room[]>(() => rooms ?? (room ? [room] : []), [room, rooms]);

  // One pass over the room's threads while the panel is open, again only when they change.
  const activity = useMemo(
    () => buildThreadPeopleActivity(entries ? entryRecords(entries) : records.values()),
    [entries, records]
  );
  const toOption = (userId: string, threadCount: number): PersonOption => {
    let avatarMxc: string | undefined;
    for (const candidate of lookupRooms) {
      if (!candidate.getMember?.(userId)) continue;
      if (!avatarMxc) avatarMxc = getMemberAvatarMxc(candidate, userId) || undefined;
      if (avatarMxc) break;
    }
    return {
      userId,
      displayName: resolvePersonName(lookupRooms, userId),
      avatarUrl: avatarMxc
        ? (mxcUrlToHttp(mx, avatarMxc, authenticatedMedia, 32, 32, 'crop') ?? undefined)
        : undefined,
      agent: lookupRooms.some((candidate) =>
        isTrustedMindroomResponder(userId, candidate.myUserId, candidate)
      ),
      threadCount,
    };
  };
  const listed = useMemo(
    () => {
      void [membersVersion, trustVersion];
      return activity.map((person) => toOption(person.userId, person.threadCount));
    },
    // toOption reads only these.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [activity, lookupRooms, mx, authenticatedMedia, membersVersion, trustVersion]
  );
  // A chosen person no thread shows any more stays listed, so the choice can be undone.
  const listedIds = new Set(listed.map((person) => person.userId));
  const rawPeople = [
    ...listed,
    ...(selected ?? []).filter((userId) => !listedIds.has(userId)).map((id) => toOption(id, 0)),
  ];
  const splitPeople = rawPeople.map((person) => {
    const [baseName, existingSuffix] = splitUserIdSuffix(person.displayName, person.userId);
    return { person, baseName, existingSuffix, key: normalizeDisplayNameKey(baseName) };
  });
  const nameCounts = new Map<string, number>();
  splitPeople.forEach(({ key }) => {
    nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
  });
  const people = splitPeople.map(({ person, baseName, existingSuffix, key }) =>
    existingSuffix || (nameCounts.get(key) ?? 0) > 1
      ? { ...person, displayName: baseName, disambiguator: person.userId }
      : person
  );
  const chosen = new Set(selected);

  return (
    <ThreadFilterPanel
      name="people"
      optionAttribute="data-person-option"
      searchLabel={t('mindroomUi.threads.threadPeopleFilter.search')}
      noMatchLabel={t('mindroomUi.threads.threadPeopleFilter.noMatch')}
      options={(query) =>
        people
          .filter((person) => matchesThreadPersonSearch(person, query))
          .map((person) => ({
            id: person.userId,
            checked: chosen.has(person.userId),
            count: countPending ? 0 : person.threadCount,
            content: (
              <>
                <Avatar size="200" radii="Pill">
                  <UserAvatar
                    userId={person.userId}
                    src={person.avatarUrl}
                    alt=""
                    renderFallback={() => <Icon size="50" src={Icons.User} filled />}
                  />
                </Avatar>
                <Text as="span" size="T300" truncate className={css.Name}>
                  {person.displayName}
                </Text>
                {person.disambiguator && (
                  <Text
                    as="span"
                    size="T200"
                    truncate
                    dir="ltr"
                    className={css.Disambiguator}
                    data-person-disambiguator="true"
                  >
                    {person.disambiguator}
                  </Text>
                )}
                {person.agent && (
                  <Text as="span" size="L400" className={css.Marker}>
                    {t('threadActions.agent')}
                  </Text>
                )}
              </>
            ),
          }))
      }
      onToggle={onToggle}
    />
  );
}
