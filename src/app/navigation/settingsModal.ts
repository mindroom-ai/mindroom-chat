import { atom, type createStore } from 'jotai';
import type { ResolvedDestination } from '../destinations/destinationRegistry';
import type { SettingsPageId } from '../preferences/settingsRegistry';
import { SettingsPage } from './settingsPages';

export type SettingsModalState = {
  initialPage?: SettingsPage;
  /** A setting on that page that the dialog scrolls to, highlights and focuses. */
  initialSetting?: string;
  requestId?: string;
};

export const settingsModalAtom = atom<SettingsModalState | undefined>(undefined);

/** Opens or reveals a tile without changing the contents of Settings. */
export function openSettingsDestination(
  store: ReturnType<typeof createStore>,
  target: ResolvedDestination,
  requestId?: string
): boolean {
  const { kind } = target.definition;
  if (kind !== 'settings_root' && kind !== 'settings_page') return false;
  store.set(settingsModalAtom, (previous) => ({
    initialPage: target.settingPage,
    initialSetting: target.params.setting,
    requestId:
      requestId ?? (previous?.requestId === 'destination:1' ? 'destination:2' : 'destination:1'),
  }));
  return true;
}

export const SETTINGS_PAGE_RECOVERY_COOLDOWN_MS = 60_000;

export type LastSettingsPage = { page: SettingsPageId; closedAt: number };

export const getRecoverableSettingsPage = (
  last: LastSettingsPage | undefined,
  now: number = Date.now()
): SettingsPageId | undefined => {
  if (last === undefined) return undefined;
  const elapsed = now - last.closedAt;
  return elapsed >= 0 && elapsed <= SETTINGS_PAGE_RECOVERY_COOLDOWN_MS ? last.page : undefined;
};

let activeSettingsStepBack: (() => void) | undefined;

/** Registers a mobile Settings subpage back action until the returned cleanup runs. */
export const registerSettingsStepBack = (stepBack: () => void): (() => void) => {
  activeSettingsStepBack = stepBack;
  return () => {
    if (activeSettingsStepBack === stepBack) activeSettingsStepBack = undefined;
  };
};

/** Steps back from a mobile Settings subpage to the Settings menu when one is active. */
export const stepBackSettings = (): boolean => {
  if (!activeSettingsStepBack) return false;
  activeSettingsStepBack();
  return true;
};
