import React from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { createStore, Provider } from 'jotai';
import { ClientRoot } from './ClientRoot';
import { ClientBindAtoms } from './ClientBindAtoms';
import { useActiveSession } from '../matrix/session/useSessionStore';
import { putSession, type StoredSession } from '../matrix/session/sessions';
import {
  composersHoldUnsavedWork,
  getBlockedCaptionDraftKey,
  getRoomInputDraftKey,
  roomIdToMsgDraftAtomFamily,
  roomIdToReplyDraftAtomFamily,
  roomIdToUploadItemsAtomFamily,
  voiceAutoSendPendingAtom,
  watchComposerAccount,
} from '../composer/roomInputDrafts';
import { claimPendingUpload } from '../composer/pendingUploadSend';
import { claimAttachmentBatch } from '../composer/roomInputAttachmentAccess';
import { captureUploadRecovery, settleUploadDraft } from '../composer/recoverUploadDraft';
import * as keptPastes from '../composer/keptPastes';
import { createRoomInputPasteMarkerElement } from '../composer/RoomInputExtensions';
import { createPasteMarker } from '../matrix/protocol/pasteAttachmentMarker';
import type { Descendant } from 'slate';
import { startDetachedDictationSend } from '../composer/dictation/dictationSendHandoff';
import type { DictationSession } from '../composer/dictation/dictationSession';
import type { TUploadItem } from '../matrix/state/upload';
import { agentCallFailureAtom } from '../calls/agent/agentCaller';
import { initClient } from '../account/lifecycle/initMatrix';
import {
  clearAllCacheAndReload,
  removeCurrentClientSessionAndReload,
  removeSessionAndReload,
} from '../account/lifecycle/sessionLifecycle';
import { markClientDeactivated } from '../matrix/client/closeClient';
import { deferred } from '../threads/open/test-utils/deferred';
import { leavePage } from '../../boot/inviteFragment';
import { startClient } from '../matrix/client/clientSyncPolicy';

// What ClientRoot leaves behind when an account's session ends: a switch to another account
// must not carry composer state over, and a server logout removes the account once.

vi.mock('folds', async (importOriginal) => ({
  ...(await importOriginal<typeof import('folds')>()),
  Box: 'div',
  Button: 'button',
  Icon: 'span',
  IconButton: 'button',
  Icons: { VerticalDots: 'VerticalDots' },
  PopOut: 'div',
  Spinner: 'span',
  Text: 'span',
}));
vi.mock('../ui/glass/GlassPrimitives', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../ui/glass/GlassPrimitives')>()),
  Dialog: 'div',
  IconButton: 'button',
  Menu: 'div',
  MenuItem: 'div',
}));
vi.mock('../ui/directional', () => ({
  PopOut: ({
    anchor,
    children,
    content,
  }: {
    anchor?: object;
    children: React.ReactNode;
    content: React.ReactNode;
  }) => (
    <>
      {children}
      {anchor && content}
    </>
  ),
}));
vi.mock('../../boot/inviteFragment', () => ({ leavePage: vi.fn() }));
vi.mock('focus-trap-react', () => ({
  FocusTrap: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('matrix-js-sdk/lib/http-api/interface', () => ({
  HttpApiEvent: { SessionLoggedOut: 'Session.logged_out' },
}));
vi.mock('../account/lifecycle/initMatrix', () => ({
  initClient: vi.fn(),
}));
vi.mock('../account/lifecycle/sessionLifecycle', () => ({
  clearAllCacheAndReload: vi.fn(),
  logoutClient: vi.fn(),
  removeCurrentClientSessionAndReload: vi.fn(),
  removeSessionAndReload: vi.fn(),
}));
vi.mock('../matrix/client/clientSyncPolicy', () => ({
  startClient: vi.fn(),
}));
vi.mock('../matrix/client/secretStorageKeys', () => ({ clearSecretStorageKeys: vi.fn() }));
vi.mock('../ui/splash/SplashScreen', () => ({
  SplashScreen: ({ children }: { children?: React.ReactNode }) => children ?? null,
}));
vi.mock('../ui/splash/BrandedSplashScreen', () => ({
  MindRoomSplashScreen: ({ children }: { children?: React.ReactNode }) => children ?? null,
}));
vi.mock('../matrix/ServerConfigsLoader', () => ({
  ServerConfigsLoader: ({ children }: { children: (configs: object) => React.ReactNode }) =>
    children({}),
}));
vi.mock('./SpecVersions', () => ({
  SpecVersions: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('./SyncStatus', () => ({ SyncStatus: () => null }));
vi.mock('../matrix/session/useSessionStore', () => ({ useActiveSession: vi.fn() }));
vi.mock('../config/useClientConfig', () => ({ useClientConfig: () => ({}) }));
// The pages' account atoms are seeded by binders this fake client cannot feed; the gate's
// teardown is what these tests follow.
vi.mock('./useBindAtoms', () => ({ useBindAtoms: vi.fn() }));
vi.mock('../event-store/engine', () => ({
  createSyncEngine: ({ mx }: { mx: unknown }) => ({ mx, start: vi.fn(), stop: vi.fn() }),
  SyncEngineProvider: ({ children }: { children: React.ReactNode }) => children,
}));

const ROOM_ID = '!shared:example.org';

const sessionFor = (name: string): StoredSession =>
  putSession({
    baseUrl: 'https://example.org',
    userId: `@${name}:example.org`,
    deviceId: `DEVICE_${name}`,
    accessToken: `token-${name}`,
    lastUsedAt: 1,
  });

type Listener = (...args: unknown[]) => void;

const createClient = () => {
  const listeners = new Map<string, Set<Listener>>();
  return {
    on: vi.fn((event: string, listener: Listener) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)?.add(listener);
    }),
    removeListener: vi.fn((event: string, listener: Listener) => {
      listeners.get(event)?.delete(listener);
    }),
    emit: (event: string, ...args: unknown[]) =>
      listeners.get(event)?.forEach((listener) => listener(...args)),
    stopClient: vi.fn(),
    store: {},
    getSyncState: vi.fn(() => null),
    getRooms: vi.fn(() => []),
  };
};

const stagedFile = (): TUploadItem => {
  const file = new File(['hello'], 'hello.txt', { type: 'text/plain' });
  return { file, originalFile: file, encInfo: undefined, metadata: { markedAsSpoiler: false } };
};

type Rendered = ReturnType<ReactTestRenderer['toJSON']>;
const textOf = (node: Rendered | ReactTestInstance | string): string => {
  if (node === null) return '';
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(textOf).join(' ');
  return (node.children ?? []).map(textOf).join(' ');
};

const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

describe('ClientRoot when an account session ends', () => {
  let renderer: ReactTestRenderer | undefined;
  let active: StoredSession | undefined;
  let store: ReturnType<typeof createStore>;
  let stopWatching: () => void;

  const tree = () => (
    <Provider store={store}>
      <MemoryRouter>
        <ClientRoot>
          <ClientBindAtoms>
            <div>pages</div>
          </ClientBindAtoms>
        </ClientRoot>
      </MemoryRouter>
    </Provider>
  );

  const findButton = (label: string) =>
    renderer!.root.findAllByType('button').find((node) => textOf(node) === label);

  const clickButton = async (label: string) => {
    const button = findButton(label);
    if (!button) throw new Error(`${label} was not shown`);
    expect(button.props.disabled).toBe(false);
    await act(async () => button.props.onClick());
  };

  const clickStartupMenu = async (label: string) => {
    const trigger = renderer!.root.findByProps({ 'aria-label': 'Startup recovery options' });
    await act(async () =>
      trigger.props.onClick({ currentTarget: { getBoundingClientRect: () => ({}) } })
    );
    const item = renderer!.root
      .findAllByType('div')
      .find((node) => node.props.onClick && textOf(node) === label);
    if (!item) throw new Error(`${label} was not shown`);
    await act(async () => item.props.onClick());
  };

  beforeEach(() => {
    store = createStore();
    const storage = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    });
    stopWatching = watchComposerAccount(store);
    vi.mocked(useActiveSession).mockImplementation(() => active);
    vi.mocked(startClient).mockResolvedValue(undefined);
  });

  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = undefined;
    active = undefined;
    stopWatching();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  /** Signs `name` in and waits until the account's pages show. */
  const showPagesOf = async (name: string) => {
    const client = createClient();
    vi.mocked(initClient).mockResolvedValue(client as never);
    active = sessionFor(name);
    await act(async () => {
      if (renderer) renderer.update(tree());
      else renderer = create(tree());
      await flush();
    });
    await act(async () => {
      client.emit('sync', 'SYNCING', 'PREPARED');
      await flush();
    });
    expect(textOf(renderer?.toJSON() ?? null)).toContain('pages');
  };

  it('warns before unload without cancelling a submission that is preparing', async () => {
    const page = new EventTarget();
    vi.stubGlobal('addEventListener', page.addEventListener.bind(page));
    vi.stubGlobal('removeEventListener', page.removeEventListener.bind(page));
    await showPagesOf('alice');
    const pending = claimPendingUpload(
      store,
      'prep',
      createClient() as never,
      {
        room: { roomId: ROOM_ID } as never,
        batch: claimAttachmentBatch(store, [stagedFile()]),
      },
      vi.fn()
    )!;
    const leave = () => page.dispatchEvent(new Event('beforeunload', { cancelable: true }));
    expect(composersHoldUnsavedWork(store)).toBe(true);
    expect(leave()).toBe(false);
    expect(pending.active()).toBe(true);
    act(() => renderer?.unmount());
    renderer = undefined;
    expect(leave()).toBe(true);
    pending.finish();
  });

  it('warns before reload until failed upload recovery saves the paste and caption', async () => {
    const page = new EventTarget();
    vi.stubGlobal('addEventListener', page.addEventListener.bind(page));
    vi.stubGlobal('removeEventListener', page.removeEventListener.bind(page));
    await showPagesOf('alice');
    const leave = () => page.dispatchEvent(new Event('beforeunload', { cancelable: true }));
    const file = new File(['paste'], 'mindroom-paste-a3f19c.txt');
    const marker = { id: 'paste-a3f19c', chars: 5, fileName: file.name };
    const paste = {
      ...stagedFile(),
      file,
      originalFile: file,
      metadata: {
        markedAsSpoiler: false,
        mindroomPasteAttachment: marker,
      },
    };
    const caption: Descendant[] = [
      {
        type: 'paragraph',
        children: [
          { text: 'Details: ' },
          createRoomInputPasteMarkerElement({ ...marker, raw: createPasteMarker(marker) }),
          { text: '' },
        ],
      },
    ];
    const { userId } = active!;
    const key = getRoomInputDraftKey(userId, ROOM_ID, '$confirmed');
    const originKey = getRoomInputDraftKey(userId, ROOM_ID);
    let finishWriting!: () => void;
    const write = vi.spyOn(keptPastes, 'keepPasteTexts').mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finishWriting = resolve;
      })
    );
    try {
      const recovery = captureUploadRecovery(
        store,
        { getUserId: () => userId } as never,
        originKey,
        ROOM_ID
      );
      const batch = claimAttachmentBatch(store, [paste]);
      const pending = claimPendingUpload(
        store,
        originKey,
        createClient() as never,
        {
          room: { roomId: ROOM_ID } as never,
          batch,
          rollback: (stop) => {
            settleUploadDraft({ fragment: caption, recovery }, stop, { release: vi.fn() }, batch, {
              key,
              confirmed: true,
            });
          },
        },
        vi.fn()
      )!;
      pending.finish('restore');
      await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
      expect(pending.active()).toBe(false);
      expect.soft(leave()).toBe(false);
      await showPagesOf('bob');
      expect(leave()).toBe(false);
      finishWriting();
      await vi.waitFor(() => expect(leave()).toBe(true));
      const blocked = roomIdToMsgDraftAtomFamily(getBlockedCaptionDraftKey(key));
      expect(createStore().get(blocked)).toEqual(caption);
    } finally {
      finishWriting();
      write.mockRestore();
    }
  });

  it('warns before reload after Matrix accepts the model command but before its result', async () => {
    const page = new EventTarget();
    vi.stubGlobal('addEventListener', page.addEventListener.bind(page));
    vi.stubGlobal('removeEventListener', page.removeEventListener.bind(page));
    await showPagesOf('alice');
    const leave = () => page.dispatchEvent(new Event('beforeunload', { cancelable: true }));
    expect(leave()).toBe(true);

    // Only the model result is outstanding. Neither a Matrix send nor an upload is in flight.
    let rejectChange!: () => void;
    const settled = new Promise<void>((resolve) => {
      rejectChange = resolve;
    });
    const threadId = '$thread';
    const composerContext = { roomId: ROOM_ID, threadId };
    const replyDraft = { userId: '@carol:example.org', eventId: '$question', body: 'Question' };
    const replyAtom = roomIdToReplyDraftAtomFamily(ROOM_ID);
    store.set(replyAtom, replyDraft);
    const startSendSession = vi.fn(async () => undefined);
    const restoreText = vi.fn();
    startDetachedDictationSend({
      store,
      mx: createClient() as never,
      ownerKey: 'draft',
      draftKey: 'draft',
      roomName: 'Test room',
      sendContext: {
        ...composerContext,
        room: { roomId: ROOM_ID } as never,
        replyDraft,
        threadingEnabled: true,
        signalBridgedRoom: false,
      },
      composerContext,
      session: {
        finish: async () => ({ status: 'completed', text: 'with examples' }),
        getJournalId: () => undefined,
        getSnapshot: () => ({ elapsedMs: 1000 }),
      } as DictationSession,
      modelChange: {
        settled,
        isApplied: () => false,
        threadId,
        pendingMessage: 'Waiting',
        onUnconfirmed: vi.fn(),
      },
      docSnapshot: [{ type: 'paragraph', children: [{ text: 'Explain this' }] }],
      savedSelection: null,
      pendingMarks: null,
      batch: claimAttachmentBatch(store, []),
      midTurnMode: 'queue',
      explicitMidTurnMode: false,
      isMarkdown: false,
      ownUserId: '@alice:example.org',
      parseCommands: false,
      commandsSnapshot: {},
      mindroomCommands: [],
      attachments: {
        snapshot: () => ({ staged: [] }),
        upload: () => undefined,
        append: vi.fn(),
        remove: vi.fn(),
        release: vi.fn(),
        claim: (items) => claimAttachmentBatch(store, items),
        protectPasteItems: () => vi.fn(),
        subscribe: () => vi.fn(),
      },
      sessions: { startSendSession, restoreText },
      restoreReplyDraft: (reply) => store.set(replyAtom, reply),
    });
    await flush();
    expect(startSendSession).not.toHaveBeenCalled();
    expect(restoreText).not.toHaveBeenCalled();
    expect(leave()).toBe(false);

    rejectChange();
    await flush();
    expect(startSendSession).not.toHaveBeenCalled();
    expect(restoreText).toHaveBeenCalledWith(composerContext, [
      { type: 'paragraph', children: [{ text: 'Explain this with examples' }] },
    ]);
    expect(store.get(replyAtom)).toEqual(replyDraft);
    expect(leave()).toBe(true);
  });

  it('gives the next account empty composers in a room both accounts share', async () => {
    await showPagesOf('alice');

    // Alice picks a message to reply to and stages a file, then switches to Bob.
    store.set(roomIdToReplyDraftAtomFamily(ROOM_ID), {
      userId: '@carol:example.org',
      eventId: '$question',
      body: 'Question',
    });
    store.set(roomIdToUploadItemsAtomFamily(ROOM_ID), { type: 'PUT', item: stagedFile() });
    store.set(voiceAutoSendPendingAtom, true);

    await showPagesOf('bob');

    expect(store.get(roomIdToReplyDraftAtomFamily(ROOM_ID))).toBeUndefined();
    expect(store.get(roomIdToUploadItemsAtomFamily(ROOM_ID))).toEqual([]);
    expect(store.get(voiceAutoSendPendingAtom)).toBe(false);
  });

  it("does not show the next account why the last account's agent call did not start", async () => {
    await showPagesOf('alice');
    store.set(agentCallFailureAtom, { error: 'homeserver', id: 1 });

    await showPagesOf('bob');

    expect(store.get(agentCallFailureAtom)).toBeUndefined();
  });

  it('removes the account once when several requests report the server logout', async () => {
    const client = createClient();
    vi.mocked(initClient).mockResolvedValue(client as never);
    vi.mocked(removeCurrentClientSessionAndReload).mockReturnValue(new Promise(() => undefined));
    active = sessionFor('alice');
    await act(async () => {
      renderer = create(tree());
      await flush();
    });

    await act(async () => {
      client.emit('Session.logged_out');
      client.emit('Session.logged_out');
      client.emit('Session.logged_out');
      await flush();
    });

    expect(removeCurrentClientSessionAndReload).toHaveBeenCalledTimes(1);
    expect(removeCurrentClientSessionAndReload).toHaveBeenCalledWith(client, active);
  });

  it.each(['rejects after deactivation', 'throws synchronously'])(
    'keeps Reload and manual Remove when server logout cleanup %s',
    async (outcome) => {
      const client = createClient();
      const starting = deferred<void>();
      vi.mocked(initClient).mockResolvedValue(client as never);
      vi.mocked(startClient).mockReturnValueOnce(starting.promise);
      vi.mocked(removeCurrentClientSessionAndReload).mockImplementationOnce(() => {
        const error = new Error('The account list could not be saved');
        if (outcome === 'throws synchronously') throw error;
        markClientDeactivated(client as never);
        return Promise.reject(error);
      });
      vi.mocked(removeSessionAndReload).mockRejectedValueOnce(new Error('Still unavailable'));
      active = sessionFor('alice');
      await act(async () => {
        renderer = create(tree());
        await flush();
      });
      await act(async () => {
        client.emit('sync', 'SYNCING', 'PREPARED');
        await flush();
      });
      expect(textOf(renderer!.toJSON())).toContain('pages');

      await act(async () => client.emit('Session.logged_out'));
      const rendered = textOf(renderer!.toJSON());
      expect(rendered).not.toContain('pages');
      expect(rendered).toContain('The account list could not be saved');

      await clickButton('Remove Account');
      expect(removeSessionAndReload).toHaveBeenCalledExactlyOnceWith(active, client);
      await act(async () => starting.resolve());
      expect(initClient).toHaveBeenCalledOnce();
      expect(startClient).toHaveBeenCalledOnce();
      expect(findButton('Retry')).toBeUndefined();
      await clickButton('Reload page');
      expect(leavePage).toHaveBeenCalledExactlyOnceWith();
    }
  );

  it.each(['queued', 'not yet requested'])(
    'suppresses a %s rollback while server logout cleanup is pending',
    async (rollback) => {
      const client = createClient();
      const starting = deferred<void>();
      const removing = deferred<void>();
      const preflight = deferred<void>();
      const serverCleanup = deferred<void>();
      vi.mocked(initClient).mockResolvedValue(client as never);
      vi.mocked(startClient).mockReturnValueOnce(starting.promise);
      vi.mocked(removeSessionAndReload).mockImplementationOnce(async () => {
        markClientDeactivated(client as never);
        return removing.promise;
      });
      vi.mocked(clearAllCacheAndReload).mockReturnValueOnce(preflight.promise);
      vi.mocked(removeCurrentClientSessionAndReload).mockReturnValueOnce(serverCleanup.promise);
      active = sessionFor('alice');
      await act(async () => {
        renderer = create(tree());
        await flush();
      });

      await clickStartupMenu('Remove Account');
      const failRemove = () => act(async () => removing.reject(new Error('Registry write failed')));
      if (rollback === 'queued') {
        await failRemove();
        await clickStartupMenu('Clear Cache and Reload');
        await act(async () => starting.resolve());
      }
      await act(async () => client.emit('Session.logged_out'));
      expect(removeCurrentClientSessionAndReload).toHaveBeenCalledExactlyOnceWith(client, active);
      if (rollback === 'queued') {
        await act(async () => preflight.reject(new Error('Meeting capture in progress')));
      } else {
        await failRemove();
        await act(async () => starting.resolve());
      }
      expect(initClient).toHaveBeenCalledOnce();
      expect(startClient).toHaveBeenCalledOnce();
      await act(async () => serverCleanup.reject(new Error('Server logout cleanup failed')));
      expect(textOf(renderer!.toJSON())).toContain('Server logout cleanup failed');
      expect(findButton('Reload page')).toBeDefined();
      expect(findButton('Retry')).toBeUndefined();
    }
  );
});
