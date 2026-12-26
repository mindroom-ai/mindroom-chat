import { useOpenDestination } from '../../navigation/destinationContext';
import { useAtomValue } from 'jotai';
import { useNavigate } from 'react-router-dom';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useClientConfig } from '../../config/useClientConfig';
import { ScreenSize, useScreenSizeContext } from '../../lib/hooks/useScreenSize';
import { useNavToActivePathAtom } from '../../routes/useNavToActivePath';
import { getMxIdServer } from '../../matrix/matrix';
import { getExploreServerPath, joinPathComponent } from '../../routes/pathUtils';

/**
 * Opens Explore where it was left, else at the featured communities when the deployment opens
 * them first, else at the account's own server. On phones it opens the Explore list itself.
 */
export function useOpenExplore(): () => void {
  const client = useMatrixClient();
  const navigate = useNavigate();
  const openDestination = useOpenDestination();
  const isMobile = useScreenSizeContext() === ScreenSize.Mobile;
  const { featuredCommunities } = useClientConfig();
  const navToActivePath = useAtomValue(useNavToActivePathAtom());

  return () => {
    if (isMobile) {
      openDestination({ destination: 'page/explore' });
      return;
    }
    const lastPath = navToActivePath.get('explore');
    if (lastPath) {
      void navigate(joinPathComponent(lastPath));
      return;
    }
    if (featuredCommunities?.openAsDefault) {
      openDestination({ destination: 'page/explore/featured' });
      return;
    }
    const server = getMxIdServer(client.getUserId() ?? '');
    if (server) void navigate(getExploreServerPath(server));
    else openDestination({ destination: 'page/explore/featured' });
  };
}
