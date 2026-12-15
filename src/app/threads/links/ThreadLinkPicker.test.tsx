// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { MemoryRouter } from 'react-router-dom';
import { useState } from 'react';
import {
  createClient,
  MatrixError,
  MatrixEvent,
  M_POLL_START,
  Room,
  type IEvent,
} from 'matrix-js-sdk';
import { expect, it, onTestFinished, vi } from 'vitest';
import { buildPollEditContent, buildPollStartContent } from '../../event-store/polls/pollProtocol';
import { createThreadLinkHistoryReader } from '../../event-store/thread-links/threadLinkHistory';
import { threadLinkIndex } from '../../event-store/thread-links/threadLinkIndex';
import { ScreenSize, ScreenSizeProvider } from '../../lib/hooks/useScreenSize';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import {
  getPowersLevelFromMatrixEvent,
  PowerLevelsContextProvider,
} from '../../matrix/hooks/usePowerLevels';
import {
  linkRecordContent,
  MINDROOM_THREAD_LINK,
  MINDROOM_THREAD_ORIGIN,
} from '../../matrix/protocol/threadLinks';
import { getEventAttachmentOwnerForEdit } from '../../matrix/protocol/eventAttachments';
import {
  getLongTextSource,
  hydrateLongTextSource,
  withLongTextSidecarMetadata,
} from '../../matrix/protocol/longText';
import { allRoomsAtom } from '../../matrix/state/roomList';
import { LinkedThreadsChip } from './LinkedThreadsChip';
import '../../ui/__tests__/kitSetup';
import { deferred } from '../open/test-utils/deferred';
import { ThreadLinkPicker } from './ThreadLinkPicker';
import { ThreadOriginChips, threadOriginsByEvent } from './ThreadOriginChips';
import { useThreadLinks } from './useThreadLinks';

vi.unmock('../../ui/glass/GlassPrimitives');

const networkError = new Error('Private response detail');
const matrixError = (errcode: string, httpStatus: number) =>
  new MatrixError({ errcode, error: networkError.message }, httpStatus);
const retry = 'Could not complete the action. Try again.';
const invalid = 'Choose a different thread in a room you can use.';

const setup = (withTarget = false) => {
  const userId = '@reader:example.org';
  const roomId = '!room:example.org';
  const mx = createClient({ baseUrl: 'https://example.org', userId });
  const room = new Room(roomId, mx, userId);
  room.updateMyMembership('join');
  mx.store.storeRoom(room);
  for (const [id, body] of [
    ['$source', 'Source thread'],
    ...(withTarget ? [['$target', 'Target thread']] : []),
  ]) {
    threadLinkIndex(mx).record(
      new MatrixEvent({
        event_id: id,
        room_id: roomId,
        sender: userId,
        type: 'm.room.message',
        content: { msgtype: 'm.text', body },
      })
    );
  }
  return { mx, room };
};

const mount = (
  { mx, room }: ReturnType<typeof setup>,
  child: React.ReactNode,
  size = ScreenSize.Desktop
) => {
  const store = createStore();
  store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });
  render(
    <MemoryRouter>
      <Provider store={store}>
        <ScreenSizeProvider value={size}>
          <MatrixClientProvider value={mx}>
            <PowerLevelsContextProvider value={getPowersLevelFromMatrixEvent()}>
              {child}
            </PowerLevelsContextProvider>
          </MatrixClientProvider>
        </ScreenSizeProvider>
      </Provider>
    </MemoryRouter>
  );
};

const openPicker = (fixture: ReturnType<typeof setup>, size = ScreenSize.Desktop) => {
  function Harness() {
    const [open, setOpen] = useState(true);
    return (
      open && (
        <ThreadLinkPicker room={fixture.room} threadId="$source" onClose={() => setOpen(false)} />
      )
    );
  }
  mount(fixture, <Harness />, size);
};

const submitPaste = (href: string) => {
  const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'Or paste a thread link' });
  const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'Link thread' });
  fireEvent.change(input, { target: { value: href } });
  fireEvent.click(submit);
  return { input, submit };
};

it.each([
  ['directory network failure', 'alias', networkError, retry],
  ['event server failure', 'id', matrixError('M_UNKNOWN', 503), retry],
  ['unknown alias', 'alias', matrixError('M_NOT_FOUND', 404), invalid],
  ['forbidden event', 'id', matrixError('M_FORBIDDEN', 403), invalid],
  ['malformed link', 'malformed', networkError, invalid],
] as const)('shows the right message for %s', async (_name, kind, error, message) => {
  const fixture = setup();
  const { mx, room } = fixture;
  vi.spyOn(mx.http, 'authedRequest').mockRejectedValue(error);
  vi.spyOn(mx, 'fetchRoomEvent').mockRejectedValue(error);
  openPicker(fixture);
  const destination = kind === 'alias' ? '%23directory:example.org' : room.roomId;
  const href = kind === 'malformed' ? 'not a link' : `https://matrix.to/#/${destination}/$target`;
  const { input, submit } = submitPaste(href);

  await screen.findByText(message);
  expect(input.value).toBe(href);
  expect(submit.disabled).toBe(false);
  expect(screen.queryByText(networkError.message)).toBeNull();
});

const aliasLink = 'https://matrix.to/#/%23directory:example.org/$target';

it('releases the picker for retry when the directory fetch stalls', async () => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const fixture = setup();
  const fetch = vi.spyOn(fixture.mx.http, 'fetch').mockReturnValue(new Promise(() => {}));
  openPicker(fixture);
  const { input, submit } = submitPaste(aliasLink);
  expect(submit.disabled).toBe(true);

  await act(() => vi.advanceTimersByTimeAsync(8_000));

  expect(fetch).toHaveBeenCalledOnce();
  expect(screen.getByText(retry)).toBeTruthy();
  expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  expect(input.value).toBe(aliasLink);
  expect(submit.disabled).toBe(false);
});

it.each([
  [ScreenSize.Desktop, 'Escape'],
  [ScreenSize.Mobile, 'Close'],
] as const)('dismisses the %s picker with %s during a directory fetch', async (size, gesture) => {
  const fixture = setup();
  const response = deferred<Response>();
  const fetch = vi.spyOn(fixture.mx.http, 'fetch').mockReturnValue(response.promise);
  const read = vi.spyOn(fixture.mx, 'fetchRoomEvent');
  const send = vi.spyOn(fixture.mx, 'sendEvent');
  openPicker(fixture, size);
  const { submit } = submitPaste(aliasLink);
  await waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  expect(submit.disabled).toBe(true);

  const close = screen.getByRole('button', { name: 'Close' });
  if (gesture === 'Escape') fireEvent.keyDown(close, { key: 'Escape' });
  else fireEvent.click(close);

  expect(screen.queryByRole('dialog')).toBeNull();
  expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  await act(async () => {
    response.resolve(Response.json({ room_id: fixture.room.roomId }));
  });
  expect(read).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it.each(['lookup', 'write'] as const)(
  'disables editing the picked target during %s',
  async (stage) => {
    const fixture = setup(true);
    const directory = deferred<Response>();
    const write = deferred<{ event_id: string }>();
    const lookup = vi.spyOn(fixture.mx.http, 'fetch').mockReturnValue(directory.promise);
    const send = vi.spyOn(fixture.mx, 'sendEvent').mockReturnValue(write.promise);
    openPicker(fixture);
    const option = screen.getByRole<HTMLButtonElement>('menuitemradio', { name: /Target thread/ });
    const search = screen.getByRole<HTMLInputElement>('searchbox');
    if (stage === 'lookup') {
      submitPaste(aliasLink);
      await waitFor(() => expect(lookup).toHaveBeenCalledOnce());
    } else {
      fireEvent.click(option);
      fireEvent.click(screen.getByRole('button', { name: 'Link thread' }));
      await waitFor(() => expect(send).toHaveBeenCalled());
    }
    expect(search.disabled).toBe(true);
    expect(option.disabled).toBe(true);
  }
);

it('labels opposite manual halves once for their shared destination', async () => {
  const fixture = setup(true);
  const index = threadLinkIndex(fixture.mx);
  for (const [digit, roots] of [
    ['a', ['$source', '$target']],
    ['b', ['$target', '$source']],
  ] as const) {
    roots.forEach((threadId, i) =>
      index.record(
        new MatrixEvent({
          room_id: fixture.room.roomId,
          sender: digit === 'a' ? fixture.mx.getSafeUserId() : '@another:example.org',
          event_id: `$half-${digit}-${i}`,
          type: MINDROOM_THREAD_LINK,
          content: linkRecordContent({ op: 'link', id: digit.repeat(64), threadId }),
        })
      )
    );
  }
  index.flush();
  mount(fixture, <LinkedThreadsChip room={fixture.room} threadId="$source" />);
  fireEvent.click(screen.getByRole('button', { name: 'Linked threads (1)' }));
  expect(await screen.findAllByRole('button', { name: 'Manually linked' })).toHaveLength(1);
});

it('shows visible citation and title text, never the body of a closed disclosure', async () => {
  const fixture = setup();
  const { mx, room } = fixture;
  const index = threadLinkIndex(mx);
  const formatted = (id: string, body: string, html: string, threadId?: string) =>
    new MatrixEvent({
      event_id: id,
      room_id: room.roomId,
      sender: mx.getSafeUserId(),
      type: 'm.room.message',
      content: {
        msgtype: 'm.text',
        body,
        format: 'org.matrix.custom.html',
        formatted_body: html,
        ...(threadId && { 'm.relates_to': { rel_type: 'm.thread', event_id: threadId } }),
      },
    });
  index.record(
    formatted(
      '$reference',
      'Public root Root summary Private root Open summary Open prose <details>',
      '<p>Public root</p><details><summary>Root summary</summary>Private root</details>' +
        '<details open><summary>Open summary</summary>Open prose</details><code>&lt;details&gt;</code>'
    )
  );
  const href = `https://matrix.to/#/${room.roomId}/$source`;
  index.record(
    formatted(
      '$citation',
      `Public reply ${href} Reply summary Private reply`,
      `<p><a href="${href}">Public reply</a></p><DETAILS><summary>Reply summary</summary>Private reply</DETAILS>`,
      '$reference'
    )
  );
  index.flush();

  mount(fixture, <LinkedThreadsChip room={room} threadId="$source" />);
  fireEvent.click(screen.getByRole('button', { name: 'Linked threads (1)' }));
  expect(
    await screen.findByRole('button', {
      name: 'Public root Root summary Open summary Open prose <details>',
    })
  ).toBeTruthy();
  expect(screen.getByTitle('Public reply Reply summary')).toBeTruthy();
  expect(screen.queryByText(/Private (root|reply)/)).toBeNull();
});

it.each(['edited', 'unchanged', 'unavailable'] as const)(
  'labels a cold pasted thread from checked history only (%s)',
  async (history) => {
    const fixture = setup();
    const { mx, room } = fixture;
    const roomId = '!remote:example.org';
    const sender = mx.getSafeUserId();
    const remote = new Room(roomId, mx, sender);
    mx.store.storeRoom(remote);
    remote.updateMyMembership('join');
    const original = {
      room_id: roomId,
      sender,
      event_id: '$cold',
      origin_server_ts: 1,
      type: 'm.room.message',
      unsigned: {},
      content: { msgtype: 'm.text', body: 'Archived survey' },
    } satisfies IEvent;
    const edit = {
      ...original,
      event_id: '$hidden',
      origin_server_ts: 2,
      content: {
        'm.relates_to': { rel_type: 'm.replace', event_id: '$cold' },
        'm.new_content': {
          ...original.content,
          format: 'org.matrix.custom.html',
          formatted_body: '<span data-mx-spoiler>Archived survey</span>',
        },
      },
    };
    const pending = deferred<{ chunk: IEvent[] }>();
    const point = vi.spyOn(mx, 'fetchRoomEvent').mockResolvedValue(original);
    const replacements = vi
      .spyOn(mx, 'fetchRelations')
      .mockImplementation((id, eventId, rel) =>
        id === roomId && eventId === '$cold' && rel === 'm.replace'
          ? pending.promise
          : Promise.resolve({ chunk: [] })
      );
    vi.spyOn(mx, 'sendEvent')
      .mockResolvedValueOnce({ event_id: '$left' })
      .mockResolvedValueOnce({ event_id: '$right' });
    function Harness() {
      const [picker, setPicker] = useState(true);
      return (
        <>
          <LinkedThreadsChip room={room} threadId="$source" />
          {picker && (
            <ThreadLinkPicker room={room} threadId="$source" onClose={() => setPicker(false)} />
          )}
        </>
      );
    }
    mount(fixture, <Harness />);
    submitPaste(`https://matrix.to/#/${roomId}/$cold`);

    const index = threadLinkIndex(mx);
    const endpoint = { roomId, threadId: '$cold' };
    await waitFor(() => expect(index.root(endpoint)).toBeDefined());
    expect(index.currentContent(roomId, index.root(endpoint)!).body).toBeUndefined();
    expect(replacements).toHaveBeenCalledWith(
      roomId,
      '$cold',
      'm.replace',
      'm.room.message',
      expect.anything()
    );
    await act(async () => {
      if (history === 'unavailable') pending.reject(new Error('Offline'));
      else pending.resolve({ chunk: history === 'edited' ? [edit] : [] });
    });

    fireEvent.click(await screen.findByRole('button', { name: 'Linked threads (1)' }));
    const title =
      history === 'edited'
        ? 'Spoiler'
        : history === 'unchanged'
          ? 'Archived survey'
          : 'Thread started';
    expect(await screen.findByRole('button', { name: title })).toBeTruthy();
    if (history !== 'unchanged') expect(screen.queryByText('Archived survey')).toBeNull();
    expect(index.locate(roomId, '$cold')).toMatchObject(endpoint);
    expect(point).toHaveBeenCalledExactlyOnceWith(roomId, '$cold', expect.anything());
  }
);

it.each(['inline', 'sidecar'])(
  'names a detached linked root using its replayed spoiler edit in passive previews (%s)',
  async (kind) => {
    const fixture = setup();
    const { mx, room } = fixture;
    const index = threadLinkIndex(mx);
    const original = {
      room_id: room.roomId,
      sender: mx.getSafeUserId(),
      event_id: '$target',
      origin_server_ts: 1,
      type: 'm.room.message',
      unsigned: {},
      content: {
        msgtype: 'm.text',
        body: 'Obsolete plaintext',
        [MINDROOM_THREAD_ORIGIN]: { v: 1, thread_id: '$source', event_id: '$source' },
      },
    } satisfies IEvent;
    const full = {
      msgtype: 'm.text',
      body: 'Obsolete plaintext',
      format: 'org.matrix.custom.html',
      formatted_body: '<span data-mx-spoiler>Obsolete plaintext</span>',
    };
    const replacement =
      kind === 'inline'
        ? full
        : {
            ...withLongTextSidecarMetadata({ body: 'Obsolete plaintext' }, 50_000),
            msgtype: 'm.file',
            url: 'mxc://example.org/spoiler-edit',
          };
    const amend = {
      ...original,
      event_id: '$edit',
      origin_server_ts: 2,
      content: {
        msgtype: 'm.text',
        body: '* Obsolete plaintext',
        'm.relates_to': { rel_type: 'm.replace', event_id: '$target' },
        'm.new_content': replacement,
      },
    } satisfies IEvent;
    const fetch = vi.spyOn(mx.http, 'fetch');
    vi.spyOn(mx, 'fetchRoomEvent').mockResolvedValue(original);
    vi.spyOn(mx, 'fetchRelations').mockImplementation(async (_room, id, relation) => ({
      chunk: id === '$target' && relation === 'm.replace' ? [amend] : [],
    }));
    const controller = new AbortController();
    onTestFinished(() => controller.abort());
    const finish = index.checkReplay(room.roomId, '$target', controller.signal)!;
    await createThreadLinkHistoryReader(mx, room, controller.signal).checkMessage(
      '$target',
      finish
    );
    index.flush();
    expect(room.findEventById('$target')).toBeUndefined();
    expect(index.event(room.roomId, '$target')?.getContent().body).toBe('Obsolete plaintext');

    function OriginChips() {
      const links = useThreadLinks(room, '$source');
      return <ThreadOriginChips jumps={threadOriginsByEvent(links).get('$source')!.below} />;
    }
    mount(
      fixture,
      <>
        <LinkedThreadsChip room={room} threadId="$source" />
        <OriginChips />
      </>
    );
    fireEvent.click(screen.getByRole('button', { name: 'Linked threads (1)' }));
    if (kind === 'sidecar') {
      expect(screen.queryAllByText(/Obsolete plaintext/)).toHaveLength(0);
      expect(screen.queryByRole('button', { name: 'Spoiler' })).toBeNull();
      const root = index.event(room.roomId, '$target')!;
      const source = {
        ...getLongTextSource(replacement)!,
        owner: getEventAttachmentOwnerForEdit(
          root,
          index.displayRevision(room.roomId, root)?.shown
        ),
      };
      await act(() => hydrateLongTextSource(source, async () => JSON.stringify(full), mx));
    }
    expect(await screen.findByRole('button', { name: 'Spoiler' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Started → Spoiler' })).toBeTruthy();
    expect(screen.queryAllByText(/Obsolete plaintext/)).toHaveLength(0);
    expect(fetch).not.toHaveBeenCalled();
  }
);

it.each([M_POLL_START.name, M_POLL_START.altName])(
  'uses the replayed poll edit in a linked preview without treating it as a citation (%s)',
  async (type) => {
    const fixture = setup();
    const { mx, room } = fixture;
    const sender = mx.getSafeUserId();
    const index = threadLinkIndex(mx);
    const draft = {
      question: 'Superseded question?',
      kind: 'disclosed' as const,
      answers: [
        { id: 'one', text: 'One' },
        { id: 'two', text: 'Two' },
      ],
      maxSelections: 1,
    };
    const original = {
      room_id: room.roomId,
      sender,
      event_id: '$target',
      origin_server_ts: 1,
      unsigned: {},
      type,
      content: buildPollStartContent(draft, type),
    } satisfies IEvent;
    const edit = {
      ...original,
      event_id: '$pollEdit',
      origin_server_ts: 2,
      content: buildPollEditContent(type, '$target', {
        ...draft,
        question: 'Current question?',
      }),
    };
    // If the edit were parsed as a text citation, it would add a reference connection.
    edit.content['m.new_content'].body += ` https://matrix.to/#/${room.roomId}/$source`;
    vi.spyOn(mx, 'fetchRoomEvent').mockResolvedValue(original);
    vi.spyOn(mx, 'fetchRelations').mockImplementation(async (_room, id, relation, eventType) => ({
      chunk: id === '$target' && relation === 'm.replace' && eventType === type ? [edit] : [],
    }));
    const controller = new AbortController();
    onTestFinished(() => controller.abort());
    const finish = index.checkReplay(room.roomId, '$target', controller.signal)!;
    await createThreadLinkHistoryReader(mx, room, controller.signal).checkMessage(
      '$target',
      finish
    );
    index.flush();
    expect(index.connections({ roomId: room.roomId, threadId: '$source' })).toHaveLength(0);
    for (const id of ['$source', '$target']) {
      index.record(
        new MatrixEvent({
          room_id: room.roomId,
          sender,
          event_id: `$half${id}`,
          type: MINDROOM_THREAD_LINK,
          content: linkRecordContent({ op: 'link', id: 'a'.repeat(64), threadId: id }),
        })
      );
    }
    index.flush();
    mount(fixture, <LinkedThreadsChip room={room} threadId="$source" />);
    fireEvent.click(screen.getByRole('button', { name: 'Linked threads (1)' }));
    expect(await screen.findByRole('button', { name: 'Current question?' })).toBeTruthy();
    expect(screen.queryByText(/Superseded question/)).toBeNull();
    expect(room.findEventById('$target')).toBeUndefined();
  }
);
