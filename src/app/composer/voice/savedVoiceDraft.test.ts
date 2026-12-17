import 'fake-indexeddb/auto';
import { openDB } from 'idb';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { createStore, Provider, useAtomValue } from 'jotai';
import { KnownMembership, type MatrixClient, type Room } from 'matrix-js-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { markClientDeactivated } from '../../matrix/client/closeClient';
import { putSession, setActiveSession } from '../../matrix/session/sessions';
import {
  pendingVoiceSendDraftAtom,
  type PendingVoiceSendContext,
  type PendingVoiceSendDraft,
  watchComposerAccount,
} from '../roomInputDrafts';
import { restoreLiveCapture, trackCaptureDiscard } from '../capture/liveCapture';
import type { DictationSession } from '../dictation/dictationSession';
import {
  clearSavedVoiceDraft,
  useSavedVoiceDraft,
  voiceDraftRestoresAtom,
} from './savedVoiceDraft';
import { useVoiceRecorder } from './useVoiceRecorder';
import type { VoiceCaptureSession, VoiceCaptureSnapshot } from './voiceCaptureSession';
import { createVoiceSendDraftController } from './voiceSendDraftController';

const userId = '@alice:example.org';
let membership: KnownMembership = KnownMembership.Join;
const room = {
  roomId: '!room:example.org',
  name: 'Harbour desk',
  getMyMembership: () => membership,
} as Room;
const mx = {
  getUserId: () => userId,
  getRoom: (roomId: string) => (roomId === room.roomId ? room : null),
} as unknown as MatrixClient;

const failedDraft = (): PendingVoiceSendDraft => ({
  file: new File(['voice bytes'], 'voice.ogg', { type: 'audio/ogg' }),
  duration: 4_200,
  waveform: [1, 4, 2],
  errorMessage: 'M_UNKNOWN: injected',
  context: {
    ownerSessionId: userId,
    roomId: room.roomId,
    room,
    threadId: '$thread',
    replyDraft: undefined,
    threadingEnabled: true,
    signalBridgedRoom: false,
  },
});

function Harness() {
  useSavedVoiceDraft(mx);
  return null;
}

/** A page: its own store, as after a reload. */
const openPage = (store = createStore()) => {
  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = create(React.createElement(Provider, { store }, React.createElement(Harness)));
  });
  return { store, renderer };
};

// Lets the IndexedDB requests of the effects finish.
const settle = async () => {
  for (let i = 0; i < 20; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await act(async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
    });
  }
};

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
};

let reloaded: typeof pendingVoiceSendDraftAtom | undefined;
const reloadedAtom = () => reloaded!;

/** A reload: fresh modules (nothing restored yet), a fresh store, and the hook mounted again. */
const reloadPage = async (getRecoveryContext?: () => PendingVoiceSendContext, restore = true) => {
  vi.resetModules();
  const drafts = await import('../roomInputDrafts');
  const saved = await import('./savedVoiceDraft');
  reloaded = drafts.pendingVoiceSendDraftAtom;
  const store = createStore();
  function Reloaded() {
    saved.useSavedVoiceDraft(mx, getRecoveryContext, restore);
    return null;
  }
  act(() => {
    create(React.createElement(Provider, { store }, React.createElement(Reloaded)));
  });
  await settle();
  return store;
};

afterEach(async () => {
  membership = KnownMembership.Join;
  await clearSavedVoiceDraft(userId);
  vi.unstubAllGlobals();
});

const stubLocks = (onUnavailable?: () => Promise<void>, beforeGrant?: () => Promise<void>) => {
  const held = new Set<string>();
  vi.stubGlobal('navigator', {
    locks: {
      request: async <T>(name: string, _options: LockOptions, callback: LockGrantedCallback<T>) => {
        if (held.has(name)) {
          if (onUnavailable) await onUnavailable();
          return callback(null);
        }
        held.add(name);
        try {
          if (beforeGrant) await beforeGrant();
          return await callback({ name, mode: 'exclusive' });
        } finally {
          held.delete(name);
        }
      },
    },
  });
  return held;
};

it.each(['other account', 'same MXID'] as const)(
  'does not publish an interrupted restore in another session (%s)',
  async (destination) => {
    const { releaseCapture } = await import('../capture/captureJournal');
    const recordingId = 'interrupted-cold-restore';
    const first = openPage();
    act(() => first.store.set(pendingVoiceSendDraftAtom, { ...failedDraft(), recordingId }));
    await settle();
    act(() => first.renderer.unmount());

    const saved = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => saved.get(key) ?? null,
      setItem: (key: string, value: string) => saved.set(key, value),
      removeItem: (key: string) => saved.delete(key),
    });
    const login = { baseUrl: 'https://example.org', deviceId: 'TEST', accessToken: 'test' };
    const otherId = destination === 'same MXID' ? userId : '@bob:example.org';
    const other = putSession({ ...login, userId: otherId, baseUrl: 'https://other.example.org' });
    const alice = putSession({ ...login, userId });
    const scanning = deferred();
    const resume = deferred();
    const held = stubLocks(undefined, () => {
      scanning.resolve();
      return resume.promise;
    });
    const store = createStore();
    const unwatch = watchComposerAccount(store);
    const oldClient = { ...mx } as MatrixClient;
    const otherClient = { ...mx, getUserId: () => otherId } as MatrixClient;
    function Composer({ client }: { client: MatrixClient }) {
      useSavedVoiceDraft(client);
      return null;
    }
    const page = (client: MatrixClient) =>
      React.createElement(Provider, { store }, React.createElement(Composer, { client }));
    let renderer!: ReactTestRenderer;
    try {
      act(() => {
        renderer = create(page(oldClient));
      });
      await scanning.promise;
      const interrupted = store.get(voiceDraftRestoresAtom).get(userId);
      act(() => {
        setActiveSession(other.sessionId);
        markClientDeactivated(oldClient);
        renderer.update(page(otherClient));
      });
      await act(async () => {
        resume.resolve();
        await interrupted;
      });
      await settle();
      expect(store.get(pendingVoiceSendDraftAtom)).toBeUndefined();
      expect(held.size).toBe(0);

      if (destination === 'same MXID') return;
      act(() => {
        setActiveSession(alice.sessionId);
        renderer.update(page(mx));
      });
      await settle();
      const restored = store.get(pendingVoiceSendDraftAtom);
      expect(restored?.recordingId).toBe(recordingId);
      expect(await restored?.file.text()).toBe('voice bytes');
      act(() => store.set(pendingVoiceSendDraftAtom, undefined));
      releaseCapture(recordingId);
      await settle();
      expect(store.get(pendingVoiceSendDraftAtom)).toBeUndefined();
    } finally {
      resume.resolve();
      act(() => renderer?.unmount());
      unwatch();
      releaseCapture(recordingId);
    }
  }
);

it.each([
  'companion accepted',
  'companion accepted while away',
  'companion accepted during return scan',
  'voice accepted',
  'returning client deactivated',
  'journal already deleted',
  'other draft in slot',
] as const)(
  'only offers unsent voice to the returned account after delivery settles (%s)',
  async (outcome) => {
    const journal = await import('../capture/captureJournal');
    const settlesDuringScan = outcome === 'companion accepted during return scan';
    const scanning = deferred();
    const resumeScan = deferred();
    stubLocks(
      settlesDuringScan
        ? () => {
            scanning.resolve();
            return resumeScan.promise;
          }
        : undefined
    );
    const items = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => items.set(key, value),
      removeItem: (key: string) => items.delete(key),
    });
    const login = { baseUrl: 'https://example.org', deviceId: 'TEST', accessToken: 'test' };
    const bobId = '@bob:example.org';
    const bob = putSession({ ...login, userId: bobId });
    const alice = putSession({ ...login, userId });
    const store = createStore();
    const unwatch = watchComposerAccount(store);
    const source = failedDraft();
    const returned = { ...source.context, threadId: '$current-thread' };
    const oldClient = { ...mx } as MatrixClient;
    const currentClient = { ...mx } as MatrixClient;
    const bobClient = { ...mx, getUserId: () => bobId } as MatrixClient;
    let acceptPut!: () => void;
    const put = new Promise<void>((resolve) => {
      acceptPut = resolve;
    });
    const oldSend = vi.fn(async () => {
      await put;
      if (outcome !== 'voice accepted') throw new Error('Only the companion was accepted');
    });
    const newSend = vi.fn();
    let recorder!: ReturnType<typeof useVoiceRecorder>;
    function Composer({ client }: { client: MatrixClient }) {
      const context = () =>
        client === oldClient
          ? source.context
          : { ...returned, ownerSessionId: client.getUserId()! };
      useSavedVoiceDraft(client, context, !settlesDuringScan || client !== oldClient);
      recorder = useVoiceRecorder({
        ownsPendingVoiceDraft: !!useAtomValue(pendingVoiceSendDraftAtom),
        onSendRecording: client === oldClient ? oldSend : newSend,
        getSendContext: context,
      });
      return null;
    }
    const page = (client: MatrixClient, key: string) =>
      React.createElement(Provider, { store }, React.createElement(Composer, { client, key }));
    let renderer!: ReactTestRenderer;
    try {
      act(() => {
        renderer = create(page(oldClient, 'old'));
      });
      await settle();
      const record = journal.beginVoiceRecording(userId, Date.now(), 'audio/ogg')!;
      await record.append(0, new Blob(['voice on disk']), 4_200);
      const snapshot: VoiceCaptureSnapshot = {
        phase: 'recording',
        elapsedMs: 4_200,
        waveform: [],
        sampleCount: 0,
        canPause: false,
        errorMessage: undefined,
      };
      const session: VoiceCaptureSession = {
        getSnapshot: () => snapshot,
        subscribe: () => () => undefined,
        start: async () => true,
        canStop: () => true,
        pause: () => false,
        resume: () => false,
        finish: async () => ({
          status: 'captured',
          recording: {
            file: source.file,
            duration: source.duration,
            waveform: source.waveform,
            recordingId: record.id,
          },
        }),
        park: () => undefined,
        reset: () => undefined,
        discard: () => record.remove(),
      };
      let delivery!: Promise<boolean>;
      await act(async () => {
        restoreLiveCapture(store, { kind: 'voice', session });
        delivery = recorder.send();
      });
      expect(oldSend).toHaveBeenCalledOnce();
      act(() => {
        setActiveSession(bob.sessionId);
        markClientDeactivated(oldClient);
        renderer.update(page(bobClient, 'bob'));
      });
      await settle();
      expect(store.get(pendingVoiceSendDraftAtom)).toBeUndefined();
      const returnToOwner = () =>
        act(async () => {
          setActiveSession(alice.sessionId);
          renderer.update(page(currentClient, 'returned'));
        });
      const settleWhileAway = outcome === 'companion accepted while away';
      if (!settleWhileAway) {
        await returnToOwner();
        if (settlesDuringScan) await scanning.promise;
        await settle();
        expect(store.get(pendingVoiceSendDraftAtom)).toBeUndefined();
      }
      if (outcome === 'returning client deactivated') markClientDeactivated(currentClient);
      if (outcome === 'journal already deleted') {
        await journal.deleteCapture(record.id);
        const older = journal.beginVoiceRecording(userId, Date.now() - 10_000, 'audio/ogg')!;
        await older.append(0, new Blob(['unrelated audio']), 900);
        older.release();
      }
      if (outcome === 'other draft in slot') {
        act(() => store.set(pendingVoiceSendDraftAtom, { ...source, recovered: true }));
      }

      await act(async () => {
        acceptPut();
        expect(await delivery).toBe(outcome === 'voice accepted');
      });
      resumeScan.resolve();
      await settle();
      expect(oldSend).toHaveBeenCalledOnce();
      expect(newSend).not.toHaveBeenCalled();
      if (settleWhileAway) {
        expect(store.get(pendingVoiceSendDraftAtom)).toBeUndefined();
        await returnToOwner();
        await settle();
      }
      if (outcome === 'other draft in slot') {
        expect(store.get(pendingVoiceSendDraftAtom)?.file).toBe(source.file);
        act(() => store.set(pendingVoiceSendDraftAtom, undefined));
        await settle();
      }
      if (outcome !== 'companion accepted' && !settleWhileAway && !settlesDuringScan) {
        expect(store.get(pendingVoiceSendDraftAtom)).toBeUndefined();
        return;
      }
      const recovered = store.get(pendingVoiceSendDraftAtom);
      expect(recovered).toMatchObject({
        recordingId: record.id,
        recovered: true,
        context: returned,
      });
      expect(await recovered?.file.text()).toBe('voice on disk');
      await act(async () => {
        expect(await recorder.retry()).toBe(true);
      });
      expect(newSend).toHaveBeenCalledExactlyOnceWith(recovered?.file, 4_200, undefined, returned);
      expect(store.get(pendingVoiceSendDraftAtom)).toBeUndefined();
    } finally {
      resumeScan.resolve();
      act(() => renderer?.unmount());
      unwatch();
      await journal.clearCaptureJournal(userId);
    }
  }
);

it('restores the failed-send copy instead of offering the same recording as recovered', async () => {
  const journal = await import('../capture/captureJournal');
  stubLocks();
  try {
    const recording = journal.beginVoiceRecording(userId, Date.now(), 'audio/ogg')!;
    await recording.append(0, new Blob(['journal audio']), 4_000);
    const first = openPage();
    await settle();
    act(() =>
      first.store.set(pendingVoiceSendDraftAtom, { ...failedDraft(), recordingId: recording.id })
    );
    await settle();
    act(() => first.renderer.unmount());
    journal.releaseCapture(recording.id);

    const store = await reloadPage(() => failedDraft().context);
    const draft = store.get(reloadedAtom());
    expect(draft?.recordingId).toBe(recording.id);
    expect(draft?.errorMessage).toBe('M_UNKNOWN: injected');
    expect(draft?.recovered).toBeFalsy();
  } finally {
    await journal.clearCaptureJournal(userId);
  }
});

it.each(['send', 'discard'])(
  'offers a left room’s recording once after reload, then can %s it',
  async (action) => {
    const journal = await import('../capture/captureJournal');
    stubLocks();
    try {
      const recording = journal.beginVoiceRecording(userId, Date.now(), 'audio/ogg')!;
      await recording.append(0, new Blob(['journal audio']), 4_200);
      const first = openPage();
      await settle();
      act(() =>
        first.store.set(pendingVoiceSendDraftAtom, { ...failedDraft(), recordingId: recording.id })
      );
      await settle();
      act(() => first.renderer.unmount());
      journal.releaseCapture(recording.id);
      membership = KnownMembership.Leave; // The client still has the Room object.

      const newRoom = {
        roomId: '!another:example.org',
        getMyMembership: () => KnownMembership.Join,
      } as Room;
      const context = {
        ...failedDraft().context,
        room: newRoom,
        roomId: newRoom.roomId,
        threadId: undefined,
      };
      const offerContext = vi.fn(() => context);
      const store = await reloadPage(offerContext);
      const atom = reloadedAtom();
      const recovered = store.get(atom);
      expect(recovered).toMatchObject({ recordingId: recording.id, recovered: true, context });
      expect(offerContext).toHaveBeenCalledOnce();
      expect(await recovered?.file.text()).toBe('journal audio');

      const { createVoiceSendDraftController: createController } =
        await import('./voiceSendDraftController');
      const controller = createController({
        read: () => store.get(atom),
        write: (draft) => store.set(atom, draft),
      });
      if (action === 'send') {
        const sendRecording = vi.fn();
        expect(
          await controller.retry({
            sameAccount: () => true,
            claim: () => true,
            context: () => context,
            sendRecording,
            onFailure: vi.fn(),
          })
        ).toBe(true);
        expect(sendRecording).toHaveBeenCalledExactlyOnceWith(
          recovered?.file,
          4_200,
          undefined,
          context
        );
      } else {
        await controller.discardPending();
      }
      expect(store.get(atom)).toBeUndefined();
      // Even if the original room is joined again, neither copy remains to restore.
      membership = KnownMembership.Join;
      const next = await reloadPage(() => context);
      expect(next.get(reloadedAtom())).toBeUndefined();
    } finally {
      await journal.clearCaptureJournal(userId);
    }
  }
);

describe('useSavedVoiceDraft', () => {
  it.each(['paused dictation', 'pending discard', 'active voice'] as const)(
    'keeps parked voice recovery independent of %s',
    async (capture) => {
      const first = openPage();
      act(() => first.store.set(pendingVoiceSendDraftAtom, failedDraft()));
      await settle();
      act(() => first.renderer.unmount());

      const store = createStore();
      const deletion = deferred();
      const discarding =
        capture === 'pending discard' ? trackCaptureDiscard(store, () => deletion.promise) : null;
      const session = {
        getSnapshot: () => ({ phase: 'paused' }),
        subscribe: () => () => undefined,
      };
      if (capture === 'paused dictation') {
        restoreLiveCapture(store, {
          kind: 'dictation',
          session: session as unknown as DictationSession,
        });
      } else if (capture === 'active voice') {
        restoreLiveCapture(store, {
          kind: 'voice',
          session: session as unknown as VoiceCaptureSession,
        });
      }
      const { renderer } = openPage(store);
      try {
        await settle();
        if (capture !== 'paused dictation') {
          expect(store.get(pendingVoiceSendDraftAtom)).toBeUndefined();
        }
        if (capture === 'active voice') return;
        await act(async () => {
          deletion.resolve();
          await discarding;
        });
        if (discarding) await settle();
        expect(store.get(pendingVoiceSendDraftAtom)?.context.threadId).toBe('$thread');
      } finally {
        act(() => renderer.unmount());
      }
    }
  );

  it('keeps a failed voice message across a reload, where it was meant to go', async () => {
    const first = openPage();
    await settle();
    act(() => first.store.set(pendingVoiceSendDraftAtom, failedDraft()));
    await settle();
    act(() => first.renderer.unmount());

    const store = await reloadPage();

    const restored = store.get(reloadedAtom());
    expect(restored?.duration).toBe(4_200);
    expect(restored?.waveform).toEqual([1, 4, 2]);
    expect(restored?.errorMessage).toBe('M_UNKNOWN: injected');
    expect(await restored?.file.text()).toBe('voice bytes');
    expect(restored?.context).toMatchObject({
      ownerSessionId: userId,
      roomId: room.roomId,
      threadId: '$thread',
      threadingEnabled: true,
    });
    expect(restored?.context.room).toBe(room);
  });

  it('brings nothing back where no recording can show, and leaves it for a reload', async () => {
    const first = openPage();
    await settle();
    act(() =>
      first.store.set(pendingVoiceSendDraftAtom, { ...failedDraft(), recordingId: 'kept' })
    );
    await settle();
    act(() => first.renderer.unmount());
    const held = stubLocks();

    // A page whose composer takes text only: it reads nothing, and holds no recording.
    const textOnly = await reloadPage(undefined, false);
    expect(textOnly.get(reloadedAtom())).toBeUndefined();
    expect(held.size).toBe(0);

    const store = await reloadPage();
    expect(store.get(reloadedAtom())?.recordingId).toBe('kept');
  });

  it("keeps a recording from a thread's own view for a view of that thread", async () => {
    const first = openPage();
    await settle();
    const draft = failedDraft();
    act(() =>
      first.store.set(pendingVoiceSendDraftAtom, {
        ...draft,
        context: { ...draft.context, threadView: true },
      })
    );
    await settle();
    act(() => first.renderer.unmount());

    const store = await reloadPage();

    expect(store.get(reloadedAtom())?.context).toMatchObject({
      roomId: room.roomId,
      threadId: '$thread',
      threadView: true,
    });
  });

  it('matches the recording id before deleting a failed-send copy', async () => {
    const { store, renderer } = openPage();
    await settle();
    act(() => store.set(pendingVoiceSendDraftAtom, { ...failedDraft(), recordingId: 'new' }));
    await settle();
    act(() => renderer.unmount());
    await clearSavedVoiceDraft(userId, 'old');
    const restored = await reloadPage();
    expect(restored.get(reloadedAtom())?.recordingId).toBe('new');
  });

  it.each(['retry', 'discard'])(
    'forgets a failed-send copy when %s settles without a mounted composer',
    async (action) => {
      const page = openPage();
      const controller = createVoiceSendDraftController({
        read: () => page.store.get(pendingVoiceSendDraftAtom),
        write: (draft) => page.store.set(pendingVoiceSendDraftAtom, draft),
      });
      await settle();
      act(() => page.store.set(pendingVoiceSendDraftAtom, failedDraft()));
      await settle();
      let sent!: () => void;
      const inFlight = new Promise<void>((resolve) => {
        sent = resolve;
      });
      let result: Promise<boolean> | undefined;
      act(() => {
        if (action === 'retry')
          result = controller.retry({
            sameAccount: () => true,
            claim: () => true,
            sendRecording: () => inFlight,
            onFailure: vi.fn(),
          });
        page.renderer.unmount();
      });
      if (action === 'retry') {
        sent();
        expect(await result).toBe(true);
      } else {
        await controller.discardPending();
        await settle();
      }
      const store = await reloadPage();
      expect(store.get(reloadedAtom())).toBeUndefined();
    }
  );

  it('round-trips midTurnMode across reload and ignores invalid stored values', async () => {
    const page = openPage();
    await settle();
    const draft = failedDraft();
    draft.context.midTurnMode = 'queue';
    act(() => page.store.set(pendingVoiceSendDraftAtom, draft));
    await settle();
    act(() => page.renderer.unmount());

    const restoredStore = await reloadPage();
    expect(restoredStore.get(reloadedAtom())?.context.midTurnMode).toBe('queue');

    const db = await openDB('mindroom-voice-drafts', 1);
    const record = await db.get('drafts', userId);
    await db.put('drafts', { ...record, midTurnMode: 'bogus' });
    db.close();

    const sanitizedStore = await reloadPage();
    expect(sanitizedStore.get(reloadedAtom())?.context.midTurnMode).toBeUndefined();
  });
});
