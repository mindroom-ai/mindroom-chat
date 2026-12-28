import { isConnectionsPath } from '../routes/pathUtils';

// The embedded vendor UI portals Radix dialogs inside its host, outside Chat's dialog slots.
// It also mounts inline editor forms; protect either owner without inspecting its fields.
const VENDOR_WORK = '[data-connections-overlays] [role="dialog"][data-state="open"], form';

export function hasEmbeddedConnectionsWork(pathname: string): boolean {
  if (!isConnectionsPath(pathname)) return false;
  // The phone drawer makes the active page inert, but Connections still owns its work.
  const host = document.querySelector('[data-embedded-connections]');
  return Boolean(host?.querySelector(VENDOR_WORK));
}
