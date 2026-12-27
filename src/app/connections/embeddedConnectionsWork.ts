import { isConnectionsPath } from '../routes/pathUtils';

// The embedded vendor UI portals Radix dialogs inside its host, outside Chat's dialog slots.
// It also mounts inline editor forms; protect either owner without inspecting its fields.
const VENDOR_WORK = '[data-connections-overlays] [role="dialog"][data-state="open"], form';

export function hasEmbeddedConnectionsWork(pathname: string): boolean {
  if (!isConnectionsPath(pathname)) return false;
  return Array.from(document.querySelectorAll('[data-embedded-connections]')).some(
    (host) => !host.closest('[inert]') && host.querySelector(VENDOR_WORK) !== null
  );
}
