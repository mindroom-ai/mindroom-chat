// @vitest-environment jsdom
import { useCallback, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MatrixEvent, type MatrixClient } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { AutocompleteMenu } from '../../editor/autocomplete/AutocompleteMenu';
import { MessageBase } from '../../messages/layout/layout';
import { useRoomEscapeReadReceipts } from '../../room/useRoomEscapeReadReceipts';
import { ShortcutRoot } from '../../shell/shortcuts/ShortcutRoot';
import { runFindTarget } from '../../shortcuts/findTarget';
import { useShortcut } from '../../shortcuts/useShortcut';
import { useTimelineFind } from './useTimelineFind';

const { markMainTimelineAsRead, roomClient } = vi.hoisted(() => ({
  markMainTimelineAsRead: vi.fn(),
  roomClient: { getUserId: () => '@viewer:example.org' },
}));
vi.mock('../../matrix/hooks/useMatrixClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../matrix/hooks/useMatrixClient')>()),
  useMatrixClient: () => roomClient,
}));
vi.mock('../../notifications/readReceipts', () => ({
  markMainTimelineAsRead,
  markThreadAsRead: vi.fn(),
}));
vi.mock('../../shell/shortcuts/ShortcutHelpDialog', () => ({ ShortcutHelpDialog: () => null }));
vi.mock('../../shell/shortcuts/ShortcutHints', () => ({
  ShortcutHints: () => null,
  useShortcutHintHold: () => false,
}));
vi.mock('../../composer/voiceHoldShortcut', () => ({ useVoiceHoldShortcut: () => undefined }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const event = (id: string, body = 'needle needle') =>
  new MatrixEvent({
    event_id: id,
    type: 'm.room.message',
    content: { body, msgtype: 'm.text' },
  });
const newer = event('$new');
const older = event('$old');
const mx = roomClient as unknown as MatrixClient;

function Harness({
  events,
  makeEntries,
  scopeKey = 'thread',
  older: pagination,
  scrollToEvent,
  onRevealEvent,
  encrypted = false,
  client = mx,
  covered = false,
  passiveHighlightTerms,
  children,
  timelineChildren,
}: {
  events: MatrixEvent[];
  makeEntries?: Parameters<typeof useTimelineFind>[0]['makeEntries'];
  scopeKey?: string;
  older?: Parameters<typeof useTimelineFind>[0]['older'];
  scrollToEvent: (id: string) => boolean;
  onRevealEvent?: (id: string) => void;
  encrypted?: boolean;
  client?: MatrixClient;
  covered?: boolean;
  passiveHighlightTerms?: readonly string[];
  children?: ReactNode;
  timelineChildren?: ReactNode;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const makeEventEntries = useCallback(() => events.map((item) => ({ event: item })), [events]);
  const find = useTimelineFind({
    scopeKey,
    findEnabled: !covered,
    passiveHighlightTerms,
    scrollRef,
    makeEntries: makeEntries ?? makeEventEntries,
    events,
    timelineSetFor: () => undefined,
    mx: client,
    encrypted,
    scrollToEvent,
    onRevealEvent,
    older: pagination,
  });
  return (
    <div ref={find.containerRef} inert={covered}>
      <div ref={scrollRef} tabIndex={-1} data-reading-viewport>
        {timelineChildren}
        {events.map((item) => (
          <div key={item.getId()} data-message-id={item.getId()}>
            <span data-find-searchable="body">{item.getContent().body}</span>
          </div>
        ))}
        <button type="button">Focus origin</button>
      </div>
      {find.open && (
        <input
          aria-label="Find"
          ref={find.bar.inputRef}
          value={find.bar.query}
          onChange={(e) => find.bar.onQueryChange(e.currentTarget.value)}
        />
      )}
      {children}
      <output>
        {find.bar.activeIndex + 1}/{find.bar.matchCount}
      </output>
    </div>
  );
}

const search = (query = 'needle') => {
  act(() => {
    expect(runFindTarget('open')).toBe(true);
  });
  fireEvent.change(screen.getByRole('textbox', { name: 'Find' }), { target: { value: query } });
};

it('updates matches while typing without preparing the entries again', () => {
  const events = [event('$letters', 'abc ab a')];
  const makeEntries = vi.fn(() => events.map((item) => ({ event: item })));
  render(<Harness events={events} makeEntries={makeEntries} scrollToEvent={() => true} />);
  search('a');
  const input = screen.getByRole('textbox', { name: 'Find' });
  expect(screen.getByRole('status').textContent).toBe('3/3');
  fireEvent.change(input, { target: { value: 'ab' } });
  expect(screen.getByRole('status').textContent).toBe('2/2');
  fireEvent.change(input, { target: { value: 'abc' } });
  expect(screen.getByRole('status').textContent).toBe('1/1');
  expect(makeEntries).toHaveBeenCalledOnce();
});

it('reveals, wraps, and retains the exact active occurrence after a prepend without a new jump', async () => {
  const calls: string[] = [];
  const props: ComponentProps<typeof Harness> = {
    events: [newer],
    scrollToEvent: vi.fn((id) => {
      calls.push(`scroll ${id}`);
      return true;
    }),
    onRevealEvent: vi.fn((id) => calls.push(`reveal ${id}`)),
  };
  const view = render(<Harness {...props} />);
  search();
  await waitFor(() => expect(screen.getByText('2/2')).toBeDefined());
  expect(calls).toEqual(['reveal $new', 'scroll $new']);
  act(() => {
    expect(runFindTarget('next')).toBe(true);
  });
  expect(screen.getByText('1/2')).toBeDefined();
  view.rerender(<Harness {...props} events={[older, newer]} />);
  expect(screen.getByText('3/4')).toBeDefined();
  expect(props.scrollToEvent).toHaveBeenCalledTimes(2);
  view.unmount();
});

it('selects the draft on reopening, consumes Escape before read handlers and restores focus', () => {
  const view = render(<Harness events={[newer]} scrollToEvent={() => true} />);
  const origin = screen.getByRole('button');
  origin.focus();
  search();
  act(() => {
    runFindTarget('open');
  });
  const input = screen.getByRole<HTMLInputElement>('textbox');
  expect(input.selectionStart).toBe(0);
  expect(input.selectionEnd).toBe(6);
  const dialog = render(<div role="dialog" />);
  expect(fireEvent.keyDown(input, { key: 'Escape' })).toBe(true);
  origin.focus();
  expect(fireEvent.keyDown(origin, { key: 'Escape' })).toBe(true);
  expect(screen.getByRole('textbox', { name: 'Find' })).toBe(input);
  dialog.unmount();
  const read = vi.fn();
  const handleRead = () => read();
  window.addEventListener('keydown', handleRead);
  try {
    expect(fireEvent.keyDown(origin, { key: 'Escape' })).toBe(false);
    expect(read).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(origin);
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(view.container.querySelector('[data-find-active-row]')).toBeNull();
  } finally {
    window.removeEventListener('keydown', handleRead);
    view.unmount();
  }
});

it('drops a covered room as a Cmd+F target and clears its active row before uncovering', async () => {
  const props = { events: [newer], scrollToEvent: () => true };
  const view = render(<Harness {...props} />);
  search();
  await waitFor(() =>
    expect(view.container.querySelector('[data-find-active-row]')).not.toBeNull()
  );
  view.rerender(<Harness {...props} covered />);
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(view.container.querySelector('[data-find-active-row]')).toBeNull();
  expect(runFindTarget('open')).toBe(false);
  view.rerender(<Harness {...props} />);
  expect(screen.queryByRole('textbox')).toBeNull();
  act(() => {
    expect(runFindTarget('open')).toBe(true);
  });
  expect(screen.getByRole<HTMLInputElement>('textbox').value).toBe('');
});

it('reveals the remaining match when an edit or redaction removes the active match', () => {
  const scrollToEvent = vi.fn(() => true);
  const first = event('$first', 'needle');
  const last = event('$last', 'needle');
  const view = render(<Harness events={[first, last]} scrollToEvent={scrollToEvent} />);
  search();
  expect(screen.getByText('2/2')).toBeDefined();
  expect(scrollToEvent).toHaveBeenLastCalledWith('$last');

  const edited = event('$last', 'updated text');
  view.rerender(<Harness events={[first, edited]} scrollToEvent={scrollToEvent} />);
  expect(screen.getByText('1/1')).toBeDefined();
  expect(scrollToEvent).toHaveBeenLastCalledWith('$first');

  vi.spyOn(first, 'isRedacted').mockReturnValue(true);
  view.rerender(<Harness events={[first, last]} scrollToEvent={scrollToEvent} />);
  expect(screen.getByText('1/1')).toBeDefined();
  expect(scrollToEvent).toHaveBeenLastCalledWith('$last');
});

it('does not page for an empty draft, and stops after a single no-progress thread page', async () => {
  const load = vi.fn(async () => {
    await Promise.resolve();
  });
  const view = render(
    <Harness
      events={[newer]}
      scrollToEvent={() => true}
      older={{ auto: true, hasMore: true, cursor: 'stuck', count: 1, load }}
    />
  );
  search('missing');
  await waitFor(() => expect(load).toHaveBeenCalledTimes(1));
  await new Promise<void>((resolve) => window.setTimeout(resolve, 180));
  expect(load).toHaveBeenCalledTimes(1);
  view.rerender(<Harness events={[newer]} scopeKey="other" scrollToEvent={() => true} />);
  expect(screen.queryByRole('textbox')).toBeNull();
  view.unmount();
});

it('re-indexes when an offscreen encrypted event gains plaintext', async () => {
  const encrypted = event('$encrypted');
  let decrypted = false;
  vi.spyOn(encrypted, 'getType').mockImplementation(() =>
    decrypted ? 'm.room.message' : 'm.room.encrypted'
  );
  vi.spyOn(encrypted, 'shouldAttemptDecryption').mockImplementation(() => !decrypted);
  vi.spyOn(encrypted, 'getClearContent').mockImplementation(() =>
    decrypted ? encrypted.getContent() : null
  );
  const decryptEventIfNeeded = vi.fn(async () => {
    await Promise.resolve();
    decrypted = true;
  });
  const view = render(
    <Harness
      events={[encrypted]}
      client={{ ...roomClient, decryptEventIfNeeded } as unknown as MatrixClient}
      encrypted
      scrollToEvent={() => true}
    />
  );
  search();
  await waitFor(() => expect(screen.getByText('2/2')).toBeDefined());
  expect(decryptEventIfNeeded).toHaveBeenCalledExactlyOnceWith(encrypted);
  view.unmount();
});

it('does not start a second decryption batch if Escape closed Find during the first', async () => {
  const events = Array.from({ length: 13 }, (_, i) => event(`$encrypted${i}`));
  for (const item of events) {
    vi.spyOn(item, 'getType').mockReturnValue('m.room.encrypted');
    vi.spyOn(item, 'shouldAttemptDecryption').mockReturnValue(true);
  }
  let finish!: () => void;
  const running = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const decryptEventIfNeeded = vi.fn(() => running);
  const view = render(
    <Harness
      events={events}
      client={{ ...roomClient, decryptEventIfNeeded } as unknown as MatrixClient}
      encrypted
      scrollToEvent={() => true}
    />
  );
  search();
  await waitFor(() => expect(decryptEventIfNeeded).toHaveBeenCalledTimes(12));
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });
  await act(async () => {
    finish();
    await new Promise<void>((resolve) => window.setTimeout(resolve, 20));
  });
  expect(decryptEventIfNeeded).toHaveBeenCalledTimes(12);
  view.unmount();
});

function ComposerWithReadReceipts() {
  const composer = useRef<HTMLInputElement>(null);
  useRoomEscapeReadReceipts({ roomId: '!room:example.org', hideActivity: false });
  useShortcut('focusComposer', () => {
    composer.current?.focus();
    return true;
  });
  return <input ref={composer} aria-label="Composer" />;
}

it('focuses the composer and marks the room read on Escape unless Find consumes it', () => {
  markMainTimelineAsRead.mockClear();
  render(
    <>
      <ShortcutRoot />
      <Harness events={[newer]} scrollToEvent={() => true}>
        <ComposerWithReadReceipts />
      </Harness>
    </>
  );
  const origin = screen.getByRole('button', { name: 'Focus origin' });
  origin.focus();
  expect(fireEvent.keyDown(origin, { key: 'Escape' })).toBe(false);
  expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Composer' }));
  expect(markMainTimelineAsRead).toHaveBeenCalledExactlyOnceWith(
    roomClient,
    '!room:example.org',
    false
  );

  markMainTimelineAsRead.mockClear();
  origin.focus();
  search();
  expect(fireEvent.keyDown(screen.getByRole('textbox', { name: 'Find' }), { key: 'Escape' })).toBe(
    false
  );
  expect(screen.queryByRole('textbox', { name: 'Find' })).toBeNull();
  expect(document.activeElement).toBe(origin);
  expect(markMainTimelineAsRead).not.toHaveBeenCalled();
});

function MentionComposer() {
  const [showSuggestions, setShowSuggestions] = useState(false);
  return (
    <>
      <div
        role="textbox"
        aria-label="Composer"
        tabIndex={0}
        contentEditable
        ref={(node) => {
          // jsdom does not implement isContentEditable.
          if (node) Object.defineProperty(node, 'isContentEditable', { value: true });
        }}
        onInput={(e) => setShowSuggestions(e.currentTarget.textContent === '@')}
      />
      {showSuggestions && (
        <AutocompleteMenu headerContent="Mentions" requestClose={() => setShowSuggestions(false)}>
          <button
            type="button"
            role="option"
            aria-selected="false"
            ref={(node) => {
              // The real focus trap requires a laid-out, tabbable option.
              if (node)
                Object.defineProperty(node, 'getClientRects', {
                  value: () => [new DOMRect(0, 0, 20, 20)],
                });
            }}
          >
            Alice
          </button>
        </AutocompleteMenu>
      )}
    </>
  );
}

it('dismisses composer autocomplete before Find even when Find was opened first', async () => {
  render(
    <Harness events={[newer]} scrollToEvent={() => true}>
      <MentionComposer />
    </Harness>
  );
  search();
  const composer = screen.getByRole('textbox', { name: 'Composer' });
  composer.focus();
  composer.textContent = '@';
  fireEvent.input(composer);
  expect(screen.getByRole('listbox')).toBeDefined();
  const windowEscape = vi.fn();
  window.addEventListener('keydown', windowEscape);
  try {
    fireEvent.keyDown(composer, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
    expect(screen.getByRole('textbox', { name: 'Find' })).toBeDefined();
    fireEvent.keyDown(composer, { key: 'Escape' });
    expect(screen.queryByRole('textbox', { name: 'Find' })).toBeNull();
    expect(windowEscape).not.toHaveBeenCalled();
  } finally {
    window.removeEventListener('keydown', windowEscape);
  }
});

it('keeps pane highlights until replacements are ready on query and navigation updates', async () => {
  const registry = new Map<string, Set<Range>>();
  vi.stubGlobal('CSS', { highlights: registry });
  vi.stubGlobal('Highlight', class extends Set<Range> {});
  render(<Harness events={[newer]} scrollToEvent={() => true} />);
  const all = () => registry.get('mindroom-find');
  const active = () => registry.get('mindroom-find-active');
  search();
  await waitFor(() => expect(all()?.size).toBe(2));
  const old = all();
  const input = screen.getByRole('textbox', { name: 'Find' });
  fireEvent.change(input, { target: { value: 'need' } });
  expect(all()).toBe(old);
  await waitFor(() => expect([...(all() ?? [])].map(String)).toEqual(['need', 'need']));
  const previous = active();
  act(() => {
    runFindTarget('next');
  });
  expect(active()).toBe(previous);
  await waitFor(() => expect(active()).not.toBe(previous));
  fireEvent.keyDown(input, { key: 'Escape' });
  expect(registry.size).toBe(0);
});

it('updates passive highlights as rows mount and clears them without navigating or opening Find', async () => {
  const registry = new Map<string, Set<Range>>();
  vi.stubGlobal('CSS', { highlights: registry });
  vi.stubGlobal('Highlight', class extends Set<Range> {});
  const props = {
    passiveHighlightTerms: ['needle', 'post'],
    scrollToEvent: vi.fn(() => true),
    onRevealEvent: vi.fn(),
  };
  const all = () => [...(registry.get('mindroom-find') ?? [])].map(String);
  const { rerender, unmount } = render(<Harness {...props} events={[newer]} />);
  await waitFor(() => expect(all()).toEqual(['needle', 'needle']));
  rerender(<Harness {...props} events={[newer, event('$post', 'Post')]} />);
  await waitFor(() => expect(all()).toEqual(['needle', 'needle', 'Post']));
  expect(registry.has('mindroom-find-active')).toBe(false);
  expect(screen.queryByRole('textbox', { name: 'Find' })).toBeNull();
  expect(props.scrollToEvent).not.toHaveBeenCalled();
  expect(props.onRevealEvent).not.toHaveBeenCalled();
  rerender(<Harness {...props} passiveHighlightTerms={[]} events={[newer]} />);
  expect(registry.size).toBe(0);
  rerender(<Harness {...props} events={[newer]} />);
  await waitFor(() => expect(all()).toHaveLength(2));
  unmount();
  expect(registry.size).toBe(0);
});

function Suggested({ name, choose }: { name: string; choose?: () => void }) {
  return (
    <section aria-label={name} data-question-answerable="">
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
    if (this.hasAttribute('data-reading-viewport')) return new DOMRect(0, 0, 500, 400);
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

it.each(['Linux', 'MacIntel'])(
  'answers from an open thread’s auto-focused idle composer on %s',
  (os) => {
    const platform = vi.spyOn(navigator, 'platform', 'get').mockReturnValue(os);
    const { hit, restore } = mockReadingLayout();
    const choose = vi.fn();
    const { container } = render(
      <>
        <ShortcutRoot />
        <Harness
          events={[]}
          scrollToEvent={() => true}
          timelineChildren={<Suggested name="Green" choose={choose} />}
        >
          <div data-question-composer="idle">
            <div contentEditable data-slate-editor="true" role="textbox" />
          </div>
        </Harness>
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
      container.querySelector<HTMLElement>('[data-reading-viewport]')!.focus();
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
      <Harness
        events={[]}
        scrollToEvent={() => true}
        timelineChildren={
          <MessageBase data-message-reading-row="" tabIndex={0}>
            <span>Which color?</span>
            <button type="button">Message menu</button>
            <Suggested name="Green" choose={choose} />
          </MessageBase>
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
        <Harness
          events={[]}
          scrollToEvent={() => true}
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
        </Harness>
        <Harness
          events={[]}
          covered={covered}
          scrollToEvent={() => true}
          timelineChildren={<Suggested name="Orange" choose={beside} />}
        />
        <button type="button">Compact card</button>
      </>
    );
  }
  const { container, rerender } = render(<Cards />);
  const viewport = (n: number) =>
    container.querySelectorAll<HTMLElement>('[data-reading-viewport]')[n]!;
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
