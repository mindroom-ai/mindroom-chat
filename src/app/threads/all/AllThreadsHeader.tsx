import { Box, Icon, Icons, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import type { Room } from 'matrix-js-sdk';
import { useSpaceAvatarSrc } from '../../avatars/SpaceAvatar';
import { ScreenSize, useScreenSizeContext } from '../../lib/hooks/useScreenSize';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useRoomName } from '../../matrix/hooks/useRoomMeta';
import { getCanonicalAliasOrRoomId } from '../../matrix/matrix';
import { getSpaceLobbyPath, getSpacePath, getSpaceThreadsPath } from '../../routes/pathUtils';
import { HOME_PATH } from '../../routes/paths';
import { revealDirectionControls } from '../../ui/directional';
import { PageHeader } from '../../ui/page/Page';
import { PageHeaderIconLink } from '../../ui/page/PageHeaderIconLink';
import { PhoneBackButton } from '../../ui/page/PhoneBackButton';
import * as overviewCss from '../overview/RoomThreadOverview.css';
import { SpaceSwitcher, SpaceSwitcherProfile } from './SpaceSwitcher';
import type { AllThreadsScope } from './roomCatalog';
import * as css from './SpaceThreads.css';

type Counts = { activeRoomCount?: number; totalRoomCount?: number };
type AllThreadsHeaderProps = Counts & {
  scope: AllThreadsScope;
  showSpaceSwitcher?: boolean;
  needsYouOutside?: string;
};

function RoomCount({ activeRoomCount, totalRoomCount }: Counts) {
  const { t } = useTranslation();
  if (totalRoomCount === undefined || activeRoomCount === undefined) return null;
  return (
    <Text as="span" size="T200" className={css.HeaderBadge} data-space-rooms-badge="true">
      {activeRoomCount === totalRoomCount
        ? t('spaceThreads.header.roomsCount', { count: totalRoomCount })
        : t('spaceThreads.header.roomsFiltered', {
            active: activeRoomCount,
            total: totalRoomCount,
          })}
    </Text>
  );
}

function SpaceHeading({
  space,
  showSpaceSwitcher,
  ...counts
}: Counts & {
  space: Room;
  showSpaceSwitcher: boolean;
}) {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const mobile = useScreenSizeContext() === ScreenSize.Mobile;
  const navigate = useNavigate();
  const name = revealDirectionControls(useRoomName(space));
  const avatarSrc = useSpaceAvatarSrc(space);
  const idOrAlias = getCanonicalAliasOrRoomId(mx, space.roomId);
  const spacePath = getSpacePath(idOrAlias);
  const overviewPath = getSpaceLobbyPath(idOrAlias);
  const openedFrom =
    idOrAlias === space.roomId
      ? [overviewPath]
      : [overviewPath, getSpacePath(space.roomId), getSpaceLobbyPath(space.roomId)];
  const overviewLabel = t('sharedUi.space.overview');
  const Profile = showSpaceSwitcher ? SpaceSwitcher : SpaceSwitcherProfile;
  return (
    <>
      <PhoneBackButton to={spacePath} openedFrom={openedFrom} />
      <Box grow="Yes" alignItems="Center" gap="200" style={{ minInlineSize: 0 }}>
        <Profile scope={{ kind: 'space', space }} title={name} avatarSrc={avatarSrc} />
        <RoomCount {...counts} />
      </Box>
      {mobile ? (
        <PageHeaderIconLink label={overviewLabel} icon={Icons.Category} to={overviewPath} />
      ) : (
        // eslint-disable-next-line mindroom/no-raw-button -- The desktop header action reuses the sort surface and its default gap-based touch reach.
        <button
          type="button"
          className={overviewCss.SortButton}
          onClick={() => void navigate(overviewPath)}
        >
          <span className={overviewCss.ButtonFace}>
            <Icon size="100" src={Icons.Category} aria-hidden="true" />
            <Text as="span" size="T200">
              {overviewLabel}
            </Text>
          </span>
        </button>
      )}
    </>
  );
}

function OutsideHeading({ spaceId }: { spaceId: string }) {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const space = mx.getRoom(spaceId);
  const spaceName = revealDirectionControls(space?.name ?? spaceId);
  const spaceAddress = getCanonicalAliasOrRoomId(mx, spaceId);
  return (
    <>
      <PhoneBackButton
        to={getSpacePath(spaceAddress)}
        openedFrom={[getSpaceThreadsPath(spaceAddress), getSpaceThreadsPath(spaceId)]}
      />
      <Box grow="Yes" direction="Column" style={{ minInlineSize: 0 }}>
        <Text as="h1" size="H5" truncate>
          {t('threadNav.live.outsideTitle')}
        </Text>
        <Text as="span" size="T200" priority="300" truncate>
          {t('threadNav.live.outsideSpace', { spaceName })}
        </Text>
      </Box>
      <PageHeaderIconLink
        label={t('featureUi.spaceNav.allThreadsIn', { name: spaceName })}
        icon={Icons.Thread}
        to={getSpaceThreadsPath(spaceAddress)}
      />
    </>
  );
}

export function AllThreadsHeader({
  scope,
  showSpaceSwitcher = true,
  needsYouOutside,
  ...counts
}: AllThreadsHeaderProps) {
  const { t } = useTranslation();
  const mobile = useScreenSizeContext() === ScreenSize.Mobile;
  return (
    <PageHeader balance={mobile}>
      <Box grow="Yes" alignItems="Center" gap="200" style={{ minInlineSize: 0 }}>
        {needsYouOutside ? (
          <OutsideHeading spaceId={needsYouOutside} />
        ) : scope.kind === 'space' ? (
          <SpaceHeading space={scope.space} showSpaceSwitcher={showSpaceSwitcher} {...counts} />
        ) : (
          <>
            <PhoneBackButton to={HOME_PATH} />
            <SpaceSwitcher scope={scope} title={t('home.recent.allThreads')} />
            <RoomCount {...counts} />
          </>
        )}
      </Box>
    </PageHeader>
  );
}
