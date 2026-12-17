// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { cleanup, fireEvent, render as renderDom, screen, waitFor } from '@testing-library/react';
import {
  EventStatus,
  MatrixClient,
  MatrixEvent,
  MemoryStore,
  Room,
  RoomEvent,
} from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { trackPendingThreadEvent } from '../../event-store/cache/pendingThreadEvents';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { readInteractiveQuestion } from '../../matrix/protocol/interactiveQuestion';
import { QuestionCard } from '../../messages/question/QuestionCard';
import { useShortcut } from '../../shortcuts/useShortcut';
import { ShortcutRoot } from './ShortcutRoot';

vi.mock('./ShortcutHelpDialog', () => ({ ShortcutHelpDialog: () => null }));
vi.mock('./ShortcutHints', () => ({ ShortcutHints: () => null, useShortcutHintHold: () => false }));
vi.mock('../../composer/voiceHoldShortcut', () => ({ useVoiceHoldShortcut: () => undefined }));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  Reflect.deleteProperty(document, 'elementFromPoint');
});

const VIEWER = '@reader:example.org';
const AGENT = '@mindroom_helper:example.org';
const ROOM = '!files:example.org';

class ThreadEnabledClient extends MatrixClient {
  constructor(fetchFn: typeof fetch) {
    super({
      baseUrl: 'https://example.org',
      userId: VIEWER,
      accessToken: 'test',
      store: new MemoryStore(),
      fetchFn,
    });
    this.clientOpts = { threadSupport: true };
  }
}

const text = (id: string, sender: string, body: string, ts: number, rootId?: string) =>
  new MatrixEvent({
    event_id: id,
    room_id: ROOM,
    sender,
    type: 'm.room.message',
    origin_server_ts: ts,
    content: {
      msgtype: 'm.text',
      body,
      ...(rootId && { 'm.relates_to': { rel_type: 'm.thread', event_id: rootId } }),
    },
  });

const questionEvent = (
  id: string,
  prompt: string,
  options: Record<string, string>,
  recommendedKey: string,
  rootId?: string
) => {
  const event = text(id, AGENT, prompt, 2, rootId);
  event.getContent()['io.mindroom.interactive'] = {
    question_text: prompt,
    options,
    recommended_key: recommendedKey,
  };
  return event;
};

const sourceId = (name: string) => `$${name.replaceAll(' ', '-')}`;

async function render(
  ui: ReactNode,
  fetchFn = vi.fn<typeof fetch>(),
  events = ['Green', 'Regular question', 'Orange'].map((name) =>
    text(sourceId(name), AGENT, name, 2)
  )
) {
  const mx = new ThreadEnabledClient(fetchFn);
  const room = new Room(ROOM, mx, VIEWER, {});
  mx.store.storeRoom(room);
  room.on(RoomEvent.LocalEchoUpdated, trackPendingThreadEvent);
  await room.addLiveEvents(events, { addToState: false });
  return {
    ...renderDom(ui, {
      wrapper: ({ children }) => <MatrixClientProvider value={mx}>{children}</MatrixClientProvider>,
    }),
    room,
  };
}

function Pane({
  covered,
  children,
  timelineChildren,
}: {
  covered?: boolean;
  children?: ReactNode;
  timelineChildren: ReactNode;
}) {
  return (
    <div data-conversation-pane={covered ? 'inactive' : 'active'}>
      <div>
        <div data-message-scrollport="" tabIndex={-1}>
          {timelineChildren}
        </div>
      </div>
      {children}
    </div>
  );
}

function Suggested({ name, choose }: { name: string; choose?: () => void }) {
  return (
    <section
      aria-label={name}
      data-question-answerable={sourceId(name)}
      data-question-room={ROOM}
      data-question-asked-at={2}
    >
      <button type="button" aria-pressed={false}>
        Other {name}
      </button>
      {choose && (
        <button type="button" aria-pressed={false} data-question-recommended="" onClick={choose}>
          {name}
        </button>
      )}
    </section>
  );
}

const enter = (init?: KeyboardEventInit) =>
  fireEvent.keyDown(document.activeElement!, {
    key: 'Enter',
    ctrlKey: true,
    cancelable: true,
    ...init,
  });

function mockReadingLayout() {
  vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(800);
  vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(600);
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    if (this.hasAttribute('data-message-scrollport')) return new DOMRect(0, 0, 500, 400);
    if (this.closest('[data-offscreen]')) return new DOMRect(0, 600, 100, 40);
    return new DOMRect(12, 40, 100, 40);
  });
  const hit = vi.fn<() => Element | null>();
  document.elementFromPoint = hit;
  return hit;
}

it.each([
  ['a room question', '$question', undefined, undefined, undefined],
  ['a thread reply', '$question', '$root', '$root', '$root'],
  ['a root answered in the room then opened as a thread', '$root', undefined, undefined, '$root'],
  ['a root answered in its thread then opened in the room', '$root', undefined, '$root', undefined],
] as const)(
  'disarms the shortcut for %s only after a numeric reply',
  async (_name, questionId, questionThread, answerThread, openThread) => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ event_id: '$reaction' }));
    const question = questionEvent(
      questionId,
      'Which file format?',
      { '📄': 'PDF', '📝': 'Text' },
      '📝',
      questionThread
    );
    const root = text('$root', VIEWER, 'Export the report', 1);
    const other = text('$other', VIEWER, 'A separate thread', 1);
    const view = (threadId: string | undefined) => (
      <>
        <ShortcutRoot />
        <Pane
          timelineChildren={
            <QuestionCard
              question={readInteractiveQuestion(question.getContent())!}
              mEvent={question}
              roomId={ROOM}
              threadId={threadId}
              recommendationShortcut
              showText
            />
          }
        >
          <div data-question-composer="idle">
            <div contentEditable data-slate-editor="true" role="textbox" />
          </div>
        </Pane>
      </>
    );
    const hit = mockReadingLayout();
    const { room, rerender } = await render(view(answerThread), fetchFn, [
      ...(questionThread ? [root] : []),
      other,
      question,
    ]);
    if (questionId === '$root') room.createThread('$root', question, [], false);
    await room.addLiveEvents(
      [
        text('$unrelated', VIEWER, '1', 3, questionThread ? undefined : '$other'),
        text('$message', VIEWER, '1 file please', 4, answerThread),
      ],
      { addToState: false }
    );
    const recommended = screen.getByRole('button', { name: /Text/ });
    const click = vi.spyOn(recommended, 'click').mockImplementation(() => undefined);
    const pdf = screen.getByRole('button', { name: 'PDF' });
    hit.mockReturnValue(recommended);
    pdf.focus();
    expect(enter()).toBe(false);
    expect(click).toHaveBeenCalledOnce();

    // A typed answer creates an echo before sync and leaves the composer empty.
    const answer = text('~answer', VIEWER, '  1  ', 5, answerThread);
    answer.setStatus(EventStatus.SENDING);
    answer.setTxnId('answer');
    room.addPendingEvent(answer, 'answer');
    expect(enter()).toBe(true);
    rerender(view(openThread));
    screen.getByRole('textbox').focus();
    expect(enter()).toBe(true);
    room.updatePendingEvent(answer, EventStatus.SENT, '$answer');
    await room.addLiveEvents(
      [new MatrixEvent({ ...answer.event, unsigned: { transaction_id: 'answer' } })],
      { addToState: false }
    );
    pdf.focus();
    expect(enter()).toBe(true);
    expect(enter({ ctrlKey: false })).toBe(true);
    expect(click).toHaveBeenCalledOnce();
    expect(fetchFn).not.toHaveBeenCalled();

    fireEvent.click(pdf);
    await waitFor(() => expect(fetchFn).toHaveBeenCalledOnce());
    expect(fetchFn.mock.calls[0]?.[1]).toMatchObject({ body: expect.stringContaining('📄') });
  }
);

it.each(['cached history', 'a detached page'])(
  'keeps a thread question from %s clickable without advertising a shortcut',
  async (history) => {
    const root = text('$root', VIEWER, 'Pick a color', 1);
    const question = questionEvent(
      '$question',
      'Which color?',
      { '🔴': 'Red', '🟢': 'Green' },
      '🟢',
      '$root'
    );
    const live = text(sourceId('Blue'), AGENT, 'Blue', 3, '$root');
    const choose = vi.fn();
    const hit = mockReadingLayout();
    const { room, container, rerender } = await render(null, undefined, [root, live]);
    const set = room.getThread('$root')!.getUnfilteredTimelineSet();
    if (history === 'a detached page') {
      const page = set.addTimeline();
      set.addEventsToTimeline([question], true, false, page);
      expect(set.getTimelineForEvent('$question')).toBe(page);
    } else {
      room.addKnownEvent(question);
      expect(room.findEventById('$question')).toBe(question);
      expect(set.getTimelineForEvent('$question')).toBeFalsy();
    }
    const send = vi.spyOn(room.client, 'sendEvent').mockResolvedValue({ event_id: '$reaction' });
    rerender(
      <>
        <ShortcutRoot />
        <Pane
          timelineChildren={
            <>
              <QuestionCard
                question={readInteractiveQuestion(question.getContent())!}
                mEvent={question}
                roomId={ROOM}
                threadId="$root"
                recommendationShortcut
                showText
              />
              <Suggested name="Blue" choose={choose} />
            </>
          }
        />
      </>
    );
    const green = screen.getByRole('button', { name: /Green/ });
    expect(green.textContent).toContain('Recommended');
    expect(green.hasAttribute('aria-keyshortcuts')).toBe(false);
    expect(green.querySelector('kbd')).toBeNull();
    const card = green.closest('section')!;
    expect(card.getAttribute('data-question-answerable')).toBe('$question');
    hit.mockReturnValue(screen.getByRole('button', { name: 'Blue' }));
    container.querySelector<HTMLElement>('[data-message-scrollport]')!.focus();
    expect(enter()).toBe(true);
    expect(choose).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();

    card.hidden = true;
    expect(enter()).toBe(false);
    expect(choose).toHaveBeenCalledOnce();
    card.hidden = false;
    fireEvent.click(green);
    await waitFor(() => expect(send).toHaveBeenCalledOnce());
  }
);

it.each(['Linux', 'MacIntel'])(
  'answers from an open thread’s auto-focused idle composer on %s',
  async (os) => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue(os);
    const hit = mockReadingLayout();
    const choose = vi.fn();
    const { container } = await render(
      <>
        <ShortcutRoot />
        <Pane timelineChildren={<Suggested name="Green" choose={choose} />}>
          <div data-question-composer="idle">
            <div contentEditable data-slate-editor="true" role="textbox" />
          </div>
        </Pane>
      </>
    );
    const composer = screen.getByRole('textbox');
    const chord = { metaKey: os === 'MacIntel', ctrlKey: os !== 'MacIntel' };
    hit.mockReturnValue(screen.getByText('Green'));
    composer.focus();
    expect(enter({ ...chord, repeat: true })).toBe(true);
    expect(enter({ ...chord, isComposing: true })).toBe(true);
    expect(enter({ ...chord, altKey: true })).toBe(true);
    expect(choose).not.toHaveBeenCalled();
    expect(enter(chord)).toBe(false);
    expect(choose).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(composer);

    composer.textContent = 'draft';
    expect(enter(chord)).toBe(true);
    composer.textContent = '';
    const root = composer.parentElement!;
    root.dataset.questionComposer = 'send';
    expect(enter(chord)).toBe(true);
    root.dataset.questionComposer = 'busy';
    container.querySelector<HTMLElement>('[data-message-scrollport]')!.focus();
    expect(enter(chord)).toBe(true); // Unfocused staged draft in this pane.
    screen.getByText('Other Green').focus();
    expect(enter(chord)).toBe(true); // Focusing an option does not bypass the draft guard.
    root.dataset.questionComposer = 'idle';
    expect(choose).toHaveBeenCalledOnce();
  }
);

it.each(['data-message-reading-row', 'data-thread-context-banner'])(
  'answers from %s but not from its nested controls',
  async (marker) => {
    const hit = mockReadingLayout();
    const choose = vi.fn();
    const { container } = await render(
      <>
        <ShortcutRoot />
        <Pane
          timelineChildren={
            <div {...{ [marker]: '' }} tabIndex={-1}>
              <span>Which color?</span>
              <button type="button">Message menu</button>
              <Suggested name="Green" choose={choose} />
            </div>
          }
        />
      </>
    );
    const surface = container.querySelector<HTMLElement>(`[${marker}]`)!;
    const menu = screen.getByText('Message menu');
    hit.mockReturnValue(screen.getByText('Green'));
    surface.focus();
    expect(enter()).toBe(false);
    surface.blur();
    // In WebKit the click can leave focus on body even though the pointer was on the reading surface.
    fireEvent.pointerDown(screen.getByText('Which color?'));
    expect(enter()).toBe(false);
    fireEvent.pointerDown(menu);
    expect(enter()).toBe(true);
    menu.focus();
    expect(enter()).toBe(true);
    surface.focus();
    expect(enter()).toBe(false); // A focus move from the focused control can establish reading intent.
    fireEvent.pointerDown(menu);
    expect(enter()).toBe(true); // The parent already had focus, so there is no focusin.
    fireEvent.pointerDown(surface);
    expect(enter()).toBe(false);
    expect(choose).toHaveBeenCalledTimes(4);
  }
);

it('uses the reading pane only, never another pane or a covered, ambiguous or offscreen question', async () => {
  const hit = mockReadingLayout();
  const first = vi.fn();
  const beside = vi.fn();
  const open = vi.fn(() => false);
  function Cards({
    multiple,
    covered,
    approval,
  }: {
    multiple?: boolean;
    covered?: boolean;
    approval?: boolean;
  }) {
    useShortcut(
      'openThreadBeside',
      () => document.activeElement?.textContent === 'Compact card' && open()
    );
    return (
      <>
        <ShortcutRoot />
        <Pane
          timelineChildren={
            <>
              <Suggested name="Green" choose={first} />
              {multiple && <Suggested name="Regular question" />}
            </>
          }
        >
          {approval && (
            <div data-approvals-bar="">
              <button type="button">Review approval</button>
            </div>
          )}
        </Pane>
        <Pane covered={covered} timelineChildren={<Suggested name="Orange" choose={beside} />} />
        <button type="button">Compact card</button>
      </>
    );
  }
  const { container, rerender } = await render(<Cards />);
  const viewport = (n: number) =>
    container.querySelectorAll<HTMLElement>('[data-message-scrollport]')[n]!;
  const green = screen.getByText('Green');
  // Leave the chord to Open beside on a Compact card; the following presses see it decline.
  screen.getByText('Compact card').focus();
  open.mockReturnValueOnce(true);
  expect(enter()).toBe(false);
  expect(open).toHaveBeenCalledOnce();
  expect(enter()).toBe(true);
  expect(first).not.toHaveBeenCalled();
  expect(beside).not.toHaveBeenCalled();

  hit.mockReturnValue(green);
  viewport(0).focus();
  expect(enter()).toBe(false);
  expect(first).toHaveBeenCalledOnce();
  viewport(1).focus();
  expect(enter()).toBe(true); // Hit-testing sees the wrong pane, with no fallback to Green.
  hit.mockReturnValue(screen.getByText('Orange'));
  viewport(1).blur();
  expect(enter()).toBe(false); // Body borrows the last used pane, not the first pane in DOM order.
  expect(beside).toHaveBeenCalledOnce();
  fireEvent.pointerDown(screen.getByText('Compact card'));
  expect(enter()).toBe(true); // Outside clicks on WebKit do not borrow the last pane.

  rerender(<Cards approval />);
  viewport(0).focus();
  expect(enter()).toBe(true);
  screen.getByText('Review approval').focus();
  expect(enter()).toBe(true);
  rerender(<Cards multiple covered />);
  viewport(1).focus();
  expect(enter()).toBe(true);
  viewport(0).focus();
  hit.mockReturnValue(green);
  expect(enter()).toBe(true); // Even a question with no recommendation makes a choice ambiguous.
  screen.getByText('Other Green').focus();
  expect(enter()).toBe(false);
  expect(first).toHaveBeenCalledTimes(2);

  const recommendation = green.closest('button')!;
  recommendation.disabled = true;
  expect(enter()).toBe(true);
  recommendation.disabled = false;
  green.closest('section')!.setAttribute('data-offscreen', '');
  expect(enter()).toBe(true);
  const dialog = renderDom(<div role="dialog" />);
  green.closest('section')!.removeAttribute('data-offscreen');
  expect(enter()).toBe(true);
  dialog.unmount();
  expect(first).toHaveBeenCalledTimes(2);
  expect(beside).toHaveBeenCalledOnce();
});
