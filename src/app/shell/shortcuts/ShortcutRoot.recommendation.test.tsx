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
import { QuestionCard } from '../../messages/question/QuestionCard';
import { useShortcut } from '../../shortcuts/useShortcut';
import { ShortcutRoot } from './ShortcutRoot';

vi.mock('./ShortcutHelpDialog', () => ({ ShortcutHelpDialog: () => null }));
vi.mock('./ShortcutHints', () => ({ ShortcutHints: () => null, useShortcutHintHold: () => false }));
vi.mock('../../composer/voiceHoldShortcut', () => ({ useVoiceHoldShortcut: () => undefined }));
afterEach(cleanup);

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

function render(ui: ReactNode, fetchFn = vi.fn<typeof fetch>()) {
  const mx = new ThreadEnabledClient(fetchFn);
  const room = new Room(ROOM, mx, VIEWER, {});
  mx.store.storeRoom(room);
  room.on(RoomEvent.LocalEchoUpdated, trackPendingThreadEvent);
  return {
    ...renderDom(ui, {
      wrapper: ({ children }) => <MatrixClientProvider value={mx}>{children}</MatrixClientProvider>,
    }),
    room,
  };
}

function Pane({
  covered,
  threadId,
  children,
  timelineChildren,
}: {
  covered?: boolean;
  threadId?: string;
  children?: ReactNode;
  timelineChildren: ReactNode;
}) {
  return (
    <div
      data-conversation-pane={covered ? 'inactive' : 'active'}
      data-conversation-thread={threadId}
    >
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
    <section aria-label={name} data-question-answerable={2} data-question-room={ROOM}>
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
  const width = vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(800);
  const height = vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(600);
  const rects = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: Element
  ) {
    if (this.hasAttribute('data-message-scrollport')) return new DOMRect(0, 0, 500, 400);
    if (this.closest('[data-offscreen]')) return new DOMRect(0, 600, 100, 40);
    return new DOMRect(12, 40, 100, 40);
  });
  const hit = vi.fn<() => Element | null>();
  document.elementFromPoint = hit;
  return {
    hit,
    restore: () => {
      [width, height, rects].forEach((mock) => mock.mockRestore());
      Reflect.deleteProperty(document, 'elementFromPoint');
    },
  };
}

it.each(['room', 'thread', 'thread root', 'room root'])(
  'does not answer a %s question by shortcut after a typed reply',
  async (scope) => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ event_id: '$reaction' }));
    const threadId = scope.startsWith('thread') ? '$root' : undefined;
    const questionIsRoot = scope.endsWith('root');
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
    const root = text('$root', VIEWER, 'Export the report', 1);
    const question = text(
      questionIsRoot ? '$root' : '$question',
      AGENT,
      'Which file format?',
      2,
      questionIsRoot ? undefined : threadId
    );
    const { hit, restore } = mockReadingLayout();
    const { room } = render(
      <>
        <ShortcutRoot />
        <Pane
          threadId={threadId}
          timelineChildren={
            <QuestionCard
              question={{
                text: 'Which file format?',
                options: [
                  { key: '📄', label: 'PDF' },
                  { key: '📝', label: 'Text' },
                ],
                recommendedKey: '📝',
              }}
              mEvent={question}
              roomId={ROOM}
              threadId={questionIsRoot ? '$root' : threadId}
              showText
            />
          }
        >
          <div data-question-composer="idle">
            <div contentEditable data-slate-editor="true" role="textbox" />
          </div>
        </Pane>
      </>,
      fetchFn
    );
    try {
      await room.addLiveEvents(questionIsRoot ? [question] : [root, question], {
        addToState: false,
      });
      if (questionIsRoot) room.createThread('$root', question, [], false);
      // Sending "1" creates a local echo before sync, then clears the composer. No reaction arrives.
      const answer = text('~answer', VIEWER, '1', 3, threadId);
      answer.setStatus(EventStatus.SENDING);
      answer.setTxnId('answer');
      room.addPendingEvent(answer, 'answer');
      const recommended = screen.getByRole('button', { name: /Text/ });
      hit.mockReturnValue(recommended);
      screen.getByRole('textbox').focus();
      expect(enter()).toBe(true);
      room.updatePendingEvent(answer, EventStatus.SENT, '$answer');
      await room.addLiveEvents(
        [new MatrixEvent({ ...answer.event, unsigned: { transaction_id: 'answer' } })],
        { addToState: false }
      );
      const pdf = screen.getByRole('button', { name: 'PDF' });
      pdf.focus();
      expect(enter()).toBe(true);
      expect(fetchFn).not.toHaveBeenCalled();

      fireEvent.click(pdf);
      await waitFor(() => expect(fetchFn).toHaveBeenCalledOnce());
      expect(fetchFn.mock.calls[0]?.[1]).toMatchObject({ body: expect.stringContaining('📄') });
    } finally {
      restore();
    }
  }
);

it.each(['Linux', 'MacIntel'])(
  'answers from an open thread’s auto-focused idle composer on %s',
  (os) => {
    const platform = vi.spyOn(navigator, 'platform', 'get').mockReturnValue(os);
    const { hit, restore } = mockReadingLayout();
    const choose = vi.fn();
    const { container } = render(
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
    try {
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
      root.dataset.questionComposer = 'idle';
      expect(choose).toHaveBeenCalledOnce();
    } finally {
      restore();
      platform.mockRestore();
    }
  }
);

it('answers while reading a message row, but not from its nested controls', () => {
  const { hit, restore } = mockReadingLayout();
  const choose = vi.fn();
  const { container } = render(
    <>
      <ShortcutRoot />
      <Pane
        timelineChildren={
          <div data-message-reading-row="" tabIndex={-1}>
            <span>Which color?</span>
            <button type="button">Message menu</button>
            <Suggested name="Green" choose={choose} />
          </div>
        }
      />
    </>
  );
  const row = container.querySelector<HTMLElement>('[data-message-reading-row]')!;
  const menu = screen.getByText('Message menu');
  try {
    hit.mockReturnValue(screen.getByText('Green'));
    row.focus();
    expect(enter()).toBe(false);
    row.blur();
    // In WebKit the click can leave focus on body even though the pointer was in the row.
    fireEvent.pointerDown(screen.getByText('Which color?'));
    expect(enter()).toBe(false);
    fireEvent.pointerDown(menu);
    expect(enter()).toBe(true);
    menu.focus();
    expect(enter()).toBe(true);
    expect(choose).toHaveBeenCalledTimes(2);
  } finally {
    restore();
  }
});

it('uses the reading pane only, never another pane or a covered, ambiguous or offscreen question', () => {
  const { hit, restore } = mockReadingLayout();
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
  const { container, rerender } = render(<Cards />);
  const viewport = (n: number) =>
    container.querySelectorAll<HTMLElement>('[data-message-scrollport]')[n]!;
  const green = screen.getByText('Green');
  // Leave the chord to Open beside on a Compact card; the following presses see it decline.
  try {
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
    const dialog = render(<div role="dialog" />);
    green.closest('section')!.removeAttribute('data-offscreen');
    expect(enter()).toBe(true);
    dialog.unmount();
    expect(first).toHaveBeenCalledTimes(2);
    expect(beside).toHaveBeenCalledOnce();
  } finally {
    restore();
  }
});
