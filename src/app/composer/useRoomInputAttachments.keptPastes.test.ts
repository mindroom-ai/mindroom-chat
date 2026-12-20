import { claimAttachmentBatch } from './roomInputAttachmentAccess';
import 'fake-indexeddb/auto';
import React, { createRef } from 'react';
import { Provider, createStore } from 'jotai';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { createEditor, type Descendant, type Editor } from 'slate';
import { isEmptyEditor, withInlineElements } from '../editor/utils';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { MatrixError, type MatrixClient, type Room } from 'matrix-js-sdk';
import type { TUploadItem, TUploadMetadata } from '../matrix/state/upload';
import * as uploadPreparation from '../matrix/send/roomInputUploadPreparation';
import { createPasteMarker } from '../matrix/protocol/pasteAttachmentMarker';
import {
  composerUploadItemsAtom,
  getBlockedCaptionDraftKey,
  getHomeAskDraftKey,
  getRoomInputDraftKey,
  parkUploadDraft,
  readStoredMsgDraft,
  roomIdToMsgDraftAtomFamily,
  uploadRecoveryAtomFamily,
} from './roomInputDrafts';
import * as keptPastes from './keptPastes';
import {
  clearKeptPastes,
  forgetPastesOutsideDraft,
  keepPasteText,
  readKeptPasteTexts,
} from './keptPastes';
import {
  createRoomInputPasteMarkerElement,
  getRoomInputPasteMarkerFileNames,
} from './RoomInputExtensions';
import { useRoomInputAttachments } from './useRoomInputAttachments';
import { UploadCardRenderer } from './upload/UploadCardRenderer';
import { useRoomInputDraft } from './useRoomInputDraft';
import {
  ConversationDraftViewContext,
  createComposerWorkSignal,
} from '../navigation/conversationView';
import { claimPendingUpload } from './pendingUploadSend';
import { captureUploadRecovery, settleUploadDraft } from './recoverUploadDraft';
import { withHistory } from 'slate-history';
import { createMentionElement } from '../editor/utils';
import { composeTextMessage } from './composeTextMessage';
import { applyAiText, prepareAiTarget } from './aiEdit/slateAiEdit';

vi.mock('./commands/CommandAutocomplete', () => ({ AgentCommandAutocomplete: () => null }));
vi.mock('../ui/PendingSendIndicator', () => ({ PendingSendIndicator: () => null }));
vi.mock('../messages/ThreadIndicator', () => ({ ThreadIndicator: () => null }));
vi.mock('./voice/VoiceRecorderDialog', () => ({ VoiceRecorderComposer: () => null }));
vi.mock('./upload/UploadCardRenderer', () => ({ UploadCardRenderer: () => null }));
vi.mock('./upload/UploadBoard', () => ({
  UploadBoard: ({ children }: { children: React.ReactNode }) => children,
  UploadBoardContent: ({ children }: { children: React.ReactNode }) => children,
  UploadBoardHeader: () => null,
}));

// A draft with a large paste comes back after a reload with the chip but without its file, which
// lived only in memory. The paste's text was kept, so the composer stages the file again; a chip
// whose text was not kept leaves the draft with a notice instead of being sent without a file.
const USER = '@tester:example.org';
const ROOM_ID = '!pastes:example.org';
const LOG = 'step done\n'.repeat(20_000);
const marker = { id: 'paste-a3f19c', chars: LOG.length, fileName: 'mindroom-paste-a3f19c.txt' };

const prepare = async (
  files: File[],
  getMetadata?: (file: File, index: number) => TUploadMetadata
): Promise<TUploadItem[]> =>
  files.map((file, index) => ({
    file,
    originalFile: file,
    encInfo: undefined,
    metadata: getMetadata ? getMetadata(file, index) : { markedAsSpoiler: false },
  }));

const draftWithPaste = (): Descendant[] => [
  {
    type: 'paragraph',
    children: [
      { text: 'Here is the log: ' },
      createRoomInputPasteMarkerElement({ ...marker, raw: createPasteMarker(marker) }),
      { text: '' },
    ],
  } as unknown as Descendant,
];

const renderers: ReactTestRenderer[] = [];
afterEach(async () => {
  act(() => {
    renderers.splice(0).forEach((renderer) => renderer.unmount());
  });
  await clearKeptPastes(USER);
});

const shareLocalStorage = () => {
  const saved = new Map<string, string>();
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => saved.get(key) ?? null,
      setItem: (key: string, value: string) => saved.set(key, value),
      removeItem: (key: string) => saved.delete(key),
    },
  });
  onTestFinished(() => {
    if (previousStorage) Object.defineProperty(globalThis, 'localStorage', previousStorage);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });
};

/** A composer opened on the draft a reload restores, with nothing staged. */
const openRestoredDraft = async (
  draft: Descendant[] | null = draftWithPaste(),
  store = createStore(),
  threadId?: string
) => {
  const key = getRoomInputDraftKey(USER, ROOM_ID, threadId);
  if (draft) store.set(roomIdToMsgDraftAtomFamily(key), draft);
  // The composer's editor treats a paste chip as an inline void element.
  const editor = withInlineElements(withHistory(createEditor()));
  editor.children = [{ type: 'paragraph', children: [{ text: '' }] }];
  const room = {
    roomId: ROOM_ID,
    name: 'Log review',
    hasEncryptionStateEvent: () => false,
  } as unknown as Room;
  const mx = { cancelUpload: vi.fn() } as unknown as MatrixClient;
  let feature!: ReturnType<typeof useRoomInputAttachments>;
  const Harness = () => {
    useRoomInputDraft(editor, key);
    feature = useRoomInputAttachments({
      mx,
      userId: USER,
      room,
      roomId: ROOM_ID,
      draftKey: threadId ? key : undefined,
      editor,
      isMarkdown: true,
      fileDropContainerRef: createRef<HTMLElement>(),
      createUploadItems: prepare,
    });
    return null;
  };
  const content = React.createElement(Harness);
  const view = threadId
    ? React.createElement(
        ConversationDraftViewContext,
        {
          value: {
            view: threadId,
            getDraftKey: () => key,
            composerWork: createComposerWorkSignal(),
          },
        },
        content
      )
    : content;
  await act(async () => {
    renderers.push(create(React.createElement(Provider, { store }, view)));
  });
  // The kept text is read from IndexedDB.
  await act(async () => {
    await feature.settlePastes();
  });
  return {
    editor,
    mx,
    room,
    get feature() {
      return feature;
    },
  };
};

describe('large pastes in a draft restored after a reload', () => {
  it('stages the paste file again from the text kept with the draft', async () => {
    await keepPasteText(USER, getRoomInputDraftKey(USER, ROOM_ID), marker.fileName, LOG);
    const composer = await openRestoredDraft();
    const { editor, feature } = composer;
    const staged = feature.access.snapshot().staged;
    expect(staged.map((item) => item.metadata.mindroomPasteAttachment)).toEqual([marker]);
    expect(await staged[0]!.file.text()).toBe(LOG);
    expect([...getRoomInputPasteMarkerFileNames(editor.children)]).toEqual([marker.fileName]);
    expect(feature.lostPastes).toBe(false);
    expect(await feature.settlePastes()).toBe(true);
  });

  it('keeps a claimed paste in IndexedDB when the empty composer remounts', async () => {
    const store = createStore();
    const keptDraftKey = getRoomInputDraftKey(USER, ROOM_ID);
    const orphanName = 'mindroom-paste-000001.txt';
    const readPaste = async (fileName: string) =>
      (await readKeptPasteTexts(USER, [fileName], keptDraftKey)).get(fileName);
    await keepPasteText(USER, keptDraftKey, marker.fileName, LOG);
    await keepPasteText(USER, keptDraftKey, orphanName, LOG);
    const { feature, mx, room } = await openRestoredDraft(draftWithPaste(), store);
    await expect.poll(() => readPaste(orphanName)).toBeUndefined();

    const items = feature.access.snapshot().staged;
    expect(items.map((item) => item.metadata.mindroomPasteAttachment)).toEqual([marker]);
    let pending!: ReturnType<typeof claimPendingUpload>;
    act(() => {
      pending = claimPendingUpload(
        store,
        keptDraftKey,
        mx,
        { room, batch: claimAttachmentBatch(store, items) },
        () => undefined
      );
      renderers.pop()!.unmount();
    });
    expect(pending).toBeDefined();

    await keepPasteText(USER, keptDraftKey, orphanName, LOG);
    const { editor } = await openRestoredDraft([], store);
    expect(isEmptyEditor(editor)).toBe(true);
    // Wait for the remount's prune before checking that it spared the claimed paste.
    await expect.poll(() => readPaste(orphanName)).toBeUndefined();
    const kept = await readPaste(marker.fileName);
    act(() => pending?.finish());
    expect(kept).toBeDefined();
    expect(kept).toBe(LOG);
  });

  const pasteRecoveryScenarios = [
    'in memory',
    'before remount',
    'during preparation',
    'consumed during preparation',
    'beside parked files',
  ];

  it.each(pasteRecoveryScenarios)(
    'recovers exact paste bytes without overwriting a newer draft (%s)',
    async (scenario) => {
      shareLocalStorage();
      const store = createStore();
      const originKey = getRoomInputDraftKey(USER, ROOM_ID);
      const threadId = '$file1';
      const threadKey = getRoomInputDraftKey(USER, ROOM_ID, threadId);
      const draft = roomIdToMsgDraftAtomFamily(threadKey);
      await openRestoredDraft([], store, threadId);
      act(() => renderers.pop()!.unmount());
      await keepPasteText(USER, originKey, marker.fileName, LOG);
      const { feature } = await openRestoredDraft();
      const items = feature.access.snapshot().staged;
      await forgetPastesOutsideDraft(USER, originKey, new Set());
      expect((await readKeptPasteTexts(USER, [marker.fileName])).size).toBe(0);

      // The former account's board is gone. The only surviving bytes are in the captured batch.
      const blocked = roomIdToMsgDraftAtomFamily(getBlockedCaptionDraftKey(threadKey));
      const pastesClient = { getUserId: () => USER } as MatrixClient;
      const independentlyParked =
        scenario === 'beside parked files'
          ? claimAttachmentBatch(store, await prepare([new File(['other'], 'other.txt')]))
          : undefined;
      if (independentlyParked) {
        independentlyParked.settle();
        parkUploadDraft(store, { key: threadKey, batch: independentlyParked, fragment: [] });
      }
      settleUploadDraft(
        {
          fragment: draftWithPaste(),
          recovery: captureUploadRecovery(store, pastesClient, originKey, ROOM_ID),
        },
        'dispose',
        feature.access,
        claimAttachmentBatch(store, items),
        { key: threadKey, confirmed: true }
      );
      await vi.waitFor(() => expect(store.get(blocked)).toEqual(draftWithPaste()));
      expect(store.get(uploadRecoveryAtomFamily(threadKey)).parked?.batch).toBe(
        independentlyParked
      );
      const newer: Descendant[] = [{ type: 'paragraph', children: [{ text: 'Newer draft' }] }];
      const other = createStore();
      const inMemory = scenario === 'in memory' || scenario === 'beside parked files';
      if (!inMemory) {
        const consumed = scenario === 'consumed during preparation';
        const readOriginal = keptPastes.readKeptPasteTexts;
        const read = vi.spyOn(keptPastes, 'readKeptPasteTexts');
        onTestFinished(() => read.mockRestore());
        if (scenario === 'before remount') other.set(draft, newer);
        else {
          read.mockImplementationOnce(async (...args) => {
            const kept = await readOriginal(...args);
            if (consumed) other.set(blocked, []);
            else other.set(draft, newer);
            return kept;
          });
        }
        const stale = await openRestoredDraft(null, store, threadId);
        await act(async () => {
          await readOriginal(USER, [marker.fileName], threadKey);
        });
        expect(readStoredMsgDraft(threadKey)).toEqual(consumed ? [] : newer);
        expect(store.get(draft)).toEqual([]);
        expect(stale.feature.access.snapshot().staged).toEqual([]);
        expect(store.get(blocked)).toEqual(consumed ? [] : draftWithPaste());
        expect(read).toHaveBeenCalledTimes(scenario === 'before remount' ? 0 : 1);
        read.mockRestore();
        act(() => renderers.pop()!.unmount());
        if (consumed) return;
      }
      const reloaded = createStore();
      const reopened = await openRestoredDraft(inMemory ? newer : null, reloaded, threadId);
      expect(reloaded.get(draft)).toEqual(newer);
      expect(reopened.feature.access.snapshot().staged).toEqual([]);
      await act(async () => {
        reloaded.set(draft, []);
        await vi.waitFor(() => expect(reopened.feature.access.snapshot().staged).toHaveLength(1));
      });
      expect(await reopened.feature.access.snapshot().staged[0]?.file.text()).toBe(LOG);
      expect(getRoomInputPasteMarkerFileNames(reopened.editor.children)).toEqual(
        new Set([marker.fileName])
      );
      expect(JSON.stringify(reopened.editor.children)).not.toContain(LOG.slice(0, 200));
      expect(createStore().get(blocked)).toEqual([]);
      if (scenario === 'before remount') {
        // The other tab accepted the paste and its caption, then closed the thread.
        await act(async () => {
          reopened.feature.access.release(
            ROOM_ID,
            reopened.feature.access.snapshot().staged.map(({ file }) => file)
          );
          reloaded.set(draft, []);
          renderers.pop()!.unmount();
        });
        const stale = await openRestoredDraft(null, store, threadId);
        expect.soft(readStoredMsgDraft(threadKey)).toEqual([]);
        expect.soft(store.get(blocked)).toEqual([]);
        expect(stale.feature.access.snapshot().staged).toEqual([]);
      }
    }
  );

  it.each(['newer', 'consumed', 'memory only'])(
    'appends to the current blocked offer (%s)',
    (scenario) => {
      shareLocalStorage();
      const store = createStore();
      const other = createStore();
      const originKey = getRoomInputDraftKey(USER, ROOM_ID);
      const key = getRoomInputDraftKey(USER, ROOM_ID, '$thread');
      const blocked = roomIdToMsgDraftAtomFamily(getBlockedCaptionDraftKey(key));
      const recovery = captureUploadRecovery(
        store,
        { getUserId: () => USER } as MatrixClient,
        originKey,
        ROOM_ID
      );
      const doc = (text: string): Descendant[] => [{ type: 'paragraph', children: [{ text }] }];
      const settle = (text: string) =>
        settleUploadDraft(
          { fragment: doc(text), recovery },
          'dispose',
          {
            release: () => undefined,
          },
          undefined,
          { key, confirmed: true }
        );
      const write = vi.spyOn(localStorage, 'setItem');
      onTestFinished(() => write.mockRestore());
      if (scenario === 'memory only')
        write.mockImplementationOnce(() => {
          throw new Error('Storage full');
        });
      settle('Old offer');
      expect(store.get(blocked)).toEqual(doc('Old offer'));
      other.set(blocked, scenario === 'newer' ? doc('Newer offer') : []);
      settle('Late offer');
      const previous =
        scenario === 'newer'
          ? doc('Newer offer')
          : scenario === 'memory only'
            ? doc('Old offer')
            : [];
      expect(createStore().get(blocked)).toEqual([...previous, ...doc('Late offer')]);
    }
  );

  it.each(['normal', 'blocked'])(
    'keeps another tab’s recovered thread paste (%s)',
    async (location) => {
      shareLocalStorage();
      const threadId = '$cross-tab';
      const key = getRoomInputDraftKey(USER, ROOM_ID, threadId);
      const blocked = getBlockedCaptionDraftKey(key);
      const destination = location === 'blocked' ? blocked : key;
      const orphan = 'mindroom-paste-000001.txt';
      const text = `\uFEFF${LOG}\r\nlast line`;
      const readPaste = async (name: string) =>
        (await readKeptPasteTexts(USER, [name], key)).get(name);
      const staleTab = createStore();
      staleTab.set(roomIdToMsgDraftAtomFamily(blocked), []);
      await keepPasteText(USER, key, orphan, LOG);
      await openRestoredDraft([], staleTab, threadId);
      await expect.poll(() => readPaste(orphan)).toBeUndefined();
      act(() => renderers.pop()!.unmount());

      const recoveredTab = createStore();
      await keepPasteText(USER, key, marker.fileName, text);
      recoveredTab.set(roomIdToMsgDraftAtomFamily(destination), draftWithPaste());
      await keepPasteText(USER, key, orphan, LOG);
      const { editor, feature } = await openRestoredDraft(null, staleTab, threadId);
      if (location === 'blocked') {
        // Opening an eligible view refreshes and takes the blocked offer.
        await act(async () => {
          await vi.waitFor(() => expect(readStoredMsgDraft(key)).toEqual(draftWithPaste()));
        });
        expect(getRoomInputPasteMarkerFileNames(editor.children)).toEqual(
          new Set([marker.fileName])
        );
        expect(staleTab.get(roomIdToMsgDraftAtomFamily(blocked))).toEqual([]);
        expect(readStoredMsgDraft(blocked)).toEqual([]);
        const staged = feature.access.snapshot().staged;
        expect(staged.map(({ file }) => file.name)).toEqual([marker.fileName]);
        const bytes = Buffer.from(await staged[0]!.file.arrayBuffer());
        expect(bytes.equals(Buffer.from(text, 'utf8'))).toBe(true);
      } else {
        expect(isEmptyEditor(editor)).toBe(true);
        expect(staleTab.get(roomIdToMsgDraftAtomFamily(key))).toEqual([]);
        expect(readStoredMsgDraft(key)).toEqual(draftWithPaste());
      }
      await expect.poll(() => readPaste(orphan)).toBeUndefined();
      expect(await readPaste(marker.fileName)).toBe(text);
    }
  );

  it('does not prune the paste in a blocked caption while the newer thread draft is open', async () => {
    const threadId = '$file1';
    const key = getRoomInputDraftKey(USER, ROOM_ID, threadId);
    const draft = roomIdToMsgDraftAtomFamily(key);
    const store = createStore();
    const orphan = 'mindroom-paste-000001.txt';
    store.set(roomIdToMsgDraftAtomFamily(getBlockedCaptionDraftKey(key)), draftWithPaste());
    await keepPasteText(USER, key, marker.fileName, LOG);
    await keepPasteText(USER, key, orphan, LOG);
    const newer: Descendant[] = [{ type: 'paragraph', children: [{ text: 'Newer draft' }] }];
    const { editor, feature } = await openRestoredDraft(newer, store, threadId);
    await expect.poll(async () => (await readKeptPasteTexts(USER, [orphan], key)).size).toBe(0);
    expect(store.get(draft)).toEqual(newer);
    expect(
      (await readKeptPasteTexts(USER, [marker.fileName], key)).get(marker.fileName)?.length
    ).toBe(LOG.length);

    await act(async () => {
      store.set(draft, []);
      await vi.waitFor(() => expect(feature.access.snapshot().staged).toHaveLength(1));
    });
    expect([...getRoomInputPasteMarkerFileNames(editor.children)]).toEqual([marker.fileName]);
    await act(async () => expect(await feature.settlePastes()).toBe(true));
    expect(await feature.access.snapshot().staged[0]?.file.text()).toBe(LOG);
  });

  it('keeps a leading mention and trailing paste staged and serialized after a whole-draft AI edit', async () => {
    const mention = createMentionElement('@dev:example.org', 'DevAgent', true);
    const paste = createRoomInputPasteMarkerElement({ ...marker, raw: createPasteMarker(marker) });
    await keepPasteText(USER, getRoomInputDraftKey(USER, ROOM_ID), marker.fileName, LOG);
    const composer = await openRestoredDraft([
      {
        type: 'paragraph',
        children: [{ text: '' }, mention, { text: '  hey um fix this  ' }, paste, { text: '' }],
      },
    ]);
    const { editor, feature } = composer;
    const before = feature.access.snapshot().staged[0]!.file;
    const target = prepareAiTarget(editor, null);
    if (target.problem) throw Error(target.problem);
    expect(target.text.target_text).toBe('hey um fix this');
    expect(target.text.context_before).toBe('DevAgent  ');
    expect(target.text.context_after).toContain('  ');
    act(() => {
      applyAiText(editor, target.range, 'Please review this');
      feature.onEditorChange(); // The real composer removes any paste upload whose chip is gone.
    });
    expect(editor.children[0]).toMatchObject({
      children: [{ text: '' }, mention, { text: '  Please review this  ' }, paste, { text: '' }],
    });
    expect(feature.access.snapshot().staged[0]!.file).toBe(before);
    expect(await feature.settlePastes()).toBe(true);
    const sent = composeTextMessage(editor, false, USER);
    expect(sent?.body).toContain('DevAgent  Please review this');
    expect(sent?.body).toContain(paste.marker);
    expect(sent?.formatted_body).toContain('https://matrix.to/#/@dev:example.org');
    expect(sent?.['m.mentions']).toEqual({ user_ids: [mention.id] });
  });

  it('takes a chip whose text was not kept out of the draft, with a notice', async () => {
    const composer = await openRestoredDraft();
    expect(composer.feature.access.snapshot().staged).toEqual([]);
    expect(getRoomInputPasteMarkerFileNames(composer.editor.children).size).toBe(0);
    expect(JSON.stringify(composer.editor.children)).toContain('Here is the log: ');
    expect(composer.feature.lostPastes).toBe(true);
    act(() => composer.feature.dismissLostPastes());
    expect(composer.feature.lostPastes).toBe(false);
  });

  it('keeps the text of a new paste with its draft', async () => {
    const composer = await openRestoredDraft();
    const text = 'x'.repeat(80_000);
    const clipboardData = {
      files: [],
      getData: (type: string) => (type === 'text/plain' ? text : ''),
    };
    await act(async () => {
      composer.feature.onPaste({
        clipboardData,
        preventDefault: vi.fn(),
      } as unknown as React.ClipboardEvent<HTMLElement>);
    });
    const name = composer.feature.access
      .snapshot()
      .staged.map((item) => item.metadata.mindroomPasteAttachment?.fileName)
      .find(Boolean)!;
    await expect.poll(async () => (await readKeptPasteTexts(USER, [name])).get(name)).toBe(text);
  });

  it.each(['retry', 'delete'] as const)('failed offscreen paste (%s)', async (action) => {
    const store = createStore();
    const view = 'app-thread';
    const draftKey = getRoomInputDraftKey(USER, ROOM_ID, '$root');
    const room = { roomId: ROOM_ID, hasEncryptionStateEvent: () => true } as unknown as Room;
    const mx = { cancelUpload: vi.fn() } as unknown as MatrixClient;
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let feature!: ReturnType<typeof useRoomInputAttachments>;
    let activeEditor!: Editor;
    const Harness = () => {
      const [editor] = React.useState(() => withInlineElements(withHistory(createEditor())));
      activeEditor = editor;
      useRoomInputDraft(editor, draftKey);
      feature = useRoomInputAttachments({
        mx,
        userId: USER,
        room,
        roomId: ROOM_ID,
        draftKey,
        editor,
        isMarkdown: true,
        fileDropContainerRef: createRef<HTMLElement>(),
        createUploadItems: async (files, metadata) => {
          await hold;
          const [item] = await prepare(files, metadata);
          return [{ ...item!, prepError: new MatrixError({ error: 'Encryption failed' }) }];
        },
      });
      return feature.board;
    };
    const tree = React.createElement(
      Provider,
      { store },
      React.createElement(
        ConversationDraftViewContext,
        {
          value: { view, getDraftKey: () => draftKey, composerWork: createComposerWorkSignal() },
        },
        React.createElement(Harness)
      )
    );
    const list = composerUploadItemsAtom(ROOM_ID, view);
    act(() => {
      renderers.push(create(tree));
    });
    act(() =>
      feature.onPaste({
        clipboardData: { files: [], getData: () => LOG },
        preventDefault: vi.fn(),
      } as unknown as React.ClipboardEvent<HTMLElement>)
    );
    expect(store.get(list.pendingStaging)).toBe(1);
    act(() => renderers.pop()!.unmount());
    await act(async () => {
      release();
    });
    expect(store.get(list.pendingStaging)).toBe(0);

    await act(async () => {
      renderers.push(create(tree));
    });
    const [item] = feature.access.snapshot().staged;
    expect(item?.prepError).toBeDefined();
    const name = item?.metadata.mindroomPasteAttachment?.fileName;
    expect(name).toBeDefined();
    expect(await item?.originalFile.text()).toBe(LOG);
    expect(
      getRoomInputPasteMarkerFileNames(store.get(roomIdToMsgDraftAtomFamily(draftKey)))
    ).toEqual(new Set([name]));
    expect((await readKeptPasteTexts(USER, [name!])).size).toBe(0);
    expect(await feature.settlePastes()).toBe(true);
    if (action === 'delete') {
      const draftBefore = activeEditor.children;
      act(() => {
        activeEditor.children = [{ type: 'paragraph', children: [{ text: 'Redacted' }] }];
        feature.onEditorChange(draftBefore);
      });
      expect(feature.access.snapshot().staged).toEqual([]);
      return;
    }
    const recovered = {
      ...item!,
      file: new File(['ciphertext'], 'encrypted'),
      encInfo: {} as NonNullable<TUploadItem['encInfo']>,
      prepError: undefined,
    };
    const retry = vi
      .spyOn(uploadPreparation, 'createRoomUploadItems')
      .mockResolvedValue([recovered]);
    try {
      const card = renderers.at(-1)!.root.findByType(UploadCardRenderer);
      const { onPrepareRetry } = card.props as React.ComponentProps<typeof UploadCardRenderer>;
      const withChip = activeEditor.children;
      retry.mockImplementationOnce(async () => {
        activeEditor.children = [{ type: 'paragraph', children: [{ text: 'Redacted' }] }];
        return [recovered];
      });
      await act(async () => onPrepareRetry!());
      expect(feature.access.snapshot().staged).toEqual([item]);
      // An action rendered before the chip was deleted must not retry it either.
      await act(async () => onPrepareRetry!());
      expect(retry).toHaveBeenCalledTimes(1);

      activeEditor.children = withChip;
      retry.mockClear();
      await act(async () => onPrepareRetry!());
      expect(retry).toHaveBeenCalledExactlyOnceWith(
        [item?.originalFile],
        room,
        expect.any(Function)
      );
      expect(feature.access.snapshot().staged).toEqual([recovered]);
      expect((await readKeptPasteTexts(USER, [name!])).size).toBe(0);
    } finally {
      retry.mockRestore();
    }
  });

  it('leaves a room draft kept paste intact when Home ask opens targeting that room', async () => {
    await keepPasteText(USER, getRoomInputDraftKey(USER, ROOM_ID), marker.fileName, LOG);

    const store = createStore();
    const editor = withInlineElements(createEditor());
    editor.children = [{ type: 'paragraph', children: [{ text: '' }] }];
    const room = { roomId: ROOM_ID, name: 'Log review', hasEncryptionStateEvent: () => false };
    const homeDraftKey = getHomeAskDraftKey(USER);
    const HomeHarness = () => {
      useRoomInputDraft(editor, homeDraftKey);
      useRoomInputAttachments({
        mx: { cancelUpload: vi.fn() } as never,
        userId: USER,
        room: room as unknown as Room,
        roomId: ROOM_ID,
        draftKey: homeDraftKey,
        editor,
        isMarkdown: true,
        fileDropContainerRef: createRef<HTMLElement>(),
        createUploadItems: prepare,
      });
      return null;
    };
    await act(async () => {
      renderers.push(
        create(React.createElement(Provider, { store }, React.createElement(HomeHarness)))
      );
    });
    // Reopening the room after visiting Home still restores the room's kept paste.
    const restored = await openRestoredDraft();
    expect(restored.feature.lostPastes).toBe(false);
    expect(restored.feature.access.snapshot().staged).toHaveLength(1);
    expect(await restored.feature.access.snapshot().staged[0]!.file.text()).toBe(LOG);
  });

  it('does not restore a paste chip copied from a room draft into Home', async () => {
    await keepPasteText(USER, getRoomInputDraftKey(USER, ROOM_ID), marker.fileName, LOG);
    const store = createStore();
    const editor = withInlineElements(createEditor());
    editor.children = [
      {
        type: 'paragraph',
        children: [
          { text: 'Copied: ' },
          createRoomInputPasteMarkerElement({ ...marker, raw: createPasteMarker(marker) }),
          { text: '' },
        ],
      } as unknown as Descendant,
    ];
    const room = { roomId: ROOM_ID, name: 'Log review', hasEncryptionStateEvent: () => false };
    const homeDraftKey = getHomeAskDraftKey(USER);
    const mx = { cancelUpload: vi.fn() } as unknown as MatrixClient;
    let feature!: ReturnType<typeof useRoomInputAttachments>;
    const HomeHarness = () => {
      feature = useRoomInputAttachments({
        mx,
        userId: USER,
        room: room as unknown as Room,
        roomId: ROOM_ID,
        draftKey: homeDraftKey,
        stagedListKey: homeDraftKey,
        editor,
        isMarkdown: true,
        fileDropContainerRef: createRef<HTMLElement>(),
        createUploadItems: prepare,
      });
      return null;
    };
    await act(async () => {
      renderers.push(
        create(React.createElement(Provider, { store }, React.createElement(HomeHarness)))
      );
    });
    await act(async () => {
      await feature.settlePastes();
    });
    expect(feature.access.snapshot().staged).toEqual([]);
    expect(feature.lostPastes).toBe(true);
    expect(getRoomInputPasteMarkerFileNames(editor.children).size).toBe(0);
  });

  it('still restores a room paste kept under another draft key (such as a moved thread draft)', async () => {
    await keepPasteText(
      USER,
      getRoomInputDraftKey(USER, ROOM_ID, '$unsent-root'),
      marker.fileName,
      LOG
    );
    const composer = await openRestoredDraft();
    expect(composer.feature.lostPastes).toBe(false);
    expect(composer.feature.access.snapshot().staged).toHaveLength(1);
    expect(await composer.feature.access.snapshot().staged[0]!.file.text()).toBe(LOG);
  });
});
