import { sameDesktopAccount } from '../../lib/desktopBridge';
import { desktopBridge } from '../../lib/nativeShell';
import { isAllowedHomeserverBaseUrl, type AutoDiscoveryInfo } from '../../matrix/cs-api';

/** Only a validated move in the desktop registry may bypass well-known discovery. */
export async function resolveDesktopMoveServer(
  baseUrl: string,
  userId: string
): Promise<AutoDiscoveryInfo | undefined> {
  const profiles = desktopBridge()?.profiles;
  if (!profiles || !isAllowedHomeserverBaseUrl(baseUrl)) return undefined;
  const result = await profiles.list();
  if (!result.ok) return undefined;
  const move = result.value.profiles.find(({ id }) => id === profiles.currentId)?.moving;
  return move && sameDesktopAccount(move, { baseUrl, userId })
    ? { 'm.homeserver': { base_url: move.baseUrl } }
    : undefined;
}
