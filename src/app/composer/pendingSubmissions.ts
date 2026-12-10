import { useCallback, useSyncExternalStore } from 'react';
import type { createStore } from 'jotai';
import type { IContent, MatrixClient } from 'matrix-js-sdk';
import type { TUploadContent } from '../matrix/matrix';
import { findPasteMarkersInText } from '../matrix/protocol/pasteAttachmentMarker';
import type { RoomInputSendMode } from './roomInputSendSession';

type Store = ReturnType<typeof createStore>;
export type SubmissionOrigin = 'room' | 'home-ask' | 'all-threads';
export type PendingSubmissionSnapshot = Readonly<{
  submissionId: string;
  origin: SubmissionOrigin;
  roomId: string;
  composerContext: { roomId: string; threadId?: string };
  mode: RoomInputSendMode;
  captionPreview: string;
  orderedFiles: readonly TUploadContent[];
  phase: 'uploading' | 'failed' | 'sending' | 'sent';
  rootEventId?: string;
  firstSendStarted: boolean;
  canSendTextOnly: boolean;
  error?: unknown;
  cancel?: () => void;
  retry?: () => void;
  sendTextOnly?: () => void;
}>;

type Owner = { onAccountExit: () => void; onPaneClosed?: () => void };
type Entry = { snapshot: PendingSubmissionSnapshot; owner: Owner; forget: () => void };
type Listener = { notify: () => void; pane: boolean };
const clients = new WeakMap<
  MatrixClient,
  {
    entries: Map<string, Entry>;
    listeners: Map<string, Set<Listener>>;
  }
>();
const accountOwners = new WeakMap<Store, Set<() => void>>();

const clientState = (mx: MatrixClient) => {
  const existing = clients.get(mx);
  if (existing) return existing;
  const state = { entries: new Map<string, Entry>(), listeners: new Map<string, Set<Listener>>() };
  clients.set(mx, state);
  return state;
};

export const readPendingSubmission = (mx: MatrixClient, id?: string) =>
  id ? clients.get(mx)?.entries.get(id)?.snapshot : undefined;

export const clearPendingSubmission = (mx: MatrixClient, id: string, owner?: Owner) => {
  const state = clients.get(mx);
  const entry = state?.entries.get(id);
  if (!state || !entry || (owner && entry.owner !== owner)) return;
  entry.forget();
  state.entries.delete(id);
  state.listeners.get(id)?.forEach(({ notify }) => notify());
};

export const publishPendingSubmission = (
  store: Store,
  mx: MatrixClient,
  snapshot: PendingSubmissionSnapshot,
  owner: Owner
) => {
  const { entries, listeners } = clientState(mx);
  const { submissionId: id } = snapshot;
  const entry = entries.get(id);
  if (entry?.owner === owner) {
    entry.snapshot = snapshot;
  } else {
    entry?.forget();
    const owners = accountOwners.get(store) ?? new Set<() => void>();
    accountOwners.set(store, owners);
    const end = () => {
      clearPendingSubmission(mx, id, owner);
      owner.onAccountExit();
    };
    owners.add(end);
    entries.set(id, { snapshot, owner, forget: () => owners.delete(end) });
  }
  listeners.get(id)?.forEach(({ notify }) => notify());
};

export const forgetPendingSubmissions = (store: Store) => {
  accountOwners.get(store)?.forEach((end) => end());
};

export const hasPendingSubmissionPane = (mx: MatrixClient, id: string) =>
  [...(clients.get(mx)?.listeners.get(id) ?? [])].some(({ pane }) => pane);

export const usePendingSubmission = (mx: MatrixClient, id?: string, pane = false) =>
  useSyncExternalStore(
    useCallback(
      (notify) => {
        if (!id) return () => {};
        const { listeners, entries } = clientState(mx);
        const watching = listeners.get(id) ?? new Set<Listener>();
        const listener = { notify, pane };
        watching.add(listener);
        listeners.set(id, watching);
        return () => {
          watching.delete(listener);
          if (watching.size === 0) listeners.delete(id);
          if (pane)
            queueMicrotask(() => {
              if (!hasPendingSubmissionPane(mx, id)) entries.get(id)?.owner.onPaneClosed?.();
            });
        };
      },
      [mx, id, pane]
    ),
    () => readPendingSubmission(mx, id)
  );

export const submissionCaption = (content?: IContent) => {
  const caption = typeof content?.body === 'string' ? content.body.trim() : '';
  return caption.length > 400 ? `${caption.slice(0, 400)}…` : caption;
};

export const hasSubmissionPasteMarker = (content?: IContent) =>
  [content?.body, content?.formatted_body].some(
    (text) => typeof text === 'string' && findPasteMarkersInText(text).length > 0
  );

export const canSendSubmissionTextOnly = (content?: IContent) =>
  Boolean(submissionCaption(content)) && !hasSubmissionPasteMarker(content);
