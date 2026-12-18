// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import type { IContent, MatrixClient, Room } from 'matrix-js-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { markClientDeactivated } from '../matrix/client/closeClient';
import { MID_TURN_MODE_KEY } from '../matrix/protocol/midTurn';
import { createPasteMarker } from '../matrix/protocol/pasteAttachmentMarker';
import { DEFAULT_SETTINGS, settingsAtom } from '../preferences/settings';
import type { MidTurnMode } from '../preferences/midTurnModes';
import type { TUploadItem } from '../matrix/state/upload';
import {
  composerUploadItemsAtom,
  getSpaceThreadsDraftKey,
  pendingVoiceSendDraftAtom,
  roomUploadAtomFamily,
  type StagedList,
} from './roomInputDrafts';
import type { RoomInputAttachmentAccess } from './roomInputAttachmentAccess';
import type { StartRoomInputSendSessionOptions } from './useRoomInputSendSessionController';
import { useRoomInputUploadTransport } from './useRoomInputUploadTransport';
import { useRoomInputVoice } from './useRoomInputVoice';
import { liveCaptureAtom } from './capture/liveCapture';
import type { VoiceCaptureSession, VoiceCaptureSnapshot } from './voice/voiceCaptureSession';

vi.mock('../matrix/hooks/useMediaConfig', () => ({ useMediaConfig: () => ({}) }));
vi.mock(import('./voice/savedVoiceDraft'), async (importOriginal) => ({
  ...(await importOriginal()),
  useSavedVoiceDraft: () => undefined,
  clearSavedVoiceDraft: async () => undefined,
}));
vi.mock(import('../matrix/matrix'), async (importOriginal) => ({
  ...(await importOriginal()),
  encryptFile: async <T extends Blob>(file: T) => ({
    file: new File(['synthetic ciphertext'], file instanceof File ? file.name : 'file', {
      type: 'application/octet-stream',
    }),
    originalFile: file,
    encInfo: {
      v: 'v2',
      key: { alg: 'A256CTR', ext: true, k: 'fixture', key_ops: ['encrypt', 'decrypt'], kty: 'oct' },
      iv: 'test-iv',
      hashes: { sha256: 'test-hash' },
    } satisfies NonNullable<TUploadItem['encInfo']>,
  }),
}));

const ROOM_ID = '!harbour:example.org';
const THREAD_ID = '$thread-1';
const SNAPSHOT: VoiceCaptureSnapshot = {
  phase: 'recording',
  elapsedMs: 1500,
  waveform: [100, 200],
  sampleCount: 2,
  canPause: true,
  errorMessage: undefined,
};

const createSession = (name = 'voice.ogg'): VoiceCaptureSession =>
  ({
    getSnapshot: () => SNAPSHOT,
    subscribe: () => () => undefined,
    canStop: () => true,
    finish: async () => ({
      status: 'captured',
      recording: {
        file: new File(['voice'], name, { type: 'audio/ogg' }),
        duration: 1500,
        waveform: [100, 200],
      },
    }),
    reset: () => undefined,
  }) as unknown as VoiceCaptureSession;

const setup = (
  defaultMidTurn: MidTurnMode = 'queue',
  extra?: {
    encrypted?: boolean;
    stagedList?: StagedList;
    prepareAttachmentsForSend?: (room: Room, items?: TUploadItem[]) => Promise<TUploadItem[]>;
  }
) => {
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(function rects(
    this: HTMLElement
  ) {
    return (this.isConnected ? [{}] : []) as unknown as DOMRectList;
  });
  let encrypted = extra?.encrypted ?? false;
  const room = {
    roomId: ROOM_ID,
    name: 'Harbour',
    getMyMembership: () => 'join',
    getMembers: () => [],
    hasEncryptionStateEvent: () => encrypted,
    getEventForTxnId: () => undefined,
  } as unknown as Room;
  const store = createStore();
  store.set(settingsAtom, { ...DEFAULT_SETTINGS, midTurnSend: defaultMidTurn });
  store.set(liveCaptureAtom, { kind: 'voice', session: createSession() });

  const sendMessage = vi.fn<(roomId: string, content: IContent) => Promise<{ event_id: string }>>(
    async () => ({ event_id: '$voice-evt' })
  );
  const mx = {
    getUserId: () => '@alice:example.org',
    getRoom: (id: string) => (id === ROOM_ID ? room : null),
    makeTxnId: () => 'voice-txn',
    sendMessage,
  } as unknown as MatrixClient;

  const staged: TUploadItem[] = [];
  const attachments: RoomInputAttachmentAccess = {
    snapshot: () => ({ staged: [...staged], enrolled: [], uploads: [] }),
    append: vi.fn(),
    remove: vi.fn(),
    release: vi.fn(),
    enroll: vi.fn(),
    clearEnrollment: vi.fn(),
    protectPasteItems: () => () => undefined,
    subscribe: () => () => undefined,
  };
  const uploadItem = vi.fn(async (item: TUploadItem) => {
    const mxc = `mxc://example.org/${item.encInfo ? 'encrypted-' : ''}${item.file.name}`;
    store.set(roomUploadAtomFamily(item.file), { mxc });
    return mxc;
  });
  const restoreText = vi.fn();
  let transport!: ReturnType<typeof useRoomInputUploadTransport>;
  const sendVoiceItem = vi.fn<ReturnType<typeof useRoomInputUploadTransport>['sendVoiceItem']>(
    (...args) => transport.sendVoiceItem(...args)
  );
  const startSendSession = vi.fn<(options?: StartRoomInputSendSessionOptions) => Promise<void>>(
    async () => undefined
  );

  let voice!: ReturnType<typeof useRoomInputVoice>;
  function Harness() {
    transport = useRoomInputUploadTransport(mx, store, room);
    voice = useRoomInputVoice({
      mx,
      composer: {
        getContext: () => ({
          roomId: ROOM_ID,
          room,
          threadId: THREAD_ID,
          replyDraft: undefined,
          threadingEnabled: true,
        }),
        snapshotText: () => [{ type: 'paragraph', children: [{ text: 'caption' }] }] as never,
        resetText: vi.fn(),
        restoreText,
        clearConsumedReply: vi.fn(),
      },
      attachments,
      transport: {
        createVoiceUploadItems: transport.createVoiceUploadItems,
        uploadItem,
        uploadItemWhileStaged: async (_list, item) => {
          await uploadItem(item);
          return item;
        },
        sendVoiceItem,
      },
      sessions: { hasActiveSendSession: () => false, startSendSession },
      stagedList: extra?.stagedList ?? composerUploadItemsAtom(ROOM_ID, undefined),
      deferredDraft: extra?.prepareAttachmentsForSend !== undefined,
      prepareAttachmentsForSend:
        extra?.prepareAttachmentsForSend ?? (async (_room, items) => items),
    });
    return <>{voice.renderRecorder(() => void voice.sendAtPress(() => undefined, false))}</>;
  }

  render(
    <Provider store={store}>
      <Harness />
    </Provider>
  );
  return {
    mx,
    enableEncryption: () => {
      encrypted = true;
    },
    store,
    staged,
    getVoice: () => voice,
    uploadItem,
    restoreText,
    sendMessage,
    sendVoiceItem,
    startSendSession,
  };
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it.each([
  { action: 'Send', change: 'logout' },
  { action: 'Retry', change: 'logout' },
  { action: 'Send', change: 'late encryption' },
  { action: 'Retry', change: 'late encryption' },
])(
  'keeps the recording after $change during a held voice $action',
  async ({ action, change }) => {
    const { mx, enableEncryption, store, getVoice, sendMessage, uploadItem } = setup();
    const send = () => getVoice().sendAtPress(() => undefined, false);
    if (action === 'Retry') {
      sendMessage.mockRejectedValueOnce(new Error('Try again'));
      await act(async () => {
        await send();
      });
      expect(store.get(pendingVoiceSendDraftAtom)).toBeDefined();
      sendMessage.mockClear();
    }

    let finishUpload!: (mxc: string) => void;
    const upload = new Promise<string>((resolve) => {
      finishUpload = resolve;
    });
    uploadItem.mockClear().mockReturnValueOnce(upload);
    let sending: Promise<void> | undefined;
    await act(async () => {
      sending = send();
    });
    expect(uploadItem).toHaveBeenCalledOnce();
    expect(sendMessage).not.toHaveBeenCalled();
    const [item] = uploadItem.mock.calls[0]!;
    const recording = item.originalFile;
    expect(item.encInfo).toBeUndefined();
    expect(item.file).toBe(recording);

    await act(async () => {
      if (change === 'logout') markClientDeactivated(mx);
      else enableEncryption();
      finishUpload('mxc://example.org/voice');
      await sending;
    });
    expect(sendMessage).not.toHaveBeenCalled();
    expect(store.get(pendingVoiceSendDraftAtom)?.file).toBe(recording);
    expect(store.get(pendingVoiceSendDraftAtom)?.inFlight).toBeUndefined();

    if (change === 'logout') return;
    await act(async () => {
      await send();
    });
    expect(uploadItem).toHaveBeenCalledTimes(2);
    const [retryItem] = uploadItem.mock.calls[1]!;
    expect(retryItem.originalFile).toBe(recording);
    expect(retryItem.file).not.toBe(recording);
    expect(sendMessage).toHaveBeenCalledOnce();
    const sentContent = sendMessage.mock.calls[0]?.[1];
    expect(sentContent).toMatchObject({
      msgtype: 'm.audio',
      file: { url: 'mxc://example.org/encrypted-voice.ogg', v: 'v2' },
    });
    expect(sentContent).not.toHaveProperty('url');
    expect(store.get(pendingVoiceSendDraftAtom)).toBeUndefined();
  }
);

describe('useRoomInputVoice mid-turn mode', () => {
  it('sends standalone voice with an explicit pick or the default midTurnSend setting', async () => {
    const { store, getVoice, sendVoiceItem } = setup('queue');
    expect(getVoice().hasVoice).toBe(true);

    await act(async () => {
      await getVoice().sendAtPress(() => undefined, false, 'steer');
    });
    expect(sendVoiceItem.mock.calls[0]?.[4]).toBe('steer');

    act(() => store.set(liveCaptureAtom, { kind: 'voice', session: createSession('second.ogg') }));
    await act(async () => {
      await getVoice().sendAtPress(() => undefined, false);
    });
    expect(sendVoiceItem.mock.calls[1]?.[4]).toBe('queue');
  });

  it('passes the picked mid-turn mode to startSendSession for voice + companion bundles', async () => {
    const { store, staged, getVoice, startSendSession, sendVoiceItem } = setup('auto');
    const companionFile = new File(['photo'], 'pier.png', { type: 'image/png' });
    const companionItem: TUploadItem = {
      file: companionFile,
      originalFile: companionFile,
      encInfo: undefined,
      metadata: { markedAsSpoiler: false },
    };
    staged.push(companionItem);
    store.set(composerUploadItemsAtom(ROOM_ID, undefined), { type: 'PUT', item: [companionItem] });
    store.set(roomUploadAtomFamily(companionFile), { mxc: 'mxc://example.org/pier.png' });

    const textContent = (mode?: MidTurnMode): IContent => ({
      msgtype: 'm.text',
      body: 'Look at this',
      [MID_TURN_MODE_KEY]: mode ?? 'auto',
    });
    await act(async () => {
      await getVoice().sendAtPress(textContent, false, 'steer');
    });

    expect(sendVoiceItem).not.toHaveBeenCalled();
    expect(startSendSession.mock.calls[0]?.[0]).toMatchObject({
      midTurnMode: 'steer',
      textContent: { body: 'Look at this', [MID_TURN_MODE_KEY]: 'steer' },
    });
  });

  it('preserves a parked voice mode on ordinary Send and lets an explicit pick override it', async () => {
    const { store, getVoice, sendVoiceItem } = setup('auto');
    sendVoiceItem
      .mockRejectedValueOnce(new Error('first failure'))
      .mockRejectedValueOnce(new Error('second failure'));

    // First attempt with explicit Queue fails and parks through the real draft controller.
    await act(async () => {
      await getVoice().sendAtPress(() => undefined, false, 'queue');
    });
    expect(store.get(pendingVoiceSendDraftAtom)?.context.midTurnMode).toBe('queue');
    expect(getVoice().hasVoice).toBe(true);

    // Ordinary main Send (no explicit pick, while default setting is Auto) keeps Queue.
    const seenModes: Array<MidTurnMode | undefined> = [];
    await act(async () => {
      await getVoice().sendAtPress((mode) => {
        seenModes.push(mode);
        return undefined;
      }, false);
    });
    expect(seenModes).toEqual(['queue']);
    expect(sendVoiceItem.mock.calls[1]?.[4]).toBe('queue');

    // Explicit menu pick on retry overrides the parked Queue mode with Steer.
    await act(async () => {
      await getVoice().sendAtPress(() => undefined, false, 'steer');
    });
    expect(sendVoiceItem.mock.calls[2]?.[4]).toBe('steer');
    expect(store.get(pendingVoiceSendDraftAtom)).toBeUndefined();
  });

  it('prepares deferred staged companions for an encrypted target room before combining with voice', async () => {
    const spaceKey = getSpaceThreadsDraftKey('@alice:example.org', '!space:example.org');
    const stagedList = composerUploadItemsAtom(spaceKey, undefined);
    const rawFile = new File(['img'], 'photo.png', { type: 'image/png' });
    const rawItem: TUploadItem = {
      file: rawFile,
      originalFile: rawFile,
      encInfo: undefined,
      metadata: { markedAsSpoiler: false },
    };
    const encItem: TUploadItem = {
      ...rawItem,
      file: new File(['enc'], 'photo.png', { type: 'application/octet-stream' }),
      encInfo: { v: 'v2' } as TUploadItem['encInfo'],
    };
    const storeRef: { current?: ReturnType<typeof createStore> } = {};
    const prepareAttachmentsForSend = vi.fn(async () => {
      storeRef.current!.set(stagedList, { type: 'REPLACE', item: rawItem, replacement: encItem });
      return [encItem];
    });
    const { store, staged, getVoice, startSendSession } = setup('auto', {
      encrypted: true,
      stagedList,
      prepareAttachmentsForSend,
    });
    storeRef.current = store;
    staged.push(rawItem);
    store.set(stagedList, { type: 'PUT', item: [rawItem] });

    await act(async () => {
      await getVoice().sendAtPress(() => undefined, false);
    });

    expect(prepareAttachmentsForSend).toHaveBeenCalledTimes(1);
    expect(startSendSession.mock.calls[0]?.[0]?.batch?.fileItems[0]).toBe(encItem);
  });

  it('blocks voice handoff and restores caption when a referenced paste companion upload fails, while unrelated failures still send', async () => {
    const pasteFile = new File(['big paste'], 'mindroom-paste-abc123.txt', { type: 'text/plain' });
    const pasteMeta = { id: 'paste-abc123', chars: 9, fileName: pasteFile.name };
    const pasteItem: TUploadItem = {
      file: pasteFile,
      originalFile: pasteFile,
      encInfo: undefined,
      metadata: { markedAsSpoiler: false, mindroomPasteAttachment: pasteMeta },
    };
    const { store, staged, getVoice, uploadItem, restoreText, startSendSession } = setup('auto');
    staged.push(pasteItem);
    store.set(composerUploadItemsAtom(ROOM_ID, undefined), { type: 'PUT', item: [pasteItem] });
    uploadItem.mockImplementation(async (item) => {
      if (item.file === pasteFile) throw new Error('paste upload failed');
      const mxc = `mxc://example.org/${item.file.name}`;
      store.set(roomUploadAtomFamily(item.file), { mxc });
      return mxc;
    });

    const marker = createPasteMarker(pasteMeta);
    await act(async () => {
      await getVoice().sendAtPress(
        () => ({ msgtype: 'm.text', body: `${marker} check this` }),
        false
      );
    });
    expect(startSendSession).not.toHaveBeenCalled();
    expect(restoreText).toHaveBeenCalledTimes(1);

    // Unrelated failed file does not block voice + caption.
    cleanup();
    const otherFile = new File(['x'], 'photo.png', { type: 'image/png' });
    const otherItem: TUploadItem = {
      file: otherFile,
      originalFile: otherFile,
      encInfo: undefined,
      metadata: { markedAsSpoiler: false },
    };
    const next = setup('auto');
    next.staged.push(otherItem);
    next.store.set(composerUploadItemsAtom(ROOM_ID, undefined), { type: 'PUT', item: [otherItem] });
    next.uploadItem.mockImplementation(async (item) => {
      if (item.file === otherFile) throw new Error('photo upload failed');
      const mxc = `mxc://example.org/${item.file.name}`;
      next.store.set(roomUploadAtomFamily(item.file), { mxc });
      return mxc;
    });
    await act(async () => {
      await next
        .getVoice()
        .sendAtPress(() => ({ msgtype: 'm.text', body: 'Plain caption' }), false);
    });
    expect(next.startSendSession).toHaveBeenCalledTimes(1);
  });
});
