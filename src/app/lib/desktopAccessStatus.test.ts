import { describe, expect, it } from 'vitest';
import { desktopComputerLabel, scopeDesktopAccessSnapshot } from './desktopAccessStatus';
import type { DesktopAccessSnapshot } from './desktopBridge';

const olderHelperSnapshot: DesktopAccessSnapshot = {
  accounts: {},
  availability: 'available',
  helperRunning: true,
  accountsKnown: true,
  helperError: null,
  helperVersion: null,
  permissions: {
    accessibility: 'unknown',
    screen_recording: 'unknown',
    gui_permissions_ready: false,
  },
  relaunchRequired: false,
  browserExtension: null,
  browserExtensionPeer: null,
  hostname: 'studio.local',
  platform: 'darwin',
};

describe('desktop computer identity', () => {
  it('preserves device-wide metadata even without an account slot, preferring the computer name', () => {
    const scoped = scopeDesktopAccessSnapshot(
      { ...olderHelperSnapshot, computer_name: 'Studio Mac' },
      'missing'
    );
    expect(scoped).toMatchObject({
      computer_name: 'Studio Mac',
      hostname: 'studio.local',
      platform: 'darwin',
      status: null,
    });
    expect(desktopComputerLabel(scoped)).toBe('Studio Mac');
    expect(desktopComputerLabel(olderHelperSnapshot)).toBe('studio.local');
    expect(desktopComputerLabel(null)).toBeUndefined();
  });
});
