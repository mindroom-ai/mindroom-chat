// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  EventStatus,
  EventType,
  MatrixEvent,
  MsgType,
  RelationType,
  type IContent,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import type { ReactNode } from 'react';
import { Editor, Transforms } from 'slate';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createMentionElement } from '../../editor/utils';
import { MEDIA_SPOILER_PROPERTY } from '../../matrix/send/msgContent';
import { MessageEditor } from './MessageEditor';
import { uploadReplacementMedia } from './mediaEdit';
import { MediaEditScope, useMediaEditScope } from './mediaEditScope';
import { mediaEditStrings as strings } from './strings';

const mocks = vi.hoisted(() => ({
  client: { getUserId: () => '@me:example.org', makeTxnId: vi.fn(), sendMessage: vi.fn() },
  editor: undefined as Editor | undefined,
}));
vi.mock('../../editor/Editor', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../editor/Editor')>();
  return {
    ...actual,
    useEditor: () => {
      const editor = actual.useEditor();
      mocks.editor = editor;
      return editor;
    },
  };
});
vi.mock('../../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => mocks.client,
  useOptionalMatrixClient: () => mocks.client,
}));
vi.mock('../../emoji/useImagePackRooms', () => ({ useImagePackRooms: () => [] }));
vi.mock('../../config/useClientConfig', () => ({ useOptionalClientConfig: () => undefined }));
vi.mock('../../preferences/useSettingValue', () => ({ useSettingValue: () => false }));
vi.mock('../../editor/autocomplete/EmoticonAutocomplete', () => ({
  EmoticonAutocomplete: () => null,
}));
vi.mock('./mediaEdit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./mediaEdit')>()),
  uploadReplacementMedia: vi.fn(),
}));

// jsdom does not expose the Editable state Slate reads while handling keys.
Object.defineProperty(HTMLElement.prototype, 'isContentEditable', {
  configurable: true,
  get(this: HTMLElement) {
    return this.closest('[contenteditable]')?.getAttribute('contenteditable') === 'true';
  },
});

const filename = 'scan\u202E.png';
const roomId = '!room:example.org';
const original = {
  msgtype: MsgType.Image,
  filename,
  body: filename,
  url: 'mxc://example.org/original',
  info: { mimetype: 'image/png', size: 1024 },
};
const replacement = {
  msgtype: MsgType.File,
  filename: 'notes.pdf',
  body: 'notes.pdf',
  url: 'mxc://example.org/notes',
};

beforeEach(() => {
  mocks.client.makeTxnId.mockReturnValue('txn-edit');
  mocks.client.sendMessage.mockResolvedValue({ event_id: '$edit' });
  vi.mocked(uploadReplacementMedia).mockResolvedValue(replacement);
  vi.stubGlobal(
    'URL',
    class extends URL {
      static override createObjectURL = vi.fn().mockReturnValue('blob:staged');
      static override revokeObjectURL = vi.fn();
    }
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  mocks.editor = undefined;
});

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};

type RetainRow = Parameters<typeof useMediaEditScope>[3];
const retainNoop = () => () => undefined;

function ViewScope({
  room,
  retainRow,
  children,
}: {
  room: Room;
  retainRow: RetainRow;
  children: ReactNode;
}) {
  const scope = useMediaEditScope(
    mocks.client as unknown as MatrixClient,
    room,
    '$thread',
    retainRow
  );
  return <MediaEditScope value={scope}>{children}</MediaEditScope>;
}

const setup = async (content: IContent = original, retainRow?: RetainRow, edit?: MatrixEvent) => {
  const onDone = vi.fn();
  const paneKey = vi.fn();
  const event = new MatrixEvent({
    type: EventType.RoomMessage,
    event_id: '$target',
    room_id: roomId,
    sender: mocks.client.getUserId(),
    content: { ...content, 'm.relates_to': { rel_type: RelationType.Thread, event_id: '$thread' } },
  });
  if (edit) event.makeReplaced(edit);
  const timelineSet = { relations: { getChildEventsForEvent: () => undefined } };
  const room = {
    roomId,
    hasEncryptionStateEvent: () => false,
    getThread: () => ({ getUnfilteredTimelineSet: () => timelineSet }),
    getEventForTxnId: () => undefined,
  } as unknown as Room;
  const editor = (key?: string) => {
    const child = key && <MessageEditor key={key} room={room} mEvent={event} onDone={onDone} />;
    return (
      <div onKeyDown={paneKey}>
        {retainRow ? (
          <ViewScope room={room} retainRow={retainRow}>
            {child}
          </ViewScope>
        ) : (
          child
        )}
      </div>
    );
  };
  const view = render(editor('first'));
  const caption = await screen.findByLabelText(strings.caption);
  const choose = view.container.querySelector<HTMLInputElement>('input[type=file]')!;
  return {
    ...view,
    onDone,
    paneKey,
    caption,
    event,
    stage: (file: File) => fireEvent.change(choose, { target: { files: [file] } }),
    showEditor: (key?: string) => view.rerender(editor(key)),
  };
};

const typeCaption = async (text: string) =>
  act(async () => {
    const editor = mocks.editor!;
    Transforms.select(editor, Editor.range(editor, []));
    if (text) Transforms.insertText(editor, text);
    else Transforms.delete(editor);
  });
const press = (node: HTMLElement, key: string, keyCode: number, extra?: object) =>
  fireEvent.keyDown(node, { key, code: key, keyCode, ...extra });
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save' }));
const file = (name = replacement.filename, type = 'application/pdf') =>
  new File(['bytes'], name, { type });
const makeEdit = (content: IContent, event_id = '$otherEdit', transaction_id?: string) =>
  new MatrixEvent({
    type: EventType.RoomMessage,
    event_id,
    room_id: roomId,
    sender: mocks.client.getUserId(),
    content: {
      'm.relates_to': { rel_type: RelationType.Replace, event_id: '$target' },
      'm.new_content': content,
    },
    unsigned: { transaction_id },
  });
const replaceExternally = (event: MatrixEvent, content: IContent) =>
  event.makeReplaced(makeEdit(content));
const pendingEdit = () => {
  const edit = makeEdit(replacement, '~room:m1');
  edit.setTxnId('m1');
  edit.setStatus(EventStatus.SENDING);
  return edit;
};

it('shows sanitized metadata and reverts the staged picture, revoking previews on change and unmount', async () => {
  const { container, stage, onDone, unmount } = await setup({
    ...original,
    [MEDIA_SPOILER_PROPERTY]: true,
  });
  expect(screen.getByText('scan<U+202E>.png')).toBeDefined();
  expect(screen.getByText(/image\/png.*1.0 KB.*Spoiler/)).toBeDefined();
  expect(screen.getByRole('button', { name: strings.replaceImage })).toBeDefined();
  stage(file('stage.png', 'image/png'));
  expect(screen.getByText(strings.replacement)).toBeDefined();
  expect(screen.getByText('stage.png')).toBeDefined();
  expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:staged');
  stage(file('other.png', 'image/png'));
  expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: strings.revert }));
  expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2);
  expect(screen.getByText('scan<U+202E>.png')).toBeDefined();
  save();
  expect(onDone).toHaveBeenCalledOnce();
  expect(mocks.client.sendMessage).not.toHaveBeenCalled();
  stage(file('stage.png', 'image/png'));
  unmount();
  expect(URL.revokeObjectURL).toHaveBeenCalledTimes(3);
});

it.each([
  ['', 'A caption'],
  ['Before', ''],
  ['Before', 'Edited'],
])('saves caption %j -> %j to the original event in the thread', async (initial, text) => {
  const { caption, onDone } = await setup({ ...original, body: initial || filename });
  expect(caption.textContent?.trim()).toBe(initial);
  await typeCaption(text);
  press(caption, 'Enter', 13, { shiftKey: true });
  expect(mocks.client.sendMessage).not.toHaveBeenCalled();
  press(caption, 'Enter', 13);
  await waitFor(() => expect(onDone).toHaveBeenCalledOnce());
  expect(mocks.client.sendMessage).toHaveBeenCalledExactlyOnceWith(
    roomId,
    '$thread',
    expect.objectContaining({
      'm.relates_to': { rel_type: RelationType.Replace, event_id: '$target' },
      'm.new_content': expect.objectContaining({
        body: text || filename,
        filename,
        url: original.url,
      }),
    }),
    'txn-edit'
  );
});

it('stops idle Escape before the pane and treats edits to an empty caption as a no-op', async () => {
  const { caption, onDone, paneKey } = await setup();
  await typeCaption(filename);
  save();
  expect(onDone).toHaveBeenCalledOnce();
  expect(mocks.client.sendMessage).not.toHaveBeenCalled();
  onDone.mockClear();
  press(caption, 'Escape', 27);
  expect(onDone).toHaveBeenCalledOnce();
  expect(paneKey).not.toHaveBeenCalled();
});

it('keeps the old filename when it is typed as a caption for a new attachment', async () => {
  const { stage, onDone } = await setup({ ...original, filename: 'old.png', body: 'old.png' });
  vi.mocked(uploadReplacementMedia).mockResolvedValueOnce({
    ...original,
    url: 'mxc://example.org/replacement',
  });
  stage(file('new.png', 'image/png'));
  await typeCaption('old.png');
  save();
  await waitFor(() => expect(onDone).toHaveBeenCalledOnce());
  expect(mocks.client.sendMessage).toHaveBeenCalledWith(
    roomId,
    '$thread',
    expect.objectContaining({
      'm.new_content': expect.objectContaining({ filename: 'new.png', body: 'old.png' }),
    }),
    'txn-edit'
  );
});

it('replaces the attachment without renotifying mentions from the latest caption', async () => {
  const mentions = { user_ids: ['@ada:example.org'], room: true };
  const previous = { ...original, body: 'For Ada and @room', 'm.mentions': mentions };
  const { stage, onDone } = await setup(original, undefined, makeEdit(previous));
  stage(file());
  save();

  await waitFor(() => expect(onDone).toHaveBeenCalledOnce());
  expect(mocks.client.sendMessage).toHaveBeenCalledExactlyOnceWith(
    roomId,
    '$thread',
    expect.objectContaining({
      'm.mentions': {},
      'm.new_content': expect.objectContaining({
        ...replacement,
        body: previous.body,
        'm.mentions': mentions,
      }),
    }),
    'txn-edit'
  );
});

it('only notifies new mentions when editing the latest caption', async () => {
  const ada = '@ada:example.org';
  const ben = '@ben:example.org';
  const previous = { ...original, body: 'For Ada', 'm.mentions': { user_ids: [ada] } };
  const { onDone } = await setup(original, undefined, makeEdit(previous));
  await typeCaption('For ');
  await act(async () => {
    const editor = mocks.editor!;
    Transforms.insertNodes(editor, [
      createMentionElement(ada, 'Ada', false),
      { text: ', ' },
      createMentionElement(ben, 'Ben', false),
      { text: ' and ' },
      createMentionElement('@room', '@room', true),
    ]);
  });
  save();

  await waitFor(() => expect(onDone).toHaveBeenCalledOnce());
  expect(mocks.client.sendMessage).toHaveBeenCalledExactlyOnceWith(
    roomId,
    '$thread',
    expect.objectContaining({
      'm.mentions': { user_ids: [ben], room: true },
      'm.new_content': expect.objectContaining({
        'm.mentions': { user_ids: [ada, ben], room: true },
      }),
    }),
    'txn-edit'
  );
});

it('disables all actions during upload and send, then keeps the staging and caption for retry', async () => {
  const { caption, stage, onDone, paneKey } = await setup({
    ...original,
    body: 'Before',
    format: 'org.matrix.custom.html',
    formatted_body: '<p>Before</p>',
  });
  const { promise: uploading, resolve } = deferred<IContent>();
  const { promise: saving, reject } = deferred<unknown>();
  mocks.client.makeTxnId.mockReturnValueOnce('txn-failed-edit').mockReturnValueOnce('txn-retry');
  vi.mocked(uploadReplacementMedia).mockReturnValueOnce(uploading);
  mocks.client.sendMessage.mockReturnValueOnce(saving);
  stage(file());
  save();
  const assertBusy = () => {
    for (const name of ['Save', 'Cancel', strings.replaceImage, strings.revert]) {
      expect(screen.getByRole<HTMLButtonElement>('button', { name }).disabled).toBe(true);
    }
    expect(caption.getAttribute('contenteditable')).toBe('false');
    press(caption, 'Escape', 27);
    expect(onDone).not.toHaveBeenCalled();
    expect(paneKey).not.toHaveBeenCalled();
  };
  assertBusy();
  save();
  expect(uploadReplacementMedia).toHaveBeenCalledOnce();
  expect(mocks.client.sendMessage).not.toHaveBeenCalled();
  await act(async () => resolve(replacement));
  assertBusy();
  expect(mocks.client.sendMessage).toHaveBeenCalledExactlyOnceWith(
    roomId,
    '$thread',
    expect.anything(),
    'txn-failed-edit'
  );
  await act(async () => reject(new Error('Unexpected server details')));
  expect(screen.getByRole('alert').textContent).toBe(strings.failed);
  expect(screen.getByText(replacement.filename)).toBeDefined();
  expect(caption.textContent).toBe('Before');
  expect(onDone).not.toHaveBeenCalled();
  save();
  await waitFor(() => expect(onDone).toHaveBeenCalledOnce());
  expect(mocks.client.sendMessage).toHaveBeenLastCalledWith(
    roomId,
    '$thread',
    expect.objectContaining({
      'm.new_content': expect.objectContaining({
        ...replacement,
        body: 'Before',
        formatted_body: '<p>Before</p>',
      }),
    }),
    'txn-retry'
  );
});

it.each([false, true])(
  'dispatch after the editor unmounts depends on whether its view closed (%s)',
  async (closed) => {
    const release = vi.fn();
    const retainRow = vi.fn(() => release);
    const { stage, showEditor, unmount, onDone } = await setup(original, retainRow);
    const { promise, resolve } = deferred<IContent>();
    vi.mocked(uploadReplacementMedia).mockReturnValueOnce(promise);
    stage(file());
    save();
    const signal = vi.mocked(uploadReplacementMedia).mock.calls[0]?.[3].signal;
    expect(signal?.aborted).toBe(false);
    expect(retainRow).toHaveBeenCalledExactlyOnceWith('$target');
    showEditor();
    expect(release).toHaveBeenCalledOnce();
    if (closed) unmount();
    expect(signal?.aborted).toBe(closed);
    await act(async () => resolve(replacement));
    expect(mocks.client.sendMessage).toHaveBeenCalledTimes(closed ? 0 : 1);
    expect(onDone).not.toHaveBeenCalled();
  }
);

it('does not dispatch a detached replacement after a newer caption saves on the same event', async () => {
  const { stage, showEditor, onDone } = await setup(original, retainNoop);
  const { promise, resolve } = deferred<IContent>();
  vi.mocked(uploadReplacementMedia).mockReturnValueOnce(promise);
  stage(file());
  save();
  expect(uploadReplacementMedia).toHaveBeenCalledOnce();

  showEditor();
  expect(screen.queryByLabelText(strings.caption)).toBeNull();
  showEditor('second');
  await screen.findByLabelText(strings.caption);
  await typeCaption('Newer caption');
  save();
  await waitFor(() => expect(onDone).toHaveBeenCalledOnce());

  // The server accepted the caption, but this event has not received the new revision yet.
  await act(async () => resolve(replacement));
  expect(mocks.client.sendMessage).toHaveBeenCalledExactlyOnceWith(
    roomId,
    '$thread',
    expect.objectContaining({
      'm.relates_to': { rel_type: RelationType.Replace, event_id: '$target' },
      'm.new_content': expect.objectContaining({ body: 'Newer caption', url: original.url }),
    }),
    'txn-edit'
  );
});

it.each([
  ['untouched caption', ''],
  ['filename as caption', filename],
])(
  'does not supersede a detached replacement when a reopened editor saves with %s',
  async (_, text) => {
    const { stage, showEditor, onDone } = await setup(original, retainNoop);
    const { promise, resolve } = deferred<IContent>();
    vi.mocked(uploadReplacementMedia).mockReturnValueOnce(promise);
    stage(file());
    save();
    expect(uploadReplacementMedia).toHaveBeenCalledOnce();
    showEditor();
    await act(async () => showEditor('second'));
    if (text) await typeCaption(text);
    save();
    expect(onDone).toHaveBeenCalledOnce();
    expect(mocks.client.sendMessage).not.toHaveBeenCalled();
    showEditor();

    await act(async () => resolve(replacement));
    expect(mocks.client.sendMessage).toHaveBeenCalledExactlyOnceWith(
      roomId,
      '$thread',
      expect.objectContaining({
        'm.relates_to': { rel_type: RelationType.Replace, event_id: '$target' },
        'm.new_content': expect.objectContaining(replacement),
      }),
      'txn-edit'
    );
  }
);

it('does not upload a staged attachment if the caption changed after opening the editor', async () => {
  const { stage, event, onDone } = await setup();
  stage(file());
  replaceExternally(event, { ...original, body: 'Edited from another device' });

  await act(async () => save());
  expect(screen.getByRole('alert').textContent).toBe(strings.targetUnavailable);
  expect(uploadReplacementMedia).not.toHaveBeenCalled();
  expect(mocks.client.sendMessage).not.toHaveBeenCalled();
  expect(onDone).not.toHaveBeenCalled();
});

it.each(['in place', 'send then sync', 'sync first'] as const)(
  'saves a caption after the pending edit is acknowledged before Save (%s)',
  async (acknowledgment) => {
    const pending = pendingEdit();
    const { event, onDone } = await setup(original, undefined, pending);
    await typeCaption('Caption for the replacement');
    if (acknowledgment !== 'sync first') {
      pending.setStatus(EventStatus.SENT);
      pending.replaceLocalEventId('$serverId');
    }
    if (acknowledgment !== 'in place') {
      event.makeReplaced(
        makeEdit(replacement, '$serverId', acknowledgment === 'sync first' ? 'm1' : undefined)
      );
    }

    await act(async () => save());
    expect(screen.queryByRole('alert')).toBeNull();
    expect(onDone).toHaveBeenCalledOnce();
    expect(mocks.client.sendMessage).toHaveBeenCalledExactlyOnceWith(
      roomId,
      '$thread',
      expect.objectContaining({
        'm.new_content': expect.objectContaining({
          ...replacement,
          body: 'Caption for the replacement',
        }),
      }),
      'txn-edit'
    );
  }
);

it('saves a replacement when the pending edit is acknowledged during upload', async () => {
  const { event, stage, onDone } = await setup(original, undefined, pendingEdit());
  const { promise, resolve } = deferred<IContent>();
  vi.mocked(uploadReplacementMedia).mockReturnValueOnce(promise);
  stage(file('next.pdf'));
  save();
  expect(uploadReplacementMedia).toHaveBeenCalledOnce();
  expect(mocks.client.sendMessage).not.toHaveBeenCalled();

  event.makeReplaced(makeEdit(replacement, '$serverId', 'm1'));
  await act(async () => resolve({ ...replacement, url: 'mxc://example.org/next' }));
  expect(screen.queryByRole('alert')).toBeNull();
  expect(mocks.client.sendMessage).toHaveBeenCalledOnce();
  expect(onDone).toHaveBeenCalledOnce();
});

it('does not apply a caption if a different attachment replaces the pending edit', async () => {
  const { event, onDone } = await setup(original, undefined, pendingEdit());
  await typeCaption('Caption for the replacement');
  replaceExternally(event, original);

  await act(async () => save());
  expect(mocks.client.sendMessage).not.toHaveBeenCalled();
  expect(screen.getByRole('alert').textContent).toBe(strings.targetUnavailable);
  expect(onDone).not.toHaveBeenCalled();
});

it('closes on an untouched Save even if the revision changed after opening the editor', async () => {
  const { event, onDone } = await setup();
  replaceExternally(event, replacement);

  save();
  expect(onDone).toHaveBeenCalledOnce();
  expect(mocks.client.sendMessage).not.toHaveBeenCalled();
  expect(screen.queryByRole('alert')).toBeNull();
});

it.each([false, true])(
  'does not clobber a newer external revision that arrives mid-upload (detached: %s)',
  async (detached) => {
    const { stage, event, showEditor, onDone } = await setup(original, retainNoop);
    const { promise, resolve } = deferred<IContent>();
    vi.mocked(uploadReplacementMedia).mockReturnValueOnce(promise);
    stage(file());
    save();
    if (detached) showEditor();
    replaceExternally(event, { ...original, body: 'Edited from another device' });
    await act(async () => resolve(replacement));
    expect(mocks.client.sendMessage).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
    if (!detached) expect(screen.getByRole('alert').textContent).toBe(strings.targetUnavailable);
  }
);

it.each(['unmounted', 'redacted', 'undecrypted'])(
  'does not dispatch after a target becomes %s during upload',
  async (state) => {
    const { stage, event, unmount, onDone } = await setup();
    const { promise, resolve } = deferred<IContent>();
    vi.mocked(uploadReplacementMedia).mockReturnValueOnce(promise);
    stage(file());
    save();
    if (state === 'unmounted') unmount();
    else if (state === 'redacted') {
      event.makeRedacted(
        new MatrixEvent({ type: EventType.RoomRedaction, event_id: '$redaction' }),
        {
          getUnfilteredTimelineSet: () => undefined,
        } as unknown as Room
      );
    } else {
      const pending = new MatrixEvent({
        event_id: '$pending',
        type: EventType.RoomMessageEncrypted,
        sender: mocks.client.getUserId(),
        room_id: roomId,
      });
      vi.spyOn(pending, 'isDecryptionFailure').mockReturnValue(true);
      event.makeReplaced(pending);
    }
    await act(async () => resolve(replacement));
    expect(mocks.client.sendMessage).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
    if (state !== 'unmounted')
      expect(screen.getByRole('alert').textContent).toBe(strings.targetUnavailable);
  }
);
