import { useEffect } from 'react';
import { atom, useAtomValue, useStore } from 'jotai';
import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type { MatrixClient } from 'matrix-js-sdk';
import { isJoined } from '../../matrix/state/roomList';
import { isClientDeactivated } from '../../matrix/client/closeClient';
import { getActiveSession, listSessions } from '../../matrix/session/sessions';
import { isMidTurnMode, type MidTurnMode } from '../../preferences/midTurnModes';
import {
  pendingVoiceSendDraftAtom,
  replyDraftAtRest,
  voiceAutoSendPendingAtom,
  type IReplyDraft,
  type PendingVoiceSendContext,
  type PendingVoiceSendDraft,
} from '../roomInputDrafts';
import { holdCapture, recoverVoiceRecording, releaseCapture } from '../capture/captureJournal';
import {
  captureAccountGuard,
  captureDiscardsInFlightAtom,
  liveCaptureAtom,
} from '../capture/liveCapture';

/**
 * A voice message whose send failed stays parked with Retry and Discard until it is sent or
 * discarded ("Your recording is still saved"). This keeps that recording in IndexedDB per account
 * too, so a reload or an app update does not lose it: the next composer puts it back, in the room
 * and thread it was meant for. Sign-out forgets it, as it does the drafts.
 */
type SavedVoiceDraft = {
  userId: string;
  recordingId?: string;
  // The recording's bytes, not the File: WebKit refuses to store a Blob in IndexedDB in a
  // private window.
  audio: ArrayBuffer;
  fileName: string;
  fileType: string;
  duration: number;
  waveform?: number[];
  errorMessage?: string;
  roomId: string;
  threadId?: string;
  replyDraft?: IReplyDraft;
  threadingEnabled: boolean;
  signalBridgedRoom: boolean;
  threadView?: boolean;
  midTurnMode?: MidTurnMode;
};

interface VoiceDraftDb extends DBSchema {
  drafts: { key: string; value: SavedVoiceDraft };
}

const openDraftDb = (): Promise<IDBPDatabase<VoiceDraftDb>> =>
  openDB<VoiceDraftDb>('mindroom-voice-drafts', 1, {
    upgrade(db) {
      db.createObjectStore('drafts', { keyPath: 'userId' });
    },
  });

// Storage that fails (private mode, full disk) leaves the recording in memory, as before.
const withDraftDb = async <T>(
  run: (db: IDBPDatabase<VoiceDraftDb>) => Promise<T>
): Promise<T | undefined> => {
  try {
    const db = await openDraftDb();
    try {
      return await run(db);
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
};

/** Forgets the account's parked voice message. */
export const clearSavedVoiceDraft = async (userId: string, match?: string): Promise<void> => {
  await withDraftDb((db) => {
    const tx = db.transaction('drafts', 'readwrite');
    const remove = tx.store.get(userId).then((saved) => {
      if (!match || match === (saved?.recordingId ?? saved?.fileName))
        return tx.store.delete(userId);
      return undefined;
    });
    return Promise.all([remove, tx.done]);
  });
};

const saveVoiceDraft = async (
  draft: PendingVoiceSendDraft,
  isCurrent: () => boolean
): Promise<void> => {
  const { context, file } = draft;
  const userId = context.ownerSessionId;
  const audio = await file.arrayBuffer().catch(() => undefined);
  if (!audio) return;
  await withDraftDb(async (db) => {
    if (!isCurrent()) return;
    await db.put('drafts', {
      userId,
      recordingId: draft.recordingId,
      audio,
      fileName: file.name,
      fileType: file.type,
      duration: draft.duration,
      waveform: draft.waveform,
      errorMessage: draft.errorMessage,
      roomId: context.roomId,
      threadId: context.threadId,
      replyDraft: replyDraftAtRest(userId, context.roomId, context.replyDraft),
      threadingEnabled: context.threadingEnabled,
      signalBridgedRoom: context.signalBridgedRoom,
      threadView: context.threadView,
      ...(isMidTurnMode(context.midTurnMode) && { midTurnMode: context.midTurnMode }),
    });
  });
};

// Missing means not started, and null means settled. The microphone waits for the restore.
export const voiceDraftRestoresAtom = atom<ReadonlyMap<string, Promise<void> | null>>(new Map());

const voiceSlotTaken = (store: ReturnType<typeof useStore>) =>
  !!store.get(pendingVoiceSendDraftAtom) ||
  store.get(liveCaptureAtom)?.kind === 'voice' ||
  store.get(voiceAutoSendPendingAtom);

// The journal and marker share an MXID key. Don't rearm it for another session or device.
const isRetainedVoiceOwner = (userId: string, active: ReturnType<typeof getActiveSession>) => {
  const owners = listSessions().filter((session) => session.userId === userId);
  const [owner] = owners;
  return (
    owners.length === 1 &&
    owner?.sessionId === active?.sessionId &&
    owner?.deviceId === active?.deviceId
  );
};

/** A late failed send lets its retained account retry recovery, now or on return. */
export const releaseVoiceDraftOnExit = (store: ReturnType<typeof useStore>) => {
  const active = getActiveSession();
  return (id: string, userId: string) => {
    const rearm = () => {
      const restores = store.get(voiceDraftRestoresAtom);
      if (restores.get(userId) !== null || !isRetainedVoiceOwner(userId, active)) return;
      const retry = new Map(restores);
      retry.delete(userId);
      store.set(voiceDraftRestoresAtom, retry);
    };
    releaseCapture(id, () => {
      // A return scan that already tried the held lock needs another look after it settles.
      const pending = store.get(voiceDraftRestoresAtom).get(userId);
      if (pending) void pending.then(rearm, rearm);
      else rearm();
    });
  };
};

/**
 * Brings back what the account left on disk: its failed send where it was meant for, else
 * a journaled recording (a crash, a recorder that stopped) as a recovered one, which is sent
 * wherever Send is pressed; `getRecoveryContext` only names the account for it. With `restore`
 * false it brings nothing back, and leaves that to a composer that can show a recording: held
 * here, the recording would be kept from another tab's.
 */
export const useSavedVoiceDraft = (
  mx: MatrixClient,
  getRecoveryContext?: () => PendingVoiceSendContext,
  restore = true
): void => {
  const store = useStore();
  const draft = useAtomValue(pendingVoiceSendDraftAtom);
  const userId = mx.getUserId() ?? undefined;
  const restoreStarted = useAtomValue(voiceDraftRestoresAtom).has(userId ?? '');
  const discarding = useAtomValue(captureDiscardsInFlightAtom) > 0;

  useEffect(() => {
    if (!restore || !userId || restoreStarted || discarding || isClientDeactivated(mx)) return;
    if (store.get(voiceDraftRestoresAtom).has(userId)) return;
    const active = getActiveSession();
    if (active && active.userId !== userId) return;
    const sameAccount = captureAccountGuard(store);
    let deferredByDiscard = false;
    const ownsRestore = () => {
      const current = getActiveSession();
      return (
        sameAccount() &&
        !isClientDeactivated(mx) &&
        current?.sessionId === active?.sessionId &&
        current?.deviceId === active?.deviceId
      );
    };
    const slotTaken = () => {
      if (store.get(captureDiscardsInFlightAtom) > 0) {
        deferredByDiscard = true;
        return true;
      }
      return !ownsRestore() || voiceSlotTaken(store);
    };
    const pending = withDraftDb((db) => db.get('drafts', userId))
      .then(async (saved) => {
        if (slotTaken()) return;
        const savedRoom = saved && mx.getRoom(saved.roomId);
        const room = savedRoom && isJoined(savedRoom) ? savedRoom : undefined;
        const id = saved?.recordingId;
        if (saved && room && (!id || !globalThis.navigator?.locks || (await holdCapture(id)))) {
          if (slotTaken()) {
            if (id) releaseCapture(id);
            return;
          }
          store.set(pendingVoiceSendDraftAtom, {
            recordingId: id,
            file: new File([saved.audio], saved.fileName, { type: saved.fileType }),
            duration: saved.duration,
            waveform: saved.waveform,
            errorMessage: saved.errorMessage,
            context: {
              ownerSessionId: userId,
              roomId: saved.roomId,
              room,
              threadId: saved.threadId,
              replyDraft: saved.replyDraft,
              threadingEnabled: saved.threadingEnabled,
              signalBridgedRoom: saved.signalBridgedRoom,
              ...(saved.threadView && { threadView: true }),
              ...(isMidTurnMode(saved.midTurnMode) && { midTurnMode: saved.midTurnMode }),
            },
          });
        } else if (getRecoveryContext && !slotTaken()) {
          await recoverVoiceRecording(userId, room ? id : undefined, (recording) => {
            if (slotTaken()) return false;
            store.set(pendingVoiceSendDraftAtom, {
              ...recording,
              recovered: true,
              context: getRecoveryContext(),
            });
            return true;
          });
        }
      })
      .finally(() => {
        const restores = new Map(store.get(voiceDraftRestoresAtom));
        const retry = ownsRestore() ? deferredByDiscard : isRetainedVoiceOwner(userId, active);
        if (retry) restores.delete(userId);
        else restores.set(userId, null);
        store.set(voiceDraftRestoresAtom, restores);
      });
    store.set(voiceDraftRestoresAtom, (restores) => new Map(restores).set(userId, pending));
  }, [discarding, getRecoveryContext, mx, restore, restoreStarted, store, userId]);

  useEffect(() => {
    const owner = draft?.context.ownerSessionId;
    if (!draft || draft.recovered || draft.inFlight || userId !== owner) return;
    void saveVoiceDraft(draft, () => store.get(pendingVoiceSendDraftAtom) === draft);
  }, [draft, store, userId]);
};
