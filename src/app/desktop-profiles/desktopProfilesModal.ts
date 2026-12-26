import { atom } from 'jotai';
import { appJotaiStore } from '../lib/state/jotaiStore';

export const desktopProfilesModalAtom = atom<{ opener?: HTMLElement; initialId?: string } | null>(
  null
);

export function openDesktopProfiles(opener?: HTMLElement, initialId?: string): void {
  appJotaiStore.set(desktopProfilesModalAtom, { opener, initialId });
}
