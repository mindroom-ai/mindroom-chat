// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import parse from 'html-react-parser';
import { createClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { useRef, useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { ClientConfigProvider } from '../config/useClientConfig';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { trustAgentsOfViewer } from '../matrix/protocol/untrustedContent';
import { RenderMessageContent } from '../messages/content/RenderMessageContent';
import { getReactCustomHtmlParser } from '../messages/html/react-custom-html-parser';
import { PrismCode } from '../rich-text/code/ReactPrism';
import { renderLive } from '../rich-text/markdown/markdownCore';
import { renderAttachmentSendContent } from './message-rendering/renderAttachmentSendContent';
import { readThreadSelection, ThreadSelectionAction } from './ThreadSelectionAction';
import { useTimelineSelectionRange } from './timelineSelection';
import { useThreadTurnFolds } from './useThreadTurnFolds';

const roomId = '!reading:example.org';
const viewerId = '@gardener:example.org';
const room = new Room(
  roomId,
  createClient({ baseUrl: 'https://example.org', userId: viewerId }),
  viewerId
);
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
const askName = { name: 'Ask on the side' };
const selectionChanged = () => document.dispatchEvent(new Event('selectionchange'));
const nextFrame = () =>
  act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
const askButton = () => screen.findByRole('button', askName);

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

it('folds a finished turn and keeps its quote even after closing the reopened turn by keyboard', async () => {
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

  const onAsk = vi.fn();
  function Timeline({ events }: { events: MatrixEvent[] }) {
    const [scroll, setScroll] = useState<HTMLDivElement | null>(null);
    const inner = useRef<HTMLDivElement>(null);
    const { view, toggle } = useThreadTurnFolds({
      room,
      threadId: '$owner',
      events,
      viewerId,
      getContent: (event) => event.getContent(),
      timelineSet: room.getUnfilteredTimelineSet(),
      isSkipped: () => false,
      isQuietMarker: () => false,
      pinnedIds: new Set(),
      backgroundState: undefined,
    });
    useTimelineSelectionRange({
      innerRef: inner,
      getScrollElement: () => scroll,
      viewKey: '$owner',
      count: events.length,
      getItemKey: (index) => events[index]!.getId()!,
      minSelectableIndex: 0,
    });
    return (
      <div data-room-area="">
        <div ref={setScroll}>
          <div ref={inner}>
            {events.map((event, index) => {
              const id = event.getId()!;
              const turn = view.breaks.get(id);
              if (view.hiddenIds.has(id)) return null;
              return (
                <div key={id} data-index={index}>
                  {turn && (
                    <button
                      type="button"
                      aria-expanded={turn.open}
                      onClick={() => toggle(turn.fold)}
                      onKeyDown={(key) => {
                        if (key.key === 'Enter') toggle(turn.fold);
                      }}
                    >
                      Earlier messages
                    </button>
                  )}
                  {(!turn || turn.open) && (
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
        {scroll && <ThreadSelectionAction scroller={scroll} room={room} onAsk={onAsk} />}
      </div>
    );
  }

  const { rerender } = render(<Timeline events={streaming} />);
  const start = screen.getByText('Checking soil').firstChild!;
  const end = screen.getByText('The fern looks healthy.').firstChild!;
  select(start, end);
  await act(async () => selectionChanged());
  await askButton();
  rerender(<Timeline events={finished} />);
  const disclosure = screen.getByRole('button', { name: 'Earlier messages', expanded: false });
  expect(screen.queryByText('Checking soil')).toBeNull();
  await nextFrame();
  fireEvent.click(await askButton());
  expect(onAsk).toHaveBeenLastCalledWith(
    { threadId: '$owner', eventId: '$answer' },
    'Checking soil\n\nChecking shade\n\nThe fern looks healthy.'
  );

  fireEvent.click(disclosure);
  const note = screen.getByText('Checking soil').firstChild!;
  select(note, note);
  await act(async () => selectionChanged());
  await askButton();
  disclosure.focus();
  fireEvent.keyDown(disclosure, { key: 'Enter' });
  expect(screen.getByRole('button', { name: 'Earlier messages', expanded: false })).toBe(
    disclosure
  );
  expect(screen.queryByText('Checking soil')).toBeNull();
  await nextFrame();
  fireEvent.click(await askButton());
  expect(onAsk).toHaveBeenLastCalledWith({ threadId: '$owner', eventId: '$soil' }, 'Checking soil');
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

it('preserves indentation and line breaks when both endpoints are inside highlighted code', () => {
  const source = '    if True:\n        pass\n    else:\n        pass';
  const markup = renderToStaticMarkup(
    <pre>
      <PrismCode language="python" code={source} />
    </pre>
  );
  const scroll = scroller(row('$owner', '$reply', markup));
  const code = scroll.querySelector('code')!;
  expect(code.querySelectorAll('.token.keyword').length).toBeGreaterThan(1);
  select(code.firstChild!, code.lastElementChild!.firstChild!);
  expect(readThreadSelection(scroll, roomId)?.text).toBe(source);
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

it.each([false, true])(
  'marks only the primary caption of a grouped send (primary: %s)',
  (primary) => {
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
      group: { anchor, caption: primary ? captioned : undefined, members: [anchor, captioned] },
      getSelectionSource: (event) => ({ roomId, threadId: '$owner', eventId: event.getId()! }),
      room,
      timelineSet: room.getUnfilteredTimelineSet(),
      template: {
        displayName: 'Reader',
        msgType: 'm.file',
        ts: 1,
        getContent: <T,>() => anchor.getContent() as T,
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
    const selection = readThreadSelection(container, roomId);
    if (primary)
      expect(selection).toMatchObject({
        target: { threadId: '$owner', eventId: '$captioned' },
        text: 'The orchard trail',
      });
    else expect(selection).toBeUndefined();
  }
);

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

it('keeps the settled quote across a streaming text replacement', async () => {
  const scroll = scroller(row('$owner', '$reply', 'First frame'));
  const onAsk = vi.fn();
  render(<ThreadSelectionAction scroller={scroll} room={room} onAsk={onAsk} />);
  const [body] = bodies(scroll);
  select(body!.firstChild!, body!.firstChild!);
  selectionChanged();
  await askButton();
  body!.textContent = 'Second frame';
  selectionChanged();
  await nextFrame();
  expect(document.getSelection()?.isCollapsed).toBe(true);
  expect(body!.textContent).toBe('Second frame');
  fireEvent.click(await askButton());
  expect(onAsk).toHaveBeenCalledExactlyOnceWith(
    { threadId: '$owner', eventId: '$reply' },
    'First frame'
  );
});

it('accepts a docked tap after the browser clears the selection before activation', async () => {
  const scroll = scroller(row('$owner', '$reply', 'Selected text'));
  const onAsk = vi.fn();
  render(<ThreadSelectionAction scroller={scroll} room={room} onAsk={onAsk} />);
  const text = bodies(scroll)[0]!.firstChild!;
  select(text, text);
  selectionChanged();
  const button = await askButton();
  fireEvent.pointerDown(button, { pointerType: 'touch' });
  document.getSelection()!.removeAllRanges();
  selectionChanged();
  fireEvent.pointerUp(button, { pointerType: 'touch' });
  fireEvent.click(button);
  expect(onAsk).toHaveBeenCalledExactlyOnceWith(
    { threadId: '$owner', eventId: '$reply' },
    'Selected text'
  );
});

it.each(['outside press', 'Escape', 'ArrowLeft', 'thread exit'])(
  'dismisses on %s',
  async (input) => {
    const scroll = scroller(row('$owner', '$reply', 'Selected text'));
    const { rerender } = render(
      <ThreadSelectionAction scroller={scroll} room={room} onAsk={vi.fn()} />
    );
    const text = bodies(scroll)[0]!.firstChild!;
    select(text, text);
    selectionChanged();
    await askButton();
    if (input === 'outside press') {
      fireEvent.pointerDown(document.body);
      (text as Text).appendData(' keeps streaming');
      selectionChanged();
    } else if (input === 'thread exit') rerender(<div />);
    else {
      fireEvent.keyDown(scroll, { key: input });
      if (input === 'ArrowLeft') {
        document.getSelection()!.collapse(text, 0);
        selectionChanged();
      }
    }
    await nextFrame();
    expect(screen.queryByRole('button', askName)).toBeNull();
  }
);

it('replaces the quote when a new selection settles', async () => {
  const scroll = scroller(
    row('$owner', '$before', 'Old text'),
    row('$owner', '$after', 'New text')
  );
  const [before, after] = bodies(scroll).map((body) => body.firstChild!);
  const onAsk = vi.fn();
  render(<ThreadSelectionAction scroller={scroll} room={room} onAsk={onAsk} />);
  select(before!, before!);
  selectionChanged();
  await askButton();
  select(after!, after!);
  selectionChanged();
  await nextFrame();
  fireEvent.click(await askButton());
  expect(onAsk).toHaveBeenCalledExactlyOnceWith(
    { threadId: '$owner', eventId: '$after' },
    'New text'
  );
});

it('stays dismissed after an inside click that keeps the selection and a streamed edit', async () => {
  const scroll = scroller(row('$owner', '$reply', 'Selected text'));
  render(<ThreadSelectionAction scroller={scroll} room={room} onAsk={vi.fn()} />);
  const text = bodies(scroll)[0]!.firstChild as Text;
  const timestamp = scroll.querySelector('header')!;
  select(text, text);
  const selection = document.getSelection()!;
  const range = selection.getRangeAt(0);
  selectionChanged();
  await askButton();

  fireEvent.pointerDown(timestamp, { pointerType: 'mouse', button: 0 });
  expect(screen.queryByRole('button', askName)).toBeNull();
  fireEvent.pointerUp(timestamp, { pointerType: 'mouse', button: 0 });
  await nextFrame();
  const actionAfterRelease = screen.queryByRole('button', askName);

  text.appendData(' keeps streaming');
  expect(selection.getRangeAt(0)).toBe(range);
  expect(selection.toString()).toBe('Selected text');
  selectionChanged();
  await nextFrame();
  expect(actionAfterRelease).toBeNull();
  expect(screen.queryByRole('button', askName)).toBeNull();
});

it('replaces the quote after a new mouse selection when WebKit reuses the Range', async () => {
  const scroll = scroller(
    row('$owner', '$before', 'Old text'),
    row('$owner', '$after', 'New text')
  );
  const [before, after] = bodies(scroll).map((body) => body.firstChild!);
  const onAsk = vi.fn();
  render(<ThreadSelectionAction scroller={scroll} room={room} onAsk={onAsk} />);
  select(before!, before!);
  const selection = document.getSelection()!;
  const range = selection.getRangeAt(0);
  selectionChanged();
  await askButton();

  fireEvent.pointerDown(after!.parentElement!, { pointerType: 'mouse', button: 0 });
  fireEvent(after!.parentElement!, new Event('selectstart', { bubbles: true, cancelable: true }));
  range.setStart(after!, 0);
  range.setEnd(after!, 'New text'.length);
  expect(selection.getRangeAt(0)).toBe(range);
  selectionChanged();
  fireEvent.pointerUp(after!.parentElement!, { pointerType: 'mouse', button: 0 });
  fireEvent.click(await askButton());
  expect(onAsk).toHaveBeenCalledExactlyOnceWith(
    { threadId: '$owner', eventId: '$after' },
    'New text'
  );
});

it('skips an unowned file name between a caption and a reply', () => {
  const scroll = scroller(
    row('$owner', '$caption', 'Potting notes', { field: 'caption' }),
    '<div data-find-searchable="body">garden-map.pdf</div>',
    row('$owner', '$reply', 'Use clay pots.')
  );
  select(
    scroll.querySelector('[data-find-searchable="caption"]')!.firstChild!,
    bodies(scroll)[1]!.firstChild!
  );
  expect(readThreadSelection(scroll, roomId)).toMatchObject({
    target: { threadId: '$owner', eventId: '$reply' },
    text: 'Potting notes\n\nUse clay pots.',
  });
});

const renderReply = (
  text: string,
  formattedBody?: string,
  { msgtype = 'm.text', edited = false } = {}
) => {
  const content = {
    msgtype,
    body: text,
    ...(formattedBody && { format: 'org.matrix.custom.html', formatted_body: formattedBody }),
  };
  return render(
    <MatrixClientProvider value={room.client}>
      <ClientConfigProvider value={{}}>
        <article
          data-selection-room={roomId}
          data-selection-thread="$owner"
          data-selection-event="$reply"
        >
          <RenderMessageContent
            displayName="Gardener"
            msgType={msgtype}
            ts={1}
            edited={edited}
            getContent={<T,>() => content as T}
            htmlReactParserOptions={getReactCustomHtmlParser(room.client, roomId, {
              linkifyOpts: {},
            })}
            linkifyOpts={{}}
          />
        </article>
      </ClientConfigProvider>
    </MatrixClientProvider>
  );
};

it('quotes the message when the selection ends in its edited label', () => {
  const { container } = renderReply('Water the fern.', undefined, { edited: true });
  const [body] = bodies(container);
  const label = screen.getByText('(edited)').firstChild!;
  select(body!.firstChild!, label);
  expect(readThreadSelection(container, roomId)?.text).toBe('Water the fern.');
});

it('quotes an emote without its sender prefix when the selection starts there', () => {
  const { container } = renderReply('waters the fern.', undefined, { msgtype: 'm.emote' });
  const [body] = bodies(container);
  select(screen.getByText('* Gardener').firstChild!, body!.lastChild!);
  expect(readThreadSelection(container, roomId)?.text).toBe('waters the fern.');
});

it('does not offer Ask for the edited label alone', async () => {
  const { container } = renderReply('Water the fern.', undefined, { edited: true });
  container.setAttribute('data-room-area', '');
  render(<ThreadSelectionAction scroller={container} room={room} onAsk={vi.fn()} />);
  const label = screen.getByText('(edited)').firstChild!;
  select(label, label);
  await act(async () => selectionChanged());
  await nextFrame();
  expect(readThreadSelection(container, roomId)).toBeUndefined();
  expect(screen.queryByRole('button', askName)).toBeNull();
});

it('still rejects an endpoint inside a spoiler', () => {
  const scroll = scroller(
    row(
      '$owner',
      '$reply',
      'Visible <span data-mx-spoiler aria-pressed="true"><span data-find-ignore>secret</span></span>'
    )
  );
  const [body] = bodies(scroll);
  select(body!.firstChild!, scroll.querySelector('[data-find-ignore]')!.firstChild!);
  expect(readThreadSelection(scroll, roomId)).toBeUndefined();
});

it('drops a code header when the selection starts in its label', () => {
  const scroll = scroller(
    row(
      '$owner',
      '$reply',
      '<pre><div data-find-ignore><span>JavaScript</span><button>Copy</button></div><code>fern();</code></pre>'
    )
  );
  select(screen.getByText('JavaScript').firstChild!, scroll.querySelector('code')!.firstChild!);
  expect(readThreadSelection(scroll, roomId)?.text).toBe('fern();');
  select(
    screen.getByRole('button', { name: 'Copy' }).firstChild!,
    scroll.querySelector('code')!.firstChild!
  );
  expect(readThreadSelection(scroll, roomId)).toBeUndefined();
});

it('still skips an entire body inside a find-ignored area', () => {
  const scroll = scroller(
    row('$owner', '$first', 'First'),
    `<div data-find-ignore>${row('$owner', '$ignored', 'Not quoted')}</div>`,
    row('$owner', '$last', 'Last')
  );
  const [first, , last] = bodies(scroll);
  select(first!.firstChild!, last!.lastChild!);
  expect(readThreadSelection(scroll, roomId)?.text).toBe('First\n\nLast');
});

it.each([
  ['adjacent lines', '\n'],
  ['a blank line between them', '\n\n'],
])('keeps the line breaks between plain-message links with %s', (_layout, separator) => {
  const first = 'https://example.org/fern';
  const second = 'https://example.org/moss';
  const text = `${first}${separator}${second}`;
  const { container } = renderReply(`  ${text}  `);
  const [body] = bodies(container);
  expect(screen.getAllByRole('link').map((link) => link.textContent)).toEqual([first, second]);
  document.getSelection()!.setBaseAndExtent(body!, 0, body!, body!.childNodes.length);
  expect(readThreadSelection(container, roomId)?.text).toBe(text);
});

it.each([
  ['inline', 'Use $x^2$ here.', 'x^2', 'Use $x^2$ here.'],
  ['display', '$$\\frac{a}{b}$$', '\\frac{a}{b}', '$\\frac{a}{b}$'],
])(
  'quotes rendered %s math as one TeX expression without changing the live DOM',
  (_mode, text, latex, quote) => {
    const { container } = renderReply(text);
    const [body] = bodies(container);
    const annotation = 'annotation[encoding="application/x-tex"]';
    expect(body!.querySelector(annotation)?.textContent).toBe(latex);
    const markup = body!.innerHTML;
    document.getSelection()!.setBaseAndExtent(body!, 0, body!, body!.childNodes.length);
    expect(readThreadSelection(container, roomId)?.text).toBe(quote);
    expect(body!.innerHTML).toBe(markup);
  }
);

const mathGlyph = (math: Element): Node =>
  math.querySelector('.katex-html .mord.mathnormal')!.firstChild!;

it.each([
  ['inside one formula', 'x', 'x', false, '$x^2$'],
  ['from prose into math', 'before', 'x', false, 'Use $x^2$'],
  ['from math into prose', 'y', 'after', false, '$y^3$ here.'],
  ['with a reversed drag', 'before', 'x', true, 'Use $x^2$'],
  ['across two formulas', 'x', 'y', false, '$x^2$ then $y^3$'],
] as const)('quotes whole formulas with endpoints %s', (_case, from, to, backwards, quote) => {
  const { container } = renderReply('Use $x^2$ then $y^3$ here.');
  const [body] = bodies(container);
  const [x, y] = body!.querySelectorAll('.katex');
  const points = {
    before: body!.firstChild!,
    x: mathGlyph(x!),
    y: mathGlyph(y!),
    after: body!.lastChild!,
  };
  const markup = body!.innerHTML;
  select(points[from], points[to], backwards);
  const selection = document.getSelection()!;
  const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
  expect(readThreadSelection(container, roomId)?.text).toBe(quote);
  expect(selection.anchorNode).toBe(anchorNode);
  expect(selection.anchorOffset).toBe(anchorOffset);
  expect(selection.focusNode).toBe(focusNode);
  expect(selection.focusOffset).toBe(focusOffset);
  expect(body!.innerHTML).toBe(markup);
});

it('quotes a display formula when both endpoints are in its rendered glyphs', () => {
  const { container } = renderReply('$$\\frac{a}{b}$$');
  const glyph = mathGlyph(container.querySelector('.katex-display')!);
  select(glyph, glyph);
  expect(readThreadSelection(container, roomId)?.text).toBe('$\\frac{a}{b}$');
});

it('does not offer Ask for a formula in an unrevealed spoiler', async () => {
  const { container } = renderReply(
    'Hidden formula',
    '<span data-mx-spoiler><span data-mx-maths="x^2">x^2</span></span>'
  );
  container.setAttribute('data-room-area', '');
  render(<ThreadSelectionAction scroller={container} room={room} onAsk={vi.fn()} />);
  const spoiler = container.querySelector('[data-mx-spoiler][aria-pressed="true"]')!;
  const glyph = mathGlyph(spoiler);
  select(glyph, glyph);
  await act(async () => selectionChanged());
  await nextFrame();
  expect(readThreadSelection(container, roomId)).toBeUndefined();
  expect(screen.queryByRole('button', askName)).toBeNull();
});

it('keeps HTML block whitespace and table cell separators out of quote lines', () => {
  const scroll = scroller(
    row(
      '$owner',
      '$reply',
      '<p>Plants <em>by</em>\n<strong>the window</strong><!-- hidden note --></p>\n  ' +
        '<table><tr><td><p>Fern</p></td>\n<td><p>12</p></td></tr></table>'
    )
  );
  select(
    scroll.querySelector('p')!.firstChild!,
    scroll.querySelector('td:last-child p')!.firstChild!
  );
  expect(readThreadSelection(scroll, roomId)?.text).toBe('Plants by the window\nFern | 12');
});

it('leaves the native selection and link alone until the docked action is pressed', async () => {
  const scroll = scroller(
    row('$owner', '$reply', '<a href="https://example.org">Selected text</a>')
  );
  const onAsk = vi.fn();
  render(<ThreadSelectionAction scroller={scroll} room={room} onAsk={onAsk} />);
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
    <ThreadSelectionAction scroller={scroll} room={room} onAsk={() => select(draft, draft)} />,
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
