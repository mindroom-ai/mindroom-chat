import { atom } from 'jotai';
import { appJotaiStore } from '../lib/state/jotaiStore';

export const desktopProfilesModalAtom = atom<{ opener?: HTMLElement } | null>(null);

export function openDesktopProfiles(opener?: HTMLElement): void {
  appJotaiStore.set(desktopProfilesModalAtom, { opener });
}
