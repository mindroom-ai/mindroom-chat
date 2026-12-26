import {
  desktopAccountApp,
  type DesktopAccountIdentity,
  type DesktopProfilesBridge,
} from '../lib/desktopBridge';

/** Check afresh before switching. An unreadable list falls back to this window. */
export async function openReportedAccountApp(
  profiles: DesktopProfilesBridge,
  account: DesktopAccountIdentity
): Promise<boolean> {
  const list = await profiles.list().catch(() => undefined);
  const id = list?.ok && desktopAccountApp(list.value.profiles, profiles.currentId, account);
  if (!id) return false;
  const result = await profiles.open(id);
  if (!result.ok) throw new Error(result.code);
  return true;
}
