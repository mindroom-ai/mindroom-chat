// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  createClient,
  EventStatus,
  EventType,
  MatrixEvent,
  PendingEventOrdering,
  Room,
  type MatrixClient,
} from 'matrix-js-sdk';
import { useRef } from 'react';
import { Transforms, type Editor } from 'slate';
import { afterEach, expect, it, vi } from 'vitest';
import { runFindTarget } from '../../shortcuts/findTarget';
import { useTimelineFind } from '../../timeline/find/useTimelineFind';
import { MessageEditor } from './MessageEditor';
import { useMessageEditDraft } from './useMessageEditDraft';

const state = vi.hoisted(() => ({
  markdown: false,
  editor: undefined as Editor | undefined,
  sendMessage:
    vi.fn<
      (room: string, thread: string | null, content: unknown) => Promise<{ event_id: string }>
    >(),
}));

vi.mock('../../editor/Editor', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../editor/Editor')>();
  return {
    ...actual,
    useEditor: () => {
      const editor = actual.useEditor();
      state.editor = editor;
      return editor;
    },
  };
});
vi.mock('./useEditableContent', () => ({
  useEditableContent: (_room: Room, event: MatrixEvent) => ({
    content: event.getOriginalContent(),
    failed: false,
  }),
}));
vi.mock('../../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => ({ getUserId: () => '@me:example.org', sendMessage: state.sendMessage }),
  useOptionalMatrixClient: () => undefined,
}));
vi.mock('../../emoji/useImagePackRooms', () => ({ useImagePackRooms: () => [] }));
vi.mock('../../config/useClientConfig', () => ({ useOptionalClientConfig: () => undefined }));
vi.mock('../../preferences/useSettingValue', () => ({
  useSettingValue: (_atom: unknown, key: string) => key === 'isMarkdown' && state.markdown,
}));
vi.mock('../../editor/autocomplete/EmoticonAutocomplete', () => ({
  EmoticonAutocomplete: () => null,
}));

// jsdom does not implement isContentEditable, which slate-react checks in non-readOnly key handlers.
Object.defineProperty(HTMLElement.prototype, 'isContentEditable', {
  configurable: true,
  get(this: HTMLElement) {
    return this.closest('[contenteditable]')?.getAttribute('contenteditable') === 'true';
  },
});

afterEach(() => {
  cleanup();
  state.editor = undefined;
  state.markdown = false;
  state.sendMessage.mockReset();
});

const makeEvent = (body: string, formatted_body?: string, eventId = '$msg') => {
  const original = {
    msgtype: 'm.text',
    body,
    ...(formatted_body ? { format: 'org.matrix.custom.html', formatted_body } : {}),
  };
  return new MatrixEvent({
    event_id: eventId,
    room_id: '!room:example.org',
    type: 'm.room.message',
    sender: '@me:example.org',
    content: original,
  });
};

const userId = '@me:example.org';
const room = new Room(
  '!room:example.org',
  createClient({ baseUrl: 'https://example.org', userId }),
  userId,
  {
    pendingEventOrdering: PendingEventOrdering.Detached,
  }
);

function EditRows({ events, hidden }: { events: MatrixEvent[]; hidden?: boolean }) {
  const { editingEventId, setEditingEventId, editDraft } = useMessageEditDraft(room, events);
  const active = events.find((event) => event.getId() === editingEventId);
  return (
    <>
      {editingEventId && <output>{editingEventId}</output>}
      {events.map((event) => {
        const eventId = event.getId()!;
        return (
          <button type="button" key={eventId} onClick={() => setEditingEventId(eventId)}>
            Edit {eventId}
          </button>
        );
      })}
      {!hidden && active && !active.isRedacted() && editDraft && (
        <MessageEditor key={editingEventId} room={room} mEvent={active} draft={editDraft} />
      )}
    </>
  );
}

const openEdit = (event: MatrixEvent) =>
  fireEvent.click(screen.getByRole('button', { name: `Edit ${event.getId()!}` }));
// The Slate element retains its label but has no textbox role while read-only.
const editable = () => screen.getByLabelText('Edit Message');
const queryEditable = () => screen.queryByLabelText('Edit Message');
const escape = () => fireEvent.keyDown(editable(), { key: 'Escape', code: 'Escape', keyCode: 27 });
const typeEdit = (text: string) => act(async () => Transforms.insertText(state.editor!, text));
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save' }));

const holdSend = () => {
  let resolve!: (value: { event_id: string }) => void;
  let reject!: (error: Error) => void;
  state.sendMessage.mockReturnValueOnce(
    new Promise((success, failure) => {
      resolve = success;
      reject = failure;
    })
  );
  return {
    succeed: () => resolve({ event_id: '$edit' }),
    fail: () => reject(new Error('Edit refused')),
  };
};

it('cancels the inline edit before pane-level Escape can close Find', async () => {
  const mEvent = makeEvent('Before edit');
  const mx = {} as MatrixClient;
  function Pane() {
    const scrollRef = useRef<HTMLDivElement>(null);
    const find = useTimelineFind({
      mx,
      scopeKey: 'thread',
      scrollRef,
      makeEntries: () => [],
      events: [mEvent],
      timelineSetFor: () => undefined,
      encrypted: false,
      scrollToEvent: () => false,
    });
    return (
      <div ref={find.containerRef}>
        <div ref={scrollRef}>
          <EditRows events={[mEvent]} />
        </div>
        {find.open && <input aria-label="Find" ref={find.bar.inputRef} />}
      </div>
    );
  }
  render(<Pane />);
  openEdit(mEvent);
  act(() => {
    expect(runFindTarget('open')).toBe(true);
  });
  await act(async () => {
    editable().focus();
    expect(escape()).toBe(false);
  });
  expect(queryEditable()).toBeNull();
  expect(screen.getByRole('textbox', { name: 'Find' })).toBeDefined();
});

it('closes on Escape while editing, but ignores Escape while saving in readOnly mode', async () => {
  const mEvent = makeEvent('Before edit');
  render(<EditRows events={[mEvent]} />);
  openEdit(mEvent);
  await waitFor(() => expect(document.activeElement).toBe(editable()));
  escape();
  expect(queryEditable()).toBeNull();

  const pending = holdSend();
  openEdit(mEvent);
  await typeEdit(' updated');
  save();
  expect(editable().getAttribute('contenteditable')).toBe('false');
  escape();
  expect(queryEditable()).not.toBeNull();

  await waitFor(() => expect(state.sendMessage).toHaveBeenCalledOnce());
  await act(async () => pending.succeed());
  expect(queryEditable()).toBeNull();
});

it.each([
  ['B', 'succeed'],
  ['B', 'fail'],
  ['a new A draft', 'succeed'],
  ['a new A draft', 'fail'],
] as const)('keeps %s open when the first save of A would %s', async (active, finish) => {
  const a = makeEvent('First message', undefined, '$a');
  const b = makeEvent('Second message', undefined, '$b');
  const pending = holdSend();
  render(<EditRows events={[a, b]} />);

  openEdit(a);
  await typeEdit(' updated');
  save();
  await waitFor(() => expect(state.sendMessage).toHaveBeenCalledOnce());
  expect(state.sendMessage).toHaveBeenCalledWith(
    room.roomId,
    null,
    expect.objectContaining({
      'm.relates_to': { rel_type: 'm.replace', event_id: '$a' },
      'm.new_content': expect.objectContaining({ body: 'First message updated' }),
    })
  );

  openEdit(b);
  await waitFor(() => expect(document.activeElement).toBe(editable()));
  expect(editable().textContent).toBe('Second message');
  if (active !== 'B') {
    openEdit(a);
    await waitFor(() => expect(document.activeElement).toBe(editable()));
  }
  await typeEdit(' new draft');
  await act(async () => pending[finish]());
  expect(queryEditable()?.textContent).toBe(
    active === 'B' ? 'Second message new draft' : 'First message new draft'
  );
  expect(editable().getAttribute('contenteditable')).toBe('true');
  expect(screen.queryByRole('alert')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(queryEditable()).toBeNull();
  expect(state.sendMessage).toHaveBeenCalledOnce();
});

it('restores the draft on editor remount and retries with unchanged source content', async () => {
  const mEvent = makeEvent('Before edit');
  const pending = holdSend();
  state.sendMessage.mockResolvedValue({ event_id: '$retry' });
  const { rerender } = render(<EditRows events={[mEvent]} />);
  openEdit(mEvent);
  await typeEdit(' updated');
  save();
  await waitFor(() => expect(state.sendMessage).toHaveBeenCalledOnce());

  rerender(<EditRows events={[mEvent]} hidden />);
  expect(queryEditable()).toBeNull();
  rerender(<EditRows events={[mEvent]} />);
  expect(editable().textContent).toBe('Before edit updated');
  expect(editable().getAttribute('contenteditable')).toBe('false');

  await act(async () => pending.fail());
  expect(screen.queryByRole('alert')).not.toBeNull();
  expect(editable().getAttribute('contenteditable')).toBe('true');
  save();
  await waitFor(() => expect(queryEditable()).toBeNull());
  expect(state.sendMessage).toHaveBeenCalledTimes(2);
  expect(state.sendMessage.mock.calls[1]).toEqual(state.sendMessage.mock.calls[0]);
});

const redact = (event: MatrixEvent, id: string) =>
  new MatrixEvent({
    event_id: id,
    room_id: room.roomId,
    type: EventType.RoomRedaction,
    sender: userId,
    redacts: event.getId()!,
    content: {},
  });

it('keeps a virtualized edit through a failed deletion, but ends it on a confirmed redaction', async () => {
  const reply = makeEvent('Before edit', undefined, '$reply');
  const other = makeEvent('Other reply', undefined, '$other');
  const unrelated = makeEvent('Unrelated message', undefined, '$unrelated');
  room.addKnownEvent(reply);
  room.addKnownEvent(unrelated);
  const { rerender } = render(<EditRows events={[reply, other]} />);
  try {
    openEdit(reply);
    await typeEdit(' updated');
    const pending = redact(reply, '~delete');
    pending.setStatus(EventStatus.SENDING);
    act(() => room.addPendingEvent(pending, 'delete'));
    expect(reply.isRedacted()).toBe(true);
    rerender(<EditRows events={[reply, other]} hidden />);
    expect(queryEditable()).toBeNull();
    expect(screen.getByText('$reply', { selector: 'output' })).toBeTruthy();
    act(() => room.updatePendingEvent(pending, EventStatus.NOT_SENT));
    act(() => room.updatePendingEvent(pending, EventStatus.CANCELLED));
    expect(reply.isRedacted()).toBe(false);
    rerender(<EditRows events={[reply, other]} />);
    expect(editable().textContent).toBe('Before edit updated');

    act(() => room.tryApplyRedaction(redact(unrelated, '$unrelated-redaction')));
    expect(editable().textContent).toBe('Before edit updated');
    act(() => room.tryApplyRedaction(redact(reply, '$confirmed-redaction')));
    expect(screen.queryByText('$reply', { selector: 'output' })).toBeNull();
    expect(queryEditable()).toBeNull();
    expect(screen.getByRole('button', { name: 'Edit $other' })).toBeTruthy();
  } finally {
    room.forgetKnownEvent('$reply');
    room.forgetKnownEvent('$unrelated');
  }
});

it('ends a virtualized edit when sync confirms the deletion of its indexed copy', async () => {
  const reply = makeEvent('Before edit', undefined, '$echoed-reply');
  const indexedReply = new MatrixEvent({ ...reply.event });
  const { rerender } = render(<EditRows events={[reply]} />);
  openEdit(reply);
  rerender(<EditRows events={[reply]} hidden />);
  await act(async () => room.addLiveEvents([indexedReply], { addToState: false }));
  expect(room.findEventById('$echoed-reply')).toBe(indexedReply);
  try {
    const pending = redact(reply, '~echoed-delete');
    pending.setStatus(EventStatus.SENDING);
    act(() => room.addPendingEvent(pending, 'echoed-delete'));
    act(() => room.updatePendingEvent(pending, EventStatus.SENT, '$echoed-delete'));
    expect(indexedReply.localRedactionEvent()).toBe(pending);
    expect(screen.getByText('$echoed-reply', { selector: 'output' })).toBeTruthy();

    const echo = redact(reply, '$echoed-delete');
    echo.setUnsigned({ transaction_id: 'echoed-delete' });
    await act(async () => room.addLiveEvents([echo], { addToState: false }));
    expect(pending.status).toBeNull();
    expect(indexedReply.isRedacted()).toBe(true);
    expect(indexedReply.localRedactionEvent()).toBeNull();
    expect(reply.isRedacted()).toBe(false);
    expect(screen.queryByText('$echoed-reply', { selector: 'output' })).toBeNull();
  } finally {
    room.removeEvent('$echoed-reply');
    room.removeEvent('$echoed-delete');
  }
});

const adaLink = '<a href="https://matrix.to/#/@ada:example.org">Ada</a>';

it('closes an untouched Markdown edit without sending a replacement', () => {
  state.markdown = true;
  const mEvent = makeEvent('**Bold**', '<strong data-md="**">Bold</strong>');
  render(<EditRows events={[mEvent]} />);
  openEdit(mEvent);
  save();
  expect(queryEditable()).toBeNull();
  expect(state.sendMessage).not.toHaveBeenCalled();
});

it.each([
  {
    name: 'details',
    body: 'Ada\n\n<details><summary>Title</summary>\n\n**Body**\n</details>',
    html: `<p>${adaLink}</p>\n<details><summary>Title</summary>\n<p><strong>Body</strong></p>\n</details>`,
    keeps: ['<details><summary>Title</summary>', '<p><strong>Body</strong></p>', '</details>'],
  },
  {
    name: 'details followed by a bold paragraph',
    body: 'Ada\n\n<details><summary>Title</summary>\n\n**Body**\n\n</details>\n\n**After**',
    html:
      `<p>${adaLink}</p>\n<details><summary>Title</summary>\n<p><strong>Body</strong></p>\n` +
      '</details>\n<p><strong>After</strong></p>',
    keeps: [
      '<details><summary>Title</summary>',
      '<p><strong>Body</strong></p>',
      '</details>\n<p><strong>After</strong></p>',
    ],
    keepsBody: '</details>\n\n**After**',
  },
  {
    name: 'footnotes',
    body: 'Ada[^source]\n\n[^source]: **Source**\n\n    Second paragraph',
    html:
      `<p>${adaLink}<sup class="footnote-ref"><a href="#fn1" id="fnref1">[1]</a></sup></p>\n` +
      '<hr class="footnotes-sep"><section class="footnotes"><ol class="footnotes-list">' +
      '<li id="fn1" class="footnote-item"><p><strong>Source</strong></p>\n' +
      '<p>Second paragraph <a href="#fnref1" class="footnote-backref">↩</a></p></li></ol></section>',
    keeps: [
      'href="#fn1"',
      '<section class="footnotes">',
      '<p><strong>Source</strong></p>',
      '<p>Second paragraph ',
    ],
  },
  {
    name: 'code containing a backtick and a following paragraph',
    body: 'Ada ``foo`bar``\n\nAnother paragraph',
    html: `<p>${adaLink} <code>foo\`bar</code></p>\n<p>Another paragraph</p>`,
    keeps: ['<code>foo`bar</code></p>', '<p>Another paragraph</p>'],
  },
])('keeps a mention and $name when saving an edit', async ({ body, html, keeps, keepsBody }) => {
  state.markdown = true;
  const mEvent = makeEvent(body, html);
  state.sendMessage.mockResolvedValue({ event_id: '$edit' });
  render(<EditRows events={[mEvent]} />);
  openEdit(mEvent);
  await act(async () => {
    Transforms.insertText(state.editor!, 'Hi ', { at: { path: [0, 0], offset: 0 } });
  });
  save();
  await waitFor(() => expect(queryEditable()).toBeNull());
  const edit = state.sendMessage.mock.lastCall?.[2] as {
    'm.new_content': { body: string; formatted_body: string; 'm.mentions': unknown };
  };
  expect(edit['m.new_content']['m.mentions']).toEqual({ user_ids: ['@ada:example.org'] });
  if (keepsBody) expect(edit['m.new_content'].body).toContain(keepsBody);
  for (const fragment of [`Hi ${adaLink}`, ...keeps]) {
    expect(edit['m.new_content'].formatted_body).toContain(fragment);
  }
});
