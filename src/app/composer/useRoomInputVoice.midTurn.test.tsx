// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MID_TURN_MODE_KEY } from '../matrix/protocol/midTurn';
import { createPasteMarker } from '../matrix/protocol/pasteAttachmentMarker';
import { threadModelContent, type ThreadModelContent } from '../matrix/protocol/threadModel';
import { MarkdownLoadError } from '../rich-text/markdown/loadMarkdownEngine';
import { DEFAULT_SETTINGS, settingsAtom } from '../preferences/settings';
import type { MidTurnMode } from '../preferences/midTurnModes';
import type { TUploadItem } from '../matrix/state/upload';
import {
  composerUploadItemsAtom,
  getSpaceThreadsDraftKey,
  pendingVoiceSendDraftAtom,
  roomUploadAtomFamily,
  type StagedList,
  voiceAutoSendPendingAtom,
} from './roomInputDrafts';
import type { RoomInputAttachmentAccess } from './roomInputAttachmentAccess';
import type { StartRoomInputSendSessionOptions } from './useRoomInputSendSessionController';
import type { useRoomInputUploadTransport } from './useRoomInputUploadTransport';
import { useRoomInputVoice } from './useRoomInputVoice';
import { liveCaptureAtom } from './capture/liveCapture';
import type { VoiceCaptureSession, VoiceCaptureSnapshot } from './voice/voiceCaptureSession';

vi.mock('../matrix/hooks/useMediaConfig', () => ({ useMediaConfig: () => ({}) }));
vi.mock('./voice/savedVoiceDraft', async () => {
  const { atom } = await import('jotai');
  return {
    useSavedVoiceDraft: () => undefined,
    clearSavedVoiceDraft: async () => undefined,
    voiceDraftRestoresAtom: atom<ReadonlyMap<string, Promise<void> | null>>(new Map()),
  };
});

const captionDraft = (body: string, mode?: MidTurnMode) => ({
  content: { msgtype: 'm.text', body, [MID_TURN_MODE_KEY]: mode },
  format: () => undefined,
});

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
    rootModel?: ThreadModelContent;
    stagedList?: StagedList;
    prepareAttachmentsForSend?: (room: Room, items?: TUploadItem[]) => Promise<TUploadItem[]>;
  }
) => {
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(function rects(
    this: HTMLElement
  ) {
    return (this.isConnected ? [{}] : []) as unknown as DOMRectList;
  });
  const room = {
    roomId: ROOM_ID,
    name: 'Harbour',
    getMyMembership: () => 'join',
    getMembers: () => [],
    hasEncryptionStateEvent: () => Boolean(extra?.encrypted),
  } as unknown as Room;
  const store = createStore();
  store.set(settingsAtom, { ...DEFAULT_SETTINGS, midTurnSend: defaultMidTurn });
  store.set(liveCaptureAtom, { kind: 'voice', session: createSession() });

  const mx = {
    getUserId: () => '@alice:example.org',
    getRoom: (id: string) => (id === ROOM_ID ? room : null),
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
    const mxc = `mxc://example.org/${item.file.name}`;
    store.set(roomUploadAtomFamily(item.file), { mxc });
    return mxc;
  });
  const restoreText = vi.fn();
  const resetText = vi.fn();
  let rootModel = extra?.rootModel;
  const takeRootModelDraft = () => {
    const model = rootModel;
    rootModel = undefined;
    return model;
  };
  const restoreRootModelDraft = vi.fn((_room: Room, model: ThreadModelContent) => {
    rootModel = model;
  });
  const sendVoiceItem = vi.fn<ReturnType<typeof useRoomInputUploadTransport>['sendVoiceItem']>(
    async () => '$voice-evt'
  );
  const startSendSession = vi.fn<(options?: StartRoomInputSendSessionOptions) => Promise<void>>(
    async () => undefined
  );

  let voice!: ReturnType<typeof useRoomInputVoice>;
  function Harness() {
    voice = useRoomInputVoice({
      mx,
      composer: {
        getContext: () => ({
          roomId: ROOM_ID,
          room,
          threadId: extra?.rootModel ? undefined : THREAD_ID,
          replyDraft: undefined,
          threadingEnabled: true,
        }),
        snapshotText: () => [{ type: 'paragraph', children: [{ text: 'caption' }] }] as never,
        resetText,
        restoreText,
        clearConsumedReply: vi.fn(),
      },
      attachments,
      transport: {
        createVoiceUploadItems: async (file) => [
          {
            file,
            originalFile: file,
            encInfo: undefined,
            metadata: { markedAsSpoiler: false, voiceMessage: { duration: 1500, waveform: [100] } },
          },
        ],
        uploadItem,
        uploadItemWhileStaged: async (_list, item) => {
          await uploadItem(item);
          return item;
        },
        sendVoiceItem,
      },
      sessions: { hasActiveSendSession: () => false, startSendSession },
      takeRootModelDraft,
      restoreRootModelDraft,
      stagedList: extra?.stagedList ?? composerUploadItemsAtom(ROOM_ID, undefined),
      prepareAttachmentsForSend: extra?.prepareAttachmentsForSend,
    });
    return <>{voice.renderRecorder(() => void voice.sendAtPress(() => undefined, false))}</>;
  }

  render(
    <Provider store={store}>
      <Harness />
    </Provider>
  );
  return {
    store,
    room,
    staged,
    getVoice: () => voice,
    uploadItem,
    restoreText,
    restoreRootModelDraft,
    resetText,
    sendVoiceItem,
    startSendSession,
  };
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('useRoomInputVoice mid-turn mode', () => {
  it('sends standalone voice with an explicit pick or the default midTurnSend setting', async () => {
    const { store, getVoice, sendVoiceItem } = setup('queue');
    expect(getVoice().hasVoice).toBe(true);

    const onTextPrepared = vi.fn();
    await act(async () => {
      await getVoice().sendAtPress(() => undefined, false, 'steer', onTextPrepared);
    });
    expect(sendVoiceItem.mock.calls[0]?.[3]).toBeUndefined();
    expect(sendVoiceItem.mock.calls[0]?.[4]).toBe('steer');
    expect(onTextPrepared).not.toHaveBeenCalled();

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

    const takeTextDraft = (mode?: MidTurnMode) => captionDraft('Look at this', mode);
    await act(async () => {
      await getVoice().sendAtPress(takeTextDraft, false, 'steer');
    });

    expect(sendVoiceItem).not.toHaveBeenCalled();
    expect(startSendSession.mock.calls[0]?.[0]).toMatchObject({
      midTurnMode: 'steer',
      rootModel: null,
      textContent: { body: 'Look at this', [MID_TURN_MODE_KEY]: 'steer' },
    });
  });

  it('restores a root model and caption when voice caption Markdown fails to load', async () => {
    const rootModel = threadModelContent('@router:example.org', 'DEV1', 'fast@high');
    const {
      store,
      room,
      getVoice,
      resetText,
      restoreText,
      restoreRootModelDraft,
      startSendSession,
    } = setup('queue', { rootModel });
    const onTextPrepared = vi.fn();
    let rejectFormatting!: (error: Error) => void;
    const formatting = new Promise<never>((_, reject) => {
      rejectFormatting = reject;
    });
    // The recording's stop and the draft reset happen before the Markdown promise settles.
    await act(async () => {
      const sending = getVoice().sendAtPress(
        () => ({ ...captionDraft('__caption__'), format: () => formatting }),
        false,
        undefined,
        onTextPrepared
      );
      expect(store.get(liveCaptureAtom)).toBeUndefined();
      expect(store.get(voiceAutoSendPendingAtom)).toBe(true);
      expect(resetText).toHaveBeenCalledOnce();
      expect(startSendSession).not.toHaveBeenCalled();
      expect(onTextPrepared).not.toHaveBeenCalled();
      rejectFormatting(new MarkdownLoadError('failed'));
      await sending;
    });
    expect(restoreText).toHaveBeenCalledWith(ROOM_ID, expect.any(Array), undefined);
    expect(store.get(pendingVoiceSendDraftAtom)?.context.roomId).toBe(ROOM_ID);
    expect(store.get(voiceAutoSendPendingAtom)).toBe(false);
    expect(restoreRootModelDraft).toHaveBeenCalledExactlyOnceWith(room, rootModel);
    expect(onTextPrepared).not.toHaveBeenCalled();
    await act(async () => {
      await getVoice().sendAtPress(
        () => ({
          ...captionDraft('__caption__'),
          format: async () => '<p><strong>caption</strong></p>',
        }),
        false,
        undefined,
        onTextPrepared
      );
    });
    expect(startSendSession.mock.calls[0]?.[0]).toMatchObject({
      rootModel,
      textContent: { formatted_body: '<p><strong>caption</strong></p>' },
    });
    expect(onTextPrepared).toHaveBeenCalledOnce();
    expect(restoreRootModelDraft).toHaveBeenCalledTimes(1);
  });

  it.each([
    { kind: 'standalone', caption: undefined },
    { kind: 'bundled', caption: captionDraft('Caption') },
  ])(
    'restores a root model when the $kind voice upload fails before handoff',
    async ({ caption }) => {
      const rootModel = threadModelContent('@router:example.org', 'DEV1', 'fast@high');
      const { room, getVoice, uploadItem, sendVoiceItem, startSendSession, restoreRootModelDraft } =
        setup('queue', { rootModel });
      uploadItem.mockRejectedValueOnce(new Error('upload unavailable'));

      await act(async () => {
        await getVoice().sendAtPress(() => caption, false);
      });

      expect(startSendSession).not.toHaveBeenCalled();
      expect(sendVoiceItem).not.toHaveBeenCalled();
      expect(restoreRootModelDraft).toHaveBeenCalledExactlyOnceWith(room, rootModel);
    }
  );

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
      await getVoice().sendAtPress(() => captionDraft(`${marker} check this`), false);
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
      await next.getVoice().sendAtPress(() => captionDraft('Plain caption'), false);
    });
    expect(next.startSendSession).toHaveBeenCalledTimes(1);
  });
});
