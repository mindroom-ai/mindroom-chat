import { KitButton } from '../../ui/kit/Button';
import { TextField } from '../../ui/kit/TextField';
import { FormEventHandler } from 'react';
import { Box, Icon, Icons, Spinner, Text } from 'folds';
import { useAtomValue } from 'jotai';
import { useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Page, PageContent, PageContentCenter, PageHeader } from '../../ui/page/Page';
import { PageScroll } from '../../ui/page/PageScroll';
import { RoomCard, RoomCardGrid } from '../RoomCard';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useMediaAuthentication } from '../../matrix/hooks/useMediaAuthentication';
import { ScreenSize, useScreenSizeContext } from '../../lib/hooks/useScreenSize';
import { PhoneBackButton } from '../../ui/page/PhoneBackButton';
import { EXPLORE_PATH } from '../../routes/paths';
import { useRoomNavigate } from '../../navigation/useRoomNavigate';
import { useRouteParam } from '../../navigation/useRoomRouteParams';
import { allRoomsAtom } from '../../matrix/state/roomList';
import { isDirectorySpace, readDirectoryRoomListing } from '../publicRoomDirectory';
import { renderTopicText } from './exploreRoomCard';
import * as css from './style.css';

const PAGE_LIMIT = 24;

/** The public room directory of a server, with search. */
export function PublicRooms() {
  const client = useMatrixClient();
  const useAuthentication = useMediaAuthentication();
  const { t } = useTranslation();
  const joinedRoomIds = useAtomValue(allRoomsAtom);
  const { navigateSpace, navigateRoom } = useRoomNavigate();
  const server = useRouteParam('server');
  const [searchParams, setSearchParams] = useSearchParams();
  const term = searchParams.get('term') ?? undefined;
  // Phones lead with the way back to the Explore list, so the title starts beside it.
  const phone = useScreenSizeContext() === ScreenSize.Mobile;

  const { data, isLoading, error } = useQuery({
    queryKey: ['public-rooms', server, term],
    queryFn: () =>
      client.publicRooms({
        server,
        limit: PAGE_LIMIT,
        filter: term ? { generic_search_term: term } : undefined,
      }),
  });

  const handleSearch: FormEventHandler<HTMLFormElement> = (event) => {
    event.preventDefault();
    const target = event.target as HTMLFormElement & { searchInput: HTMLInputElement };
    const value = target.searchInput.value.trim();
    setSearchParams(value ? { term: value } : {});
  };

  const rooms = data?.chunk ?? [];

  return (
    <Page>
      <PageScroll
        header={
          <PageHeader balance>
            <PhoneBackButton to={EXPLORE_PATH} />
            <Box
              grow="Yes"
              justifyContent={phone ? 'Start' : 'Center'}
              alignItems="Center"
              gap="200"
            >
              <Icon size="400" src={Icons.Server} />
              <Text as="h1" size="H3" truncate>
                {server}
              </Text>
            </Box>
          </PageHeader>
        }
      >
        <PageContent>
          <PageContentCenter>
            <Box direction="Column" gap="400">
              <Box as="form" onSubmit={handleSearch} gap="200">
                <Box grow="Yes">
                  <TextField
                    name="searchInput"
                    defaultValue={term}
                    placeholder={t('sharedUi.server.searchForKeyword')}
                    aria-label={t('sharedUi.server.searchForKeyword')}
                    size="lg"
                    before={<Icon size="200" src={Icons.Search} />}
                    style={{ flexGrow: 1 }}
                  />
                </Box>
                <KitButton fill="Solid" type="submit" size="xl">
                  <Text as="span" size="B400">
                    {t('sharedUi.server.search')}
                  </Text>
                </KitButton>
              </Box>
              {isLoading && (
                <Box justifyContent="Center">
                  <Spinner size="600" variant="Secondary" />
                </Box>
              )}
              {!!error && (
                <Box className={css.PublicRoomsError}>
                  <Text size="T300">
                    {t('sharedUi.explore.failedToLoadPublicRoomsPleaseTryAgain')}
                  </Text>
                </Box>
              )}
              {!isLoading && !error && rooms.length === 0 && (
                <Box className={css.RoomsInfoCard} justifyContent="Center">
                  <Text size="T300">{t('sharedUi.server.noCommunitiesFound')}</Text>
                </Box>
              )}
              {rooms.length > 0 && (
                <RoomCardGrid>
                  {rooms.map((room) => (
                    <RoomCard
                      key={room.room_id}
                      {...readDirectoryRoomListing(client, useAuthentication, room)}
                      roomIdOrAlias={room.canonical_alias ?? room.room_id}
                      allRooms={joinedRoomIds}
                      roomType={room.room_type}
                      viaServers={server ? [server] : undefined}
                      onView={isDirectorySpace(room) ? navigateSpace : navigateRoom}
                      renderTopicViewer={renderTopicText}
                    />
                  ))}
                </RoomCardGrid>
              )}
            </Box>
          </PageContentCenter>
        </PageContent>
      </PageScroll>
    </Page>
  );
}
