import { useCallback } from 'react';
import type { SettingsModalState } from './settingsModal';
import { useOpenDestination } from './destinationContext';

export function useOpenSettings() {
  const open = useOpenDestination();
  return useCallback(
    ({ initialPage, initialSetting, requestId }: SettingsModalState = {}) => {
      open({
        destination: initialPage ? `settings/${initialPage}` : 'settings',
        params: initialSetting ? { setting: initialSetting } : undefined,
        settingsRequestId: requestId,
      });
    },
    [open]
  );
}
