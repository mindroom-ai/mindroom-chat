// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import parse from 'html-react-parser';
import { createClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { useRef } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { ClientConfigProvider } from '../config/useClientConfig';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { trustAgentsOfViewer } from '../matrix/protocol/untrustedContent';
import { RenderMessageContent } from '../messages/content/RenderMessageContent';
import { renderLive } from '../rich-text/markdown/markdownCore';
import { renderAttachmentSendContent } from './message-rendering/renderAttachmentSendContent';
import { readThreadSelection, ThreadSelectionAction } from './ThreadSelectionAction';
import { useTimelineSelectionRange } from './timelineSelection';
import { useThreadTurnFolds } from './useThreadTurnFolds';

const roomId = '!reading:example.org';
const row = (
  threadId: string,
  eventId: string,
  body: string,
  { room = roomId, field = 'body' } = {}
) => `
  <article data-selection-room="${room}" data-selection-thread="${threadId}" data-selection-event="${eventId}">
    <header>Sender and time</header><div data-find-searchable="${field}">${body}</div>
    <button>Reply</button>
  </article>`;
const scroller = (...rows: string[]) => {
  const area = document.createElement('div');
  area.setAttribute('data-room-area', '');
  const scroll = document.createElement('div');
  scroll.innerHTML = rows.join('');
  area.append(scroll);
  document.body.append(area);
  return scroll;
};
const select = (first: Node, last: Node, backwards = false) => {
  const selection = document.getSelection()!;
  const end = last.textContent?.length ?? 0;
  if (backwards) selection.setBaseAndExtent(last, end, first, 0);
  else selection.setBaseAndExtent(first, 0, last, end);
};
const bodies = (scroll: HTMLElement) => [
  ...scroll.querySelectorAll('[data-find-searchable="body"]'),
];

afterEach(() => {
  cleanup();
  document.getSelection()?.removeAllRanges();
  document.querySelectorAll('[data-room-area]').forEach((element) => element.remove());
});

it('uses the last original event in render order, excluding sender and control text', () => {
  const scroll = scroller(
    row('$owner', '$z-first', 'Start <a href="https://example.org">here</a>'),
    row('$owner', '$a-last', 'Streamed reply<br>still growing<span data-find-ignore>edited</span>')
  );
  const [first, last] = bodies(scroll);
  select(first!.firstChild!, last!.childNodes[2]!, true);
  expect(readThreadSelection(scroll, roomId)).toMatchObject({
    target: { threadId: '$owner', eventId: '$a-last' },
    text: 'Start here\n\nStreamed reply\nstill growing',
  });
});

it('preserves a quote across intermediate rows when the selected answer finishes streaming', async () => {
  const viewerId = '@gardener:example.org';
  const mx = createClient({ baseUrl: 'https://example.org', userId: viewerId });
  const room = new Room(roomId, mx, viewerId);
  trustAgentsOfViewer(viewerId);
  const message = (
    id: string,
    text: string,
    status?: string,
    sender = '@mindroom_ops:example.org'
  ) =>
    new MatrixEvent({
      event_id: id,
      room_id: roomId,
      sender,
      type: 'm.room.message',
      content: { msgtype: 'm.text', body: text, 'io.mindroom.stream_status': status },
    });
  const prefix = [
    message('$owner', 'Check the fern', undefined, viewerId),
    message('$soil', 'Checking soil'),
    message('$shade', 'Checking shade'),
  ];
  const streaming = [...prefix, message('$answer', 'The fern looks healthy.', 'streaming')];
  const finished = [...prefix, message('$answer', 'The fern looks healthy.', 'completed')];

  function Timeline({ events }: { events: MatrixEvent[] }) {
    const scroll = useRef<HTMLDivElement>(null);
    const inner = useRef<HTMLDivElement>(null);
    const { view } = useThreadTurnFolds({
      room,
      threadId: '$owner',
      events,
      viewerId,
      getContent: (event) => event.getContent(),
      timelineSet: room.getUnfilteredTimelineSet(),
      isSkipped: () => false,
      isQuietMarker: () => false,
      pinnedIds: new Set(),
      selectionScroller: scroll.current,
      backgroundState: undefined,
    });
    useTimelineSelectionRange({
      innerRef: inner,
      getScrollElement: () => scroll.current,
      viewKey: '$owner',
      count: events.length,
      getItemKey: (index) => events[index]!.getId()!,
      minSelectableIndex: 0,
    });
    return (
      <div ref={scroll} data-testid="timeline">
        <div ref={inner}>
          {events.map((event, index) => {
            const id = event.getId()!;
            if (view.hiddenIds.has(id)) return null;
            return (
              <div key={id} data-index={index}>
                {view.breaks.has(id) ? (
                  <button type="button">Show earlier messages</button>
                ) : (
                  <article
                    data-message-id={id}
                    data-selection-event={id}
                    data-selection-room={roomId}
                    data-selection-thread="$owner"
                  >
                    <div data-find-searchable="body">{event.getContent().body}</div>
                  </article>
                )}
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  const { rerender } = render(<Timeline events={streaming} />);
  const start = screen.getByText('Checking soil').firstChild!;
  const end = screen.getByText('The fern looks healthy.').firstChild!;
  await act(async () => {
    select(start, end);
    document.dispatchEvent(new Event('selectionchange'));
  });
  rerender(<Timeline events={finished} />);
  expect(readThreadSelection(screen.getByTestId('timeline'), roomId)).toMatchObject({
    text: 'Checking soil\n\nChecking shade\n\nThe fern looks healthy.',
    target: { threadId: '$owner', eventId: '$answer' },
  });
  await act(async () => {
    document.getSelection()?.removeAllRanges();
    document.dispatchEvent(new Event('selectionchange'));
  });
  expect(screen.getByRole('button', { name: 'Show earlier messages' })).toBeTruthy();
  expect(screen.queryByText('Checking soil')).toBeNull();
});

it('quotes the visible parts of a range spanning closed details and unrevealed spoilers', () => {
  const scroll = scroller(
    row(
      '$owner',
      '$reply',
      '<p>Before <span data-mx-spoiler aria-pressed="true">a secret</span>the note</p>' +
        '<details><summary>Closed summary</summary><div>Hidden notes</div></details>' +
        '<details open><summary>Open summary</summary><p>Visible notes</p></details>' +
        '<p>After the <span data-mx-spoiler aria-pressed="false">reveal</span>.</p>'
    )
  );
  const [body] = bodies(scroll);
  select(body!.firstElementChild!.firstChild!, body!.lastElementChild!.lastChild!);
  expect(readThreadSelection(scroll, roomId)?.text).toBe(
    'Before the note\nClosed summary\nOpen summary\nVisible notes\nAfter the reveal.'
  );
});

it('keeps Markdown table cells and rows, headings, and code lines separate', () => {
  const table = renderToStaticMarkup(
    parse(renderLive('| Name | Count |\n| --- | --- |\n| Fern | 12 |\n| Moss | 34 |'))
  );
  const scroll = scroller(
    row(
      '$owner',
      '$reply',
      `<h2>Measurements</h2><p>From the greenhouse.</p>${table}<pre><code>count\n  next</code></pre>`
    )
  );
  select(scroll.querySelector('h2')!.firstChild!, scroll.querySelector('code')!.firstChild!);
  expect(readThreadSelection(scroll, roomId)?.text.split(/\n+/)).toEqual([
    'Measurements',
    'From the greenhouse.',
    'Name | Count',
    'Fern | 12',
    'Moss | 34',
    'count',
    '  next',
  ]);
});

it('keeps a native table caption separate from the rows', () => {
  const scroll = scroller(
    row(
      '$owner',
      '$reply',
      '<table><caption>Plants</caption><tr><th>Fern</th><td>12</td></tr></table>'
    )
  );
  select(scroll.querySelector('caption')!.firstChild!, scroll.querySelector('td')!.firstChild!);
  expect(readThreadSelection(scroll, roomId)?.text).toBe('Plants\nFern | 12');
});

it('quotes the phone table reader as distinct labels and values, without the hidden table', () => {
  const scroll = scroller(
    row(
      '$owner',
      '$reply',
      'Plants<div hidden><table><tr><td>Duplicate</td></tr></table></div><ol>' +
        '<li><dl><div><dt>Name</dt><dd>Fern</dd></div><div><dt>Count</dt><dd>12</dd></div></dl></li>' +
        '<li><dl><div><dt>Name</dt><dd>Moss</dd></div><div><dt>Count</dt><dd>34</dd></div></dl></li>' +
        '</ol>'
    )
  );
  select(bodies(scroll)[0]!.firstChild!, [...scroll.querySelectorAll('dd')].at(-1)!.firstChild!);
  expect(readThreadSelection(scroll, roomId)?.text).toBe(
    'Plants\nName: Fern\nCount: 12\nName: Moss\nCount: 34'
  );
});

it.each([false, true])(
  'uses the original media event for a caption (with reply: %s)',
  (withReply) => {
    const scroll = scroller(
      row('$owner', '$reply', 'Earlier reply'),
      row('$owner', '$original-media', 'A map of the orchard<span data-find-ignore>edited</span>', {
        field: 'caption',
      })
    );
    const caption = scroll.querySelector('[data-find-searchable="caption"]')!.firstChild!;
    const start = withReply ? bodies(scroll)[0]!.firstChild! : caption;
    select(start, caption);
    expect(readThreadSelection(scroll, roomId)).toMatchObject({
      target: { threadId: '$owner', eventId: '$original-media' },
      text: withReply ? 'Earlier reply\n\nA map of the orchard' : 'A map of the orchard',
    });
  }
);

it('uses the individual media event for a caption in a grouped send', () => {
  const userId = '@reader:example.org';
  const mx = createClient({ baseUrl: 'https://example.org', userId });
  const room = new Room(roomId, mx, userId);
  const media = (id: string, body: string) =>
    new MatrixEvent({
      event_id: id,
      room_id: roomId,
      sender: userId,
      type: 'm.room.message',
      content: { msgtype: 'm.file', body, filename: 'map.pdf', url: 'mxc://example.org/map' },
    });
  const anchor = media('$anchor', 'map.pdf');
  const captioned = media('$captioned', 'The orchard trail');
  const { node } = renderAttachmentSendContent({
    group: { anchor, caption: undefined, members: [anchor, captioned] },
    getSelectionSource: (event) => ({ roomId, threadId: '$owner', eventId: event.getId()! }),
    room,
    timelineSet: room.getUnfilteredTimelineSet(),
    template: {
      displayName: 'Reader',
      msgType: 'm.file',
      ts: 1,
      getContent: <T,>() => anchor.getContent<T>(),
      htmlReactParserOptions: {},
      linkifyOpts: {},
    },
    CaptionContent: RenderMessageContent,
    pasteAttachments: undefined,
    liveExpansionIds: new Set(),
    consumeLiveExpansion: () => undefined,
    isAgentReply: false,
  });
  const { container } = render(
    <MatrixClientProvider value={mx}>
      <ClientConfigProvider value={{}}>{node}</ClientConfigProvider>
    </MatrixClientProvider>
  );
  const text = screen.getByText('The orchard trail').firstChild!;
  select(text, text);
  expect(readThreadSelection(container, roomId)).toMatchObject({
    target: { threadId: '$owner', eventId: '$captioned' },
    text: 'The orchard trail',
  });
});

it.each(['', '~pending'])('skips a local echo (%s) as the cutoff but quotes its text', (id) => {
  const scroll = scroller(row('$owner', '$reply', 'Server reply'), row('$owner', id, 'My note'));
  const [first, last] = bodies(scroll);
  select(first!.firstChild!, last!.firstChild!);
  expect(readThreadSelection(scroll, roomId)).toMatchObject({
    target: { threadId: '$owner', eventId: '$reply' },
    text: 'Server reply\n\nMy note',
  });
  select(last!.firstChild!, last!.firstChild!);
  expect(readThreadSelection(scroll, roomId)).toBeUndefined();
});

it.each([
  row('$other', '$confirmed', 'Other thread'),
  row('$other', '~pending', 'Other thread echo'),
  row('$owner', '$confirmed', 'Other room', { room: '!other:example.org' }),
])('rejects a range that mixes room or thread owners', (other) => {
  const scroll = scroller(row('$owner', '$first', 'First'), other);
  const [first, last] = bodies(scroll);
  select(first!.firstChild!, last!.firstChild!);
  expect(readThreadSelection(scroll, roomId)).toBeUndefined();
});

it('removes the action when the selected body is replaced', async () => {
  const scroll = scroller(row('$owner', '$reply', 'First frame'));
  const onAsk = vi.fn();
  render(<ThreadSelectionAction scroller={scroll} roomId={roomId} phone onAsk={onAsk} />);
  const [body] = bodies(scroll);
  select(body!.firstChild!, body!.firstChild!);
  document.dispatchEvent(new Event('selectionchange'));
  const button = await screen.findByRole('button', { name: 'Ask on the side' });
  button.focus();
  await act(async () => {
    body!.textContent = 'Second frame';
    // Even before the observer refreshes, activation cannot use the old quote.
    fireEvent.click(button);
  });
  expect(onAsk).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: 'Ask on the side' })).toBeNull();
});

it('leaves the native selection and link alone until the docked action is pressed', async () => {
  const scroll = scroller(
    row('$owner', '$reply', '<a href="https://example.org">Selected text</a>')
  );
  const onAsk = vi.fn();
  render(<ThreadSelectionAction scroller={scroll} roomId={roomId} phone onAsk={onAsk} />);
  expect(screen.queryByRole('button', { name: 'Ask on the side' })).toBeNull();
  const text = scroll.querySelector('a')!.firstChild!;
  select(text, text);
  document.dispatchEvent(new Event('selectionchange'));
  const button = await screen.findByRole('button', { name: 'Ask on the side' });
  expect(document.getSelection()?.toString()).toBe('Selected text');
  expect(fireEvent.mouseDown(button)).toBe(false);
  expect(document.getSelection()?.toString()).toBe('Selected text');
  await act(async () => fireEvent.click(button));
  expect(onAsk).toHaveBeenCalledExactlyOnceWith(
    { threadId: '$owner', eventId: '$reply' },
    'Selected text'
  );
  expect(document.getSelection()?.isCollapsed).toBe(true);
  expect(screen.queryByRole('button', { name: 'Ask on the side' })).toBeNull();
});

it('does not clear the selection if an accepted ask has moved it to the composer', async () => {
  const scroll = scroller(row('$owner', '$reply', 'Selected text'));
  const area = scroll.parentElement!;
  const slot = area.appendChild(document.createElement('div'));
  const composer = area.appendChild(document.createElement('div'));
  const draft = composer.appendChild(document.createTextNode('Draft'));
  render(
    <ThreadSelectionAction
      scroller={scroll}
      roomId={roomId}
      phone
      onAsk={() => select(draft, draft)}
    />,
    { container: slot }
  );
  const text = bodies(scroll)[0]!.firstChild!;
  select(text, text);
  document.dispatchEvent(new Event('selectionchange'));
  const button = await screen.findByRole('button', { name: 'Ask on the side' });
  expect(button.compareDocumentPosition(composer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  await act(async () => fireEvent.click(button));
  expect(document.getSelection()?.toString()).toBe('Draft');
});
