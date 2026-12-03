import type { DesktopAccessSnapshot } from './desktopBridge';

/** Saved Full Access consent is not a live grant. Only the paired controller's lease counts. */
export const fullAccessControlState = (
  snapshot: DesktopAccessSnapshot | null,
  controllerKey: string
): 'active' | 'paused' | null => {
  const status = snapshot?.status;
  if (
    !snapshot?.helperRunning ||
    !snapshot.permissions.gui_permissions_ready ||
    snapshot.consent[controllerKey]?.mode !== 'full' ||
    !status?.config.enabled ||
    (status.bridge.state !== 'observe_only' && status.bridge.state !== 'control')
  ) {
    return null;
  }
  const grant = status.authority.controllers[controllerKey];
  return status.bridge.state === 'control' &&
    grant?.control_available &&
    grant.control_scope === 'computer'
    ? 'active'
    : 'paused';
};
