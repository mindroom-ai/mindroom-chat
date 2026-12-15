import { useCallback } from 'react';
import { atom, useAtomValue, useStore } from 'jotai';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import {
  activeCallAtom,
  callHomeRoomId,
  callPanelRoomAtom,
  isActiveCallShownIn,
  useActiveCall,
  useInCall,
  type ActiveCall,
} from '../callStore';
import {
  focusHandOffAtom,
  getCallWindowTranscriptAtom,
  useCallViewFloats,
} from '../window/callWindowState';
import { callTranscriptionAtom } from './transcriptionState';

type Store = ReturnType<typeof useStore>;
type CallSlot = boolean | ActiveCall['call'];

/**
 * The room whose live transcript shows in its side panel, and whether it took the place of that
 * room's call panel. An agent call can only come back as the same call, not the room's prescreen.
 * An external row selects a specific call in that room, independently of this device's call.
 */
export type TranscriptPanel = { roomId: string; replacedCall: CallSlot; externalCallId?: string };

export const transcriptPanelAtom = atom<TranscriptPanel | undefined>(undefined);

/**
 * Shows the room's live transcript in its side panel, in place of its call panel if that is open
 * there; a call view that floats (`callFloats`) is no side panel, and stays. Opened again while it
 * shows, it still brings back the call panel it replaced.
 */
export const openTranscriptPanel = (
  store: Store,
  roomId: string,
  callFloats = false,
  externalCallId?: string
): void => {
  const shown = store.get(transcriptPanelAtom);
  const replacesCall = !callFloats && store.get(callPanelRoomAtom) === roomId;
  if (replacesCall) store.set(callPanelRoomAtom, undefined);
  const active = store.get(activeCallAtom);
  const call = active?.kind === 'agent' && isActiveCallShownIn(active, roomId) ? active.call : true;
  const replacedCall = replacesCall ? call : shown?.roomId === roomId && shown.replacedCall;
  store.set(transcriptPanelAtom, { roomId, replacedCall, externalCallId });
};

export const restoresCallPanel = (store: Store): boolean => {
  const call = store.get(transcriptPanelAtom)?.replacedCall;
  if (!call || call === true) return call === true;
  const { phase } = call.getState();
  return store.get(activeCallAtom)?.call === call && phase !== 'ended' && phase !== 'failed';
};

/** Closes the room's live transcript; the call panel it replaced comes back if still valid. */
export const closeTranscriptPanel = (store: Store, roomId: string): void => {
  const shown = store.get(transcriptPanelAtom);
  if (shown?.roomId !== roomId) return;
  const restore = restoresCallPanel(store);
  store.set(transcriptPanelAtom, undefined);
  if (restore) store.set(callPanelRoomAtom, roomId);
};

/** Closes the room's live transcript for another panel, which keeps the place. */
export const dismissTranscriptPanel = (store: Store, roomId: string): void => {
  if (store.get(transcriptPanelAtom)?.roomId === roomId) store.set(transcriptPanelAtom, undefined);
};

/** Closes this device's side transcript, leaving an external selection alone. */
export const dismissCallTranscriptPanel = (store: Store, roomId: string): void => {
  const shown = store.get(transcriptPanelAtom);
  if (shown?.roomId === roomId && shown.externalCallId === undefined) {
    store.set(transcriptPanelAtom, undefined);
  }
};

/**
 * The room whose call panel shows the call in `roomId` and whose side panel shows its transcript:
 * for this device's call, where its panel is open, else its home (an agent call's conversation);
 * for another call, its own room.
 */
export const transcriptRoomId = (store: Store, roomId: string): string => {
  const active = store.get(activeCallAtom);
  if (active?.call.room.roomId !== roomId) return roomId;
  const panelRoomId = store.get(callPanelRoomAtom);
  return panelRoomId && isActiveCallShownIn(active, panelRoomId)
    ? panelRoomId
    : callHomeRoomId(active);
};

export const transcriptTitleKey = (live: boolean) =>
  live ? 'featureUi.calls.transcription.liveTranscript' : 'featureUi.calls.transcript.transcript';

/** Whether the room shows its live transcript, and the ways to close or dismiss it. */
export const useTranscriptPanel = (roomId: string) => {
  const store = useStore();
  const open = useAtomValue(transcriptPanelAtom)?.roomId === roomId;
  const close = useCallback(() => closeTranscriptPanel(store, roomId), [roomId, store]);
  const dismiss = useCallback(() => dismissTranscriptPanel(store, roomId), [roomId, store]);
  return { open, close, dismiss };
};

/**
 * Transcript for the call in `roomId`, in the call's controls or on its row: whether it shows
 * inside the floating window (the call is this device's and still on here, this device
 * transcribes it or, with an agent, reads it, and its view floats), whether it shows there now,
 * and `open`. There, the window's call view opens with the transcript: the controls toggle it
 * (`toggle`), the row opens it and hands it its focus, and the side transcript closes, so one
 * shows it. The window shows only what this device's transcriber or reader reads, so anywhere else
 * the side panel of the room whose call panel shows the call (`transcriptRoomId`), which reads the
 * call itself, shows it, beside a floating call view: a call that failed or ended here (its
 * finished view has no transcript, while the others may still talk), and one whose transcriber
 * did not load or MindRoom has not answered yet.
 */
export const useCallTranscript = (roomId: string) => {
  const store = useStore();
  const userId = useMatrixClient().getSafeUserId();
  const active = useActiveCall();
  const live = useInCall();
  const floats = useCallViewFloats();
  const transcription = useAtomValue(callTranscriptionAtom);
  const transcribed = transcription?.roomId === roomId && transcription.status !== 'joining';
  const inWindow = floats && live && transcribed && active?.call.room.roomId === roomId;
  const shown = useAtomValue(getCallWindowTranscriptAtom(userId));
  const open = useCallback(
    (toggle: boolean) => {
      const panelRoomId = transcriptRoomId(store, roomId);
      if (!inWindow) {
        openTranscriptPanel(store, panelRoomId, floats);
        return;
      }
      const shownAtom = getCallWindowTranscriptAtom(userId);
      const show = toggle ? !store.get(shownAtom) : true;
      store.set(shownAtom, show);
      store.set(callPanelRoomAtom, panelRoomId);
      if (show) dismissCallTranscriptPanel(store, panelRoomId);
      if (!toggle) store.set(focusHandOffAtom, { to: 'transcript', from: document.activeElement });
    },
    [floats, inWindow, roomId, store, userId]
  );
  return { inWindow, shownInWindow: inWindow && shown, open };
};
