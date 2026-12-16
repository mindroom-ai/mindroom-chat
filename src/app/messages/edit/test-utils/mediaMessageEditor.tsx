import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import {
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
import { afterEach, beforeEach, vi } from 'vitest';
import { MatrixClientProvider, useMatrixClient } from '../../../matrix/hooks/useMatrixClient';
import { MediaConfigProvider, type MediaConfig } from '../../../matrix/hooks/useMediaConfig';
import { MessageEditor } from '../MessageEditor';
import { uploadReplacementMedia } from '../mediaEdit';
import { MediaEditScope, useMediaEditScope } from '../mediaEditScope';
import { mediaEditStrings as strings } from '../strings';

const mocks = vi.hoisted(() => ({ editor: undefined as Editor | undefined }));

export const makeMockClient = () => ({
  getUserId: () => '@me:example.org',
  getCrypto: vi.fn(),
  makeTxnId: vi.fn().mockReturnValue('txn-edit'),
  sendMessage: vi.fn().mockResolvedValue({ event_id: '$edit' }),
  stopClient: vi.fn(),
});
export const mockClient = makeMockClient();
vi.mock('../../../editor/Editor', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../editor/Editor')>();
  return {
    ...actual,
    useEditor: () => {
      const editor = actual.useEditor();
      mocks.editor = editor;
      return editor;
    },
  };
});
vi.mock('../../../emoji/useImagePackRooms', () => ({ useImagePackRooms: () => [] }));
vi.mock('../../../config/useClientConfig', () => ({ useOptionalClientConfig: () => undefined }));
vi.mock('../../../preferences/useSettingValue', () => ({ useSettingValue: () => false }));
vi.mock('../../../editor/autocomplete/EmoticonAutocomplete', () => ({
  EmoticonAutocomplete: () => null,
}));
vi.mock('../mediaEdit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../mediaEdit')>()),
  uploadReplacementMedia: vi.fn(),
}));

// jsdom does not expose the Editable state Slate reads while handling keys.
Object.defineProperty(HTMLElement.prototype, 'isContentEditable', {
  configurable: true,
  get(this: HTMLElement) {
    return this.closest('[contenteditable]')?.getAttribute('contenteditable') === 'true';
  },
});

export const filename = 'scan\u202E.png';
export const roomId = '!room:example.org';
export const original = {
  msgtype: MsgType.Image,
  filename,
  body: filename,
  url: 'mxc://example.org/original',
  info: { mimetype: 'image/png', size: 1024 },
};
export const replacement = {
  msgtype: MsgType.File,
  filename: 'notes.pdf',
  body: 'notes.pdf',
  url: 'mxc://example.org/notes',
};

beforeEach(() => {
  mockClient.makeTxnId.mockReturnValue('txn-edit');
  mockClient.sendMessage.mockResolvedValue({ event_id: '$edit' });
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

export const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};

type RetainRow = Parameters<typeof useMediaEditScope>[3];

function ViewScope({
  room,
  retainRow,
  children,
}: {
  room: Room;
  retainRow: RetainRow;
  children: ReactNode;
}) {
  const scope = useMediaEditScope(useMatrixClient(), room, '$thread', retainRow);
  return <MediaEditScope value={scope}>{children}</MediaEditScope>;
}

export const makeMessage = (content: IContent, event_id = '$target') =>
  new MatrixEvent({
    type: EventType.RoomMessage,
    event_id,
    room_id: roomId,
    sender: mockClient.getUserId(),
    content: { ...content, 'm.relates_to': { rel_type: RelationType.Thread, event_id: '$thread' } },
  });

export const setup = async ({
  content = original,
  retainRow,
  edit,
  encrypted = false,
  mediaConfig,
  client = mockClient,
}: {
  content?: IContent;
  retainRow?: RetainRow;
  edit?: MatrixEvent;
  encrypted?: boolean;
  mediaConfig?: MediaConfig;
  client?: ReturnType<typeof makeMockClient>;
} = {}) => {
  const matrixClient = client as unknown as MatrixClient;
  const onDone = vi.fn();
  const draft = { document: {}, status: 'editing' as const, setStatus: vi.fn(), onDone };
  const paneKey = vi.fn();
  const event = makeMessage(content);
  if (edit) event.makeReplaced(edit);
  const timelineSet = { relations: { getChildEventsForEvent: () => undefined } };
  const room = {
    roomId,
    hasEncryptionStateEvent: () => encrypted,
    getThread: () => ({ getUnfilteredTimelineSet: () => timelineSet }),
    getEventForTxnId: () => undefined,
  } as unknown as Room;
  const editor = (key?: string, target = event) => {
    const child = key && <MessageEditor key={key} room={room} mEvent={target} draft={draft} />;
    const scopedEditor = (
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
    return (
      <MatrixClientProvider value={matrixClient}>
        {mediaConfig ? (
          <MediaConfigProvider value={mediaConfig}>{scopedEditor}</MediaConfigProvider>
        ) : (
          scopedEditor
        )}
      </MatrixClientProvider>
    );
  };
  // Let the async content load and Slate's initial focus effect settle before typing.
  const view = await act(async () => render(editor('first')));
  const caption = await screen.findByLabelText(strings.caption);
  return {
    ...view,
    matrixClient,
    onDone,
    paneKey,
    caption,
    event,
    stage: (file: File) =>
      fireEvent.change(view.container.querySelector<HTMLInputElement>('input[type=file]')!, {
        target: { files: [file] },
      }),
    showEditor: (key?: string, target?: MatrixEvent) => view.rerender(editor(key, target)),
  };
};

export const currentEditor = () => mocks.editor!;
export const typeCaption = async (text: string) =>
  act(async () => {
    const editor = currentEditor();
    Transforms.select(editor, Editor.range(editor, []));
    if (text) Transforms.insertText(editor, text);
    else Transforms.delete(editor);
  });
export const press = (node: HTMLElement, key: string, keyCode: number, extra?: object) =>
  fireEvent.keyDown(node, { key, code: key, keyCode, ...extra });
export const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save' }));
export const file = (name = replacement.filename, type = 'application/pdf') =>
  new File(['bytes'], name, { type });
export const makeEdit = (content: IContent, event_id = '$otherEdit', transaction_id?: string) =>
  new MatrixEvent({
    type: EventType.RoomMessage,
    event_id,
    room_id: roomId,
    sender: mockClient.getUserId(),
    content: {
      'm.relates_to': { rel_type: RelationType.Replace, event_id: '$target' },
      'm.new_content': content,
    },
    unsigned: { transaction_id },
  });
export const uploadReplacement = vi.mocked(uploadReplacementMedia);
