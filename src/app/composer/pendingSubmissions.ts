import { useCallback, useMemo, useSyncExternalStore } from 'react';
import type { createStore } from 'jotai';
import type { IContent, MatrixClient } from 'matrix-js-sdk';
import type { TUploadContent } from '../matrix/matrix';
import { isClientClosed, onClientClose } from '../matrix/client/closeClient';
import { findPasteMarkersInText } from '../matrix/protocol/pasteAttachmentMarker';
import type { RoomInputSendMode } from './roomInputSendSession';

type Store = ReturnType<typeof createStore>;
export type SubmissionOrigin = 'room' | 'home-ask' | 'all-threads';
export type PendingThread = {
  open: (submissionId: string) => boolean;
  isSelected?: (submissionId: string) => boolean;
  promote: (submissionId: string, roomId: string, rootEventId: string) => boolean;
};
export type SubmissionProjection = {
  origin: SubmissionOrigin;
  thread?: PendingThread;
  /** Once decided at capture, delivery must not open the pane again. */
  paneOpened?: boolean;
};
export type SubmissionIdentity = {
  submissionId: string;
  origin: SubmissionOrigin;
  roomId: string;
  composerContext: { roomId: string; threadId?: string };
  stagedDraftKey?: string;
  mode: RoomInputSendMode;
};
type SubmissionState = {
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
};
export type PendingSubmissionSnapshot = Readonly<SubmissionIdentity & SubmissionState>;

type Owner = { onAccountExit: () => void; onPaneClosed?: () => void };
type Entry = {
  snapshot: PendingSubmissionSnapshot;
  owner: Owner;
  end: () => void;
  forget: () => void;
};
class ClientSubmissions {
  entries = new Map<string, Entry>();
  listeners = new Set<() => void>();
  panes = new Map<string, number>();
  stopWatchingClose?: () => void;

  subscribe = (notify: () => void) => {
    this.listeners.add(notify);
    return () => this.listeners.delete(notify);
  };

  notify = () => this.listeners.forEach((notify) => notify());
}

const clients = new WeakMap<MatrixClient, ClientSubmissions>();
const accountOwners = new WeakMap<Store, Set<() => void>>();
let clientsWithSubmissions = 0;

// A held submission may outlive its uploads and may never have reached a Matrix local echo.
const warnBeforeLeaving = (event: BeforeUnloadEvent) => {
  event.preventDefault();
  // Older Safari and Firefox ask only when a return value is set.
  // eslint-disable-next-line no-param-reassign
  event.returnValue = '';
};

const clientState = (mx: MatrixClient) => {
  const existing = clients.get(mx);
  if (existing) return existing;
  const state = new ClientSubmissions();
  clients.set(mx, state);
  return state;
};

export const readPendingSubmission = (mx: MatrixClient, id?: string) =>
  id ? clients.get(mx)?.entries.get(id)?.snapshot : undefined;

export const hasPendingSubmissions = (mx: MatrixClient): boolean =>
  (clients.get(mx)?.entries.size ?? 0) > 0;

export const clearPendingSubmission = (mx: MatrixClient, id: string, owner?: Owner) => {
  const state = clients.get(mx);
  const entry = state?.entries.get(id);
  if (!state || !entry || (owner && entry.owner !== owner)) return;
  entry.forget();
  state.entries.delete(id);
  if (state.entries.size === 0) {
    state.stopWatchingClose?.();
    state.stopWatchingClose = undefined;
    clientsWithSubmissions -= 1;
    if (clientsWithSubmissions === 0)
      globalThis.removeEventListener?.('beforeunload', warnBeforeLeaving);
  }
  state.notify();
};

const clearPendingSubmissionsForClient = (mx: MatrixClient) => {
  clients.get(mx)?.entries.forEach(({ end }) => end());
};

export const publishPendingSubmission = (
  store: Store,
  mx: MatrixClient,
  snapshot: PendingSubmissionSnapshot,
  owner: Owner
) => {
  if (isClientClosed(mx)) return;
  const state = clientState(mx);
  const { entries } = state;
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
    entries.set(id, { snapshot, owner, end, forget: () => owners.delete(end) });
    if (!entry && entries.size === 1) {
      state.stopWatchingClose = onClientClose(mx, () => clearPendingSubmissionsForClient(mx));
      clientsWithSubmissions += 1;
      if (clientsWithSubmissions === 1)
        globalThis.addEventListener?.('beforeunload', warnBeforeLeaving);
    }
  }
  state.notify();
};

export const forgetPendingSubmissions = (store: Store) => {
  accountOwners.get(store)?.forEach((end) => end());
};

export const isPendingThreadWatched = (mx: MatrixClient, id: string, thread?: PendingThread) =>
  clients.get(mx)?.panes.has(id) || thread?.isSelected?.(id) === true;

export const usePendingSubmission = (mx: MatrixClient, id?: string, pane = false) =>
  useSyncExternalStore(
    useCallback(
      (notify) => {
        const { subscribe, panes, entries } = clientState(mx);
        const unsubscribe = subscribe(notify);
        if (!id || !pane) return unsubscribe;
        panes.set(id, (panes.get(id) ?? 0) + 1);
        return () => {
          unsubscribe();
          const count = (panes.get(id) ?? 1) - 1;
          if (count > 0) panes.set(id, count);
          else {
            panes.delete(id);
            queueMicrotask(() => {
              if (!panes.has(id)) entries.get(id)?.owner.onPaneClosed?.();
            });
          }
        };
      },
      [mx, id, pane]
    ),
    () => readPendingSubmission(mx, id)
  );

export const usePendingSubmissionIdsForContext = (
  mx: MatrixClient,
  roomId: string,
  threadId?: string,
  stagedDraftKey?: string,
  visiblePendingThreadId?: string
) => {
  const getIds = useMemo(() => {
    let ids: string[] = [];
    return () => {
      const matches: string[] = [];
      clients.get(mx)?.entries.forEach(({ snapshot }, id) => {
        if (id === visiblePendingThreadId || snapshot.stagedDraftKey !== stagedDraftKey) return;
        const context = snapshot.composerContext;
        if (
          stagedDraftKey !== undefined ||
          (context.roomId === roomId && context.threadId === threadId)
        ) {
          matches.push(id);
        }
      });
      // Progress and phase changes update individual rows, not the composer.
      if (ids.length !== matches.length || ids.some((id, index) => id !== matches[index]))
        ids = matches;
      return ids;
    };
  }, [mx, roomId, threadId, stagedDraftKey, visiblePendingThreadId]);
  return useSyncExternalStore(clientState(mx).subscribe, getIds);
};

const submissionCaption = (content?: IContent) => {
  const caption = typeof content?.body === 'string' ? content.body.trim() : '';
  return caption.length > 400 ? `${caption.slice(0, 400)}…` : caption;
};

const hasSubmissionPasteMarker = (content?: IContent) =>
  [content?.body, content?.formatted_body].some(
    (text) => typeof text === 'string' && findPasteMarkersInText(text).length > 0
  );

/** The publication and recovery controls shared by preparation, queueing and delivery. */
export const createPendingSubmissionLifecycle = (
  store: Store,
  mx: MatrixClient,
  identity: SubmissionIdentity,
  content: IContent | undefined,
  owner: Owner & { cancel: () => void }
) => {
  const { submissionId: id } = identity;
  const captionPreview = submissionCaption(content);
  const allowsTextOnly = Boolean(captionPreview) && !hasSubmissionPasteMarker(content);
  let previous: PendingSubmissionSnapshot | undefined;
  return {
    clear: () => clearPendingSubmission(mx, id, owner),
    publish: ({
      firstSendStarted = false,
      retry,
      sendTextOnly,
      ...state
    }: Omit<
      SubmissionState,
      'captionPreview' | 'canSendTextOnly' | 'cancel' | 'firstSendStarted'
    > & {
      firstSendStarted?: boolean;
    }) => {
      if (previous && readPendingSubmission(mx, id) !== previous) return;
      if (
        state.phase === 'uploading' &&
        previous?.phase === 'uploading' &&
        previous.firstSendStarted === firstSendStarted &&
        previous.orderedFiles === state.orderedFiles
      )
        return;
      const guard = (action?: () => void) =>
        action &&
        (() => {
          if (readPendingSubmission(mx, id) === snapshot) action();
        });
      const textOnly =
        state.phase === 'failed' && !firstSendStarted && allowsTextOnly && sendTextOnly;
      const snapshot: PendingSubmissionSnapshot = {
        ...identity,
        ...state,
        captionPreview,
        firstSendStarted,
        canSendTextOnly: Boolean(textOnly),
        cancel: !firstSendStarted ? guard(owner.cancel) : undefined,
        retry: state.phase === 'failed' ? guard(retry) : undefined,
        sendTextOnly: textOnly ? guard(textOnly) : undefined,
      };
      previous = snapshot;
      publishPendingSubmission(store, mx, snapshot, owner);
    },
  };
};
