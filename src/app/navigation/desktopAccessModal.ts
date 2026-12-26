import { atom } from 'jotai';

/** Context that opens the Mac Computer Access sheet, optionally pre-selecting a room or agent. */
export type DesktopAccessModalRequest = {
  roomId?: string;
  agentUserId?: string;
  agentName?: string;
  resumeControllerKey?: string;
};

/** The open Mac Computer Access modal request, or `null` when closed. */
export const desktopAccessModalAtom = atom<DesktopAccessModalRequest | null>(null);
