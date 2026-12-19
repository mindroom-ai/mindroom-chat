import type { createStore } from 'jotai';
import type { Descendant } from 'slate';
import { isEmptyEditor } from '../editor/utils';
import type { TUploadItem } from '../matrix/state/upload';
import { keepPasteTexts, readKeptPasteTexts } from './keptPastes';
import { getRoomInputPasteMarkerFileNames } from './RoomInputExtensions';
import { pendingUploadRecoveryWritesAtom } from './pendingUploadSend';
import { getBlockedCaptionDraftKey, restoreTextToDraft } from './roomInputDrafts';

/** Offer one failed caption, together with its live board and any recoverable pastes. */
export const offerUploadRecovery = (
  store: ReturnType<typeof createStore>,
  userId: string,
  draftKey: string,
  caption: Descendant[] | undefined,
  unsent: readonly TUploadItem[],
  mayRecover: () => boolean,
  restage: () => void
): void => {
  if (!mayRecover()) return;
  const publish = () => {
    if (caption && !isEmptyEditor({ children: caption }) && mayRecover())
      restoreTextToDraft(store, getBlockedCaptionDraftKey(draftKey), caption);
  };
  const names = getRoomInputPasteMarkerFileNames(caption ?? []);
  // Only prepared, undelivered pastes with a surviving marker may be kept.
  const pastes = unsent.flatMap(({ metadata, originalFile, prepError }) => {
    const name = metadata.mindroomPasteAttachment?.fileName;
    return name && names.has(name) && !prepError && originalFile instanceof Blob
      ? [{ name, originalFile }]
      : [];
  });
  if (pastes.length === 0) {
    publish();
    restage();
    return;
  }
  const trackWrite = (delta: number) =>
    store.set(pendingUploadRecoveryWritesAtom, (current) => {
      const next = new Map(current);
      const count = (next.get(draftKey) ?? 0) + delta;
      if (count) next.set(draftKey, count);
      else next.delete(draftKey);
      return next;
    });
  trackWrite(1);
  restage();
  const movePastes = async () => {
    const texts = await readKeptPasteTexts(
      userId,
      pastes.map(({ name }) => name)
    );
    if (!mayRecover()) return;
    // Reopening the room first can prune an origin row. Its captured original still has the bytes.
    await Promise.all(
      pastes.map(async ({ name, originalFile }) => {
        if (texts.has(name)) return;
        const text = await originalFile.text().catch(() => undefined);
        if (text !== undefined) texts.set(name, text);
      })
    );
    if (mayRecover()) await keepPasteTexts(userId, draftKey, texts, mayRecover);
    publish();
  };
  void movePastes().finally(() => trackWrite(-1));
};
