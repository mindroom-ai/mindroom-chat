// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ClientEvent, EventStatus } from 'matrix-js-sdk';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { use, useLayoutEffect, useState, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as roomServer from '../computer/useRoomMindroomServer';
import { LONG_PRESS_MS, SELECTION_HOLD_MS } from '../lib/hooks/useLongPress';
import * as dom from '../lib/dom';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { MessageLayout } from '../preferences/settings';
import { TimelineDisclosure } from '../timeline/TimelineDisclosure';
import { timelineFindEntries } from '../timeline/find/timelineFindEntries';
import { buildTimelineFindIndex } from '../timeline/find/timelineFindIndex';
import { collectPaneFindRanges } from '../timeline/find/timelineFindHighlights';
import { agentId, makeUiEvent, makeUiRoom, viewerId } from '../ui-actions/testUtils';
import { importBeforeTests } from '../../test/utils/importBeforeTests';
import { makeEditDraft } from './edit/test-utils/editDraft';
import { MessageInlineCanvasContext } from './hoverToolbarPlacement';
import { AvatarColumn, BubbleContent } from './layout/layout.css';
import * as readingLayout from './layout/usePhoneReadingLayout';
import { matrixRoute } from './reminders/__tests__/fixtures';
import { useRemindersTransports } from './reminders/useRemindersTransport';
import type { MessageProps } from './Message';
import { MessageToolbarQuickReactionStrip, MessageToolbarSeparator } from './styles.css';

vi.unmock('../ui/glass/GlassPrimitives');
vi.mock('./edit/MessageEditor', () => ({
  MessageEditor: () => <input aria-label="Edit Message" />,
}));
vi.mock('./reminders/useRemindersTransport', () => ({
  useRemindersTransports: vi.fn().mockReturnValue({ candidates: [], discoveryPending: false }),
}));

vi.mock('react-i18next', async (importOriginal) => {
  const { translateFromEn } = await import('../../test/utils/i18n');
  return {
    ...(await importOriginal<typeof import('react-i18next')>()),
    useTranslation: () => ({ t: translateFromEn, i18n: { language: 'en' } }),
  };
});
vi.mock('../matrix/hooks/useMediaAuthentication', () => ({
  useMediaAuthentication: () => false,
}));
vi.mock('../event-store/threads/useThreadPinning', () => ({
  useThreadPinning: () => ({ canPin: false, setPinned: vi.fn(), updating: false }),
}));
vi.mock('../bug-reports/MessageBugReportItem', () => ({
  MessageBugReportItem: () => null,
  useCanReportMessageBug: () => false,
}));
vi.mock('../avatars/UserAvatar', () => ({ UserAvatar: () => null }));
vi.mock('../emoji/board/LazyEmojiBoard', () => ({
  EmojiBoard: ({
    recordUsage,
    onTextReaction,
  }: {
    recordUsage: boolean;
    onTextReaction: (text: string) => void;
  }) => (
    <button
      type="button"
      data-record-usage={recordUsage}
      onClick={() => onTextReaction('free text')}
    >
      Emoji board
    </button>
  ),
}));

const loadMessage = async () => (await import('./Message')).Message;
importBeforeTests(loadMessage);

function RegisteredCanvas() {
  const register = use(MessageInlineCanvasContext);
  useLayoutEffect(() => {
    register?.((count) => count + 1);
    return () => register?.((count) => count - 1);
  }, [register]);
  return <button type="button">Open canvas</button>;
}

const mountMessage = async (
  withCanvas = false,
  onKeyDown?: MessageProps['onKeyDown'],
  reactions?: ReactNode,
  appearance?: Partial<
    Pick<
      MessageProps,
      | 'collapse'
      | 'embedded'
      | 'historicalActivity'
      | 'groupedEventIds'
      | 'messageLayout'
      | 'canDelete'
      | 'firstAttachmentName'
      | 'canSendReaction'
      | 'canReplyInThread'
    >
  >,
  eventFields?: Record<string, unknown>,
  queryClient?: QueryClient,
  eventStatus?: EventStatus
) => {
  const Message = await loadMessage();
  const { mx, room } = makeUiRoom();
  const onReactionToggle = vi.fn();
  const onReplyClick = vi.fn();
  const activity = appearance?.historicalActivity;
  const body = typeof activity === 'string' ? activity : 'plain reply';
  const content = { msgtype: 'm.text', body };
  const mEvent = makeUiEvent({}, { event_id: '$event', sender: viewerId, content, ...eventFields });
  if (eventStatus) mEvent.setStatus(eventStatus);
  const message = (canvas: boolean, editDraft?: MessageProps['editDraft']) => (
    <Message
      editDraft={editDraft}
      onKeyDown={onKeyDown}
      room={room}
      mEvent={mEvent}
      collapse={withCanvas}
      highlight={false}
      messageLayout={MessageLayout.Modern}
      messageSpacing="400"
      canSendReaction={withCanvas}
      onReactionToggle={onReactionToggle}
      reactions={reactions}
      onReplyClick={onReplyClick}
      data-message-id="$event"
      {...appearance}
    >
      <p>plain reply</p>
      {canvas && <RegisteredCanvas />}
    </Message>
  );
  const { rerender } = render(message(withCanvas), {
    wrapper: ({ children }) => (
      <MatrixClientProvider value={mx}>
        {queryClient ? (
          <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
        ) : (
          children
        )}
      </MatrixClientProvider>
    ),
  });
  return {
    mx,
    onReactionToggle,
    onReplyClick,
    room,
    mEvent,
    text: typeof activity === 'object' ? row() : screen.getByText(body),
    removeCanvas: () => rerender(message(false)),
    startEdit: () => rerender(message(withCanvas, makeEditDraft())),
  };
};

const renderMessage = async () => (await mountMessage()).text;

const row = (): HTMLElement => {
  const element = document.querySelector<HTMLElement>('[data-message-id="$event"]');
  if (!element) throw new Error('Expected the message row');
  return element;
};

const toolbarShown = (): boolean =>
  row().querySelector('button[aria-label="Reply"], button[aria-label="Add Reaction"]') !== null;

const mockPointerFocus = (element: HTMLElement) => {
  // jsdom does not distinguish a tap's focus from the keyboard's.
  const matches = element.matches.bind(element);
  return vi
    .spyOn(element, 'matches')
    .mockImplementation((selector) => selector !== ':focus-visible' && matches(selector));
};

const mountWithControl = async () => {
  const { text } = await mountMessage(
    false,
    undefined,
    <button type="button">
      <span>Reaction chip</span>
    </button>
  );
  const message = row();
  mockPointerFocus(message);
  return { text, message, control: screen.getByText('Reaction chip') };
};

/**
 * A press on `target` with `pointerType`, as a browser sends it: a pointerdown, the focus the
 * press gives (`focus`, or none when the focus stays where it is), what the browser does before
 * the click (`beforeClick`), and the click.
 */
const press = async (
  target: HTMLElement,
  pointerType: string,
  focus?: HTMLElement,
  beforeClick?: () => void
) => {
  await act(async () => {
    // jsdom has no PointerEvent.
    const down = new MouseEvent('pointerdown', { bubbles: true, button: 0 });
    Object.defineProperty(down, 'pointerType', { value: pointerType });
    Object.defineProperty(down, 'isPrimary', { value: true });
    target.dispatchEvent(down);
    focus?.focus();
    beforeClick?.();
    fireEvent.click(target, { detail: 1 });
  });
};

beforeEach(() => {
  // A phone: no pointer hovers.
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query !== '(hover: hover)',
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const renderReplyWithDetails = async (messageLayout = MessageLayout.Modern) =>
  (
    await mountMessage(
      false,
      undefined,
      undefined,
      { messageLayout },
      {
        sender: agentId,
        content: {
          msgtype: 'm.text',
          body: 'plain reply',
          'io.mindroom.ai_run': { version: 1, status: 'completed', tools: { count: 3 } },
        },
      }
    )
  ).text;

const allowMenuFocus = () => {
  // The focus trap needs visible menu items; jsdom gives them no layout.
  const rects = [new DOMRect()] as unknown as DOMRectList;
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue(rects);
};

it('reopens a disclosure after a neighbouring message toolbar appears and blurs', async () => {
  vi.stubGlobal('matchMedia', undefined);
  function Disclosure() {
    const [open, setOpen] = useState(true);
    return <TimelineDisclosure label="Working" open={open} onToggle={() => setOpen(!open)} />;
  }
  render(<Disclosure />);
  await renderMessage();
  const toggle = screen.getByRole('button', { name: 'Working', expanded: true });
  const toolbar = () => row().querySelector('[data-message-toolbar]');

  fireEvent.pointerDown(toggle);
  act(() => toggle.focus());
  fireEvent.click(toggle);
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(toolbar()).toBeNull();
  act(() => row().focus());
  expect(toolbar()).not.toBeNull();

  fireEvent.pointerDown(toggle);
  act(() => toggle.focus());
  expect(toolbar()).toBeNull();
  fireEvent.pointerUp(toggle);
  fireEvent.click(toggle);
  expect(toggle.isConnected).toBe(true);
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
});

describe('Message toolbar on a phone', () => {
  it('renders a historical notice without message chrome and opens its actions on touch', async () => {
    vi.spyOn(readingLayout, 'usePhoneReadingLayout').mockReturnValue(true);
    allowMenuFocus();
    const body = 'Archive opened <b>for review</b>';
    const { text, onReplyClick } = await mountMessage(false, undefined, undefined, {
      historicalActivity: body,
      messageLayout: MessageLayout.Bubble,
    });
    const message = row();
    expect(text.closest('[data-historical-activity]')?.textContent).toBe(
      `Historical activity · ${body}`
    );
    expect(
      message.querySelector(`.${AvatarColumn}, .${BubbleContent}, [data-message-sender-line]`)
    ).toBeNull();
    expect(toolbarShown()).toBe(false);
    mockPointerFocus(message);
    await press(text, 'touch', message);
    const more = screen.getByRole('button', { name: 'More Options' });
    await press(more, 'touch', more);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Reply' }));
    expect(onReplyClick).toHaveBeenCalledWith('$event');
  });

  it('renders a join line and only finds its visible text', async () => {
    const handle = 'river  <b> &amp;';
    const historicalActivity = {
      kind: 'join' as const,
      sentence: ['انضم ', handle, ' إلى الغرفة'] as const,
    };
    const { mEvent, room } = await mountMessage(false, undefined, undefined, {
      historicalActivity,
      messageLayout: MessageLayout.Bubble,
    });
    const searchable = row().querySelector('[data-find-searchable="body"]');
    expect(searchable?.textContent).toBe(`انضم ${handle} إلى الغرفة`);
    expect(searchable?.querySelector('b')?.textContent).toBe(handle);
    expect(row().querySelector('svg')).not.toBeNull();
    expect(
      row().querySelector(`.${AvatarColumn}, .${BubbleContent}, [data-message-sender-line]`)
    ).toBeNull();
    expect(row().textContent).toBe(searchable?.textContent);

    const entries = timelineFindEntries({
      events: [mEvent],
      roomFor: () => room,
      timelineSetFor: () => undefined,
      voiceEchoes: new Map(),
      isSkipped: () => false,
      readHistoricalActivity: () => historicalActivity,
    });
    const query = `انضم ${handle} إلى`;
    const [match] = buildTimelineFindIndex(entries, query);
    expect(match?.eventId).toBe('$event');
    expect(collectPaneFindRanges(document.body, query, match).activeRange?.toString()).toBe(query);
    expect(buildTimelineFindIndex(entries, 'plain reply')).toHaveLength(0);
  });

  it('reveals the compact timestamp of a grouped follow-up on keyboard focus and touch', async () => {
    vi.spyOn(readingLayout, 'usePhoneReadingLayout').mockReturnValue(true);
    const { text } = await mountMessage(false, undefined, undefined, {
      collapse: true,
      groupedEventIds: ['$event', '$other'],
    });
    const message = row();
    expect(message.querySelector('time')).toBeNull();
    act(() => message.focus());
    expect(message.querySelector('time')).not.toBeNull();
    act(() => message.blur());
    expect(message.querySelector('time')).toBeNull();

    mockPointerFocus(message);
    await press(text, 'touch', message);
    expect(message.querySelector('time')).not.toBeNull();
    expect(toolbarShown()).toBe(false);
  });

  it('keeps keyboard focus on the legacy path and uses the menu for a pen tap without a visible header', async () => {
    vi.spyOn(readingLayout, 'usePhoneReadingLayout').mockReturnValue(true);
    allowMenuFocus();
    const { text } = await mountMessage(false, undefined, undefined, { collapse: true });
    act(() => row().focus());
    expect(toolbarShown()).toBe(true);
    expect(screen.queryByRole('menu')).toBeNull();
    act(() => row().blur());

    const selection = document.getSelection();
    selection?.selectAllChildren(text);
    await press(text, 'pen', row(), () => selection?.removeAllRanges());
    expect(screen.queryByRole('menu')).toBeNull();

    await press(text, 'pen');
    expect(toolbarShown()).toBe(false);
    expect(screen.getByRole('menuitem', { name: 'Reply' })).toBeTruthy();
  });

  it('does not show actions or pad the reading body when an overlay returns touch focus', async () => {
    vi.spyOn(readingLayout, 'usePhoneReadingLayout').mockReturnValue(true);
    await mountMessage(
      false,
      undefined,
      <details>
        <summary>Field notes</summary>
        <p>Check the pond first.</p>
      </details>
    );
    const summary = screen.getByText('Field notes');
    const pointerFocus = mockPointerFocus(summary);
    await press(summary, 'touch', summary);
    await press(summary, 'touch'); // The second tap leaves focus where it was.
    expect(toolbarShown()).toBe(false);

    // Simulate focus leaving the row for an unrelated overlay and returning on close.
    act(() => summary.blur());
    act(() => summary.focus());
    expect(toolbarShown()).toBe(false);
    const body = row().querySelector<HTMLElement>('[data-reading-body]')!;
    expect(body.style.paddingBlockStart).toBe('');

    act(() => summary.blur());
    pointerFocus.mockRestore();
    act(() => summary.focus());
    expect(toolbarShown()).toBe(true);
  });

  it.each(['long press', 'touch context menu'])(
    'does not show a floating toolbar during or after Forward opened by %s',
    async (gesture) => {
      vi.spyOn(readingLayout, 'usePhoneReadingLayout').mockReturnValue(true);
      allowMenuFocus();
      const { text } = await mountMessage();
      if (gesture === 'long press') {
        vi.spyOn(dom, 'selectableTextNear').mockReturnValue(false);
        vi.useFakeTimers();
        try {
          fireEvent.touchStart(text, { touches: [{ clientX: 80, clientY: 8 }] });
          await act(async () => vi.advanceTimersByTime(LONG_PRESS_MS));
          fireEvent.touchEnd(text);
        } finally {
          vi.useRealTimers();
        }
      } else {
        // A hybrid device can hover. Use the contextmenu event's own pointer type.
        vi.stubGlobal('matchMedia', undefined);
        const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
        Object.defineProperty(event, 'pointerType', { value: 'touch' });
        fireEvent(text, event);
      }
      expect(screen.getByRole('menu')).toBeTruthy();
      expect(toolbarShown()).toBe(false);
      fireEvent.click(screen.getByRole('menuitem', { name: 'Forward' }));
      const dialog = screen.getByRole('dialog', { name: 'Forward message' });
      expect(toolbarShown()).toBe(false);
      fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
      await waitFor(() => expect(document.activeElement).toBe(row()));
      expect(toolbarShown()).toBe(false);
    }
  );

  it('does not leave a floating toolbar after focus returns to the reading toolbar', async () => {
    vi.spyOn(readingLayout, 'usePhoneReadingLayout').mockReturnValue(true);
    allowMenuFocus();
    const text = await renderMessage();
    const scroller = row().parentElement!;
    scroller.style.overflowY = 'auto';
    vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 390, 800));
    const header = row().querySelector<HTMLElement>('[data-message-sender-line]')!;
    const headerRect = vi
      .spyOn(header, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(0, 40, 390, 44));
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement
    ) {
      return this.querySelector(':scope > [data-message-toolbar]')
        ? new DOMRect(230, 46, 160, 32)
        : new DOMRect();
    });
    await press(text, 'touch');
    const opener = within(header).getByRole('button', { name: 'More Options' });
    await press(opener, 'touch');
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    // An overlay can return focus to its opener without another pointer event on the opener.
    mockPointerFocus(opener);
    act(() => opener.focus());
    expect(document.activeElement).toBe(opener);

    headerRect.mockReturnValue(new DOMRect(0, -20, 390, 44));
    fireEvent.scroll(scroller);
    expect(toolbarShown()).toBe(false);
  });

  it('leaves a headerless failed file send intact when its phone menu has no actions', async () => {
    vi.spyOn(readingLayout, 'usePhoneReadingLayout').mockReturnValue(true);
    allowMenuFocus();
    const { text } = await mountMessage(
      false,
      undefined,
      undefined,
      { collapse: true },
      { event_id: '~local', content: { msgtype: 'm.file', body: 'plain reply' } },
      undefined,
      EventStatus.NOT_SENT
    );
    await press(text, 'touch');
    expect(row().contains(text)).toBe(true);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(row().querySelector('[data-message-toolbar]')).toBeNull();
  });

  it('returns focus from phone Reply stats without opening the floating toolbar', async () => {
    vi.spyOn(readingLayout, 'usePhoneReadingLayout').mockReturnValue(true);
    allowMenuFocus();
    const text = await renderReplyWithDetails();
    await press(text, 'touch');
    await press(screen.getByRole('menuitem', { name: 'Reply stats' }), 'touch');
    const dialog = screen.getByRole('dialog', { name: 'Reply stats' });
    const close = within(dialog).getByRole('button', { name: 'Close' });
    await waitFor(() => expect(document.activeElement).toBe(close));
    // Flush focus restoration and the resulting React update before asserting.
    vi.useFakeTimers();
    try {
      fireEvent.keyDown(close, { key: 'Escape' });
      await act(async () => vi.advanceTimersByTime(0));
      expect(document.activeElement).toBe(row());
      expect(row().querySelector('[data-message-toolbar]')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps Compact actions toggleable after closing Reply stats by touch', async () => {
    allowMenuFocus();
    const text = await renderReplyWithDetails(MessageLayout.Compact);
    const message = row();
    mockPointerFocus(message);
    await press(text, 'touch', message);
    expect(toolbarShown()).toBe(true);

    const more = screen.getByRole('button', { name: 'More Options' });
    await press(more, 'touch', more);
    await press(screen.getByRole('menuitem', { name: 'Reply stats' }), 'touch');
    const dialog = screen.getByRole('dialog', { name: 'Reply stats' });
    const close = within(dialog).getByRole('button', { name: 'Close' });
    await waitFor(() => expect(document.activeElement).toBe(close));
    // DOM focus returns before React commits the toolbar update. Flush both together.
    vi.useFakeTimers();
    try {
      await press(close, 'touch');
      await act(async () => vi.advanceTimersByTime(0));
      expect(document.activeElement).toBe(message);
      expect(toolbarShown()).toBe(true);
    } finally {
      vi.useRealTimers();
    }

    await press(text, 'touch'); // The already focused row receives no new focus event.
    expect(toolbarShown()).toBe(false);
    expect(document.activeElement).not.toBe(message);
    await press(text, 'touch', message);
    expect(toolbarShown()).toBe(true);
  });

  it('confirms first-attachment deletion and omits a whitespace-only reason', async () => {
    allowMenuFocus();
    const { mx, room, text } = await mountMessage(false, undefined, undefined, {
      canDelete: true,
      firstAttachmentName: 'photo.jpg',
    });
    const redact = vi.spyOn(mx, 'redactEvent').mockResolvedValue({ event_id: '$redaction' });
    await press(text, 'touch', row());
    await press(screen.getByRole('button', { name: 'More Options' }), 'touch');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
    const dialog = within(screen.getByRole('dialog', { name: 'Delete first attachment' }));
    expect(
      dialog.getByText('Only the first attachment (photo.jpg)', { exact: false })
    ).toBeTruthy();
    fireEvent.change(dialog.getByRole('textbox'), { target: { value: '  ' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(redact).toHaveBeenCalledExactlyOnceWith(room.roomId, '$event', undefined, undefined);
  });

  it('keeps a failed report editable and shows confirmation instead of a second submit', async () => {
    allowMenuFocus();
    const { mx, room, text } = await mountMessage(false, undefined, undefined, undefined, {
      sender: agentId,
    });
    const report = vi
      .spyOn(mx, 'reportEvent')
      .mockRejectedValueOnce(new Error())
      .mockResolvedValue({});
    await press(text, 'touch', row());
    await press(screen.getByRole('button', { name: 'More Options' }), 'touch');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Report Message' }));
    const dialog = within(screen.getByRole('dialog', { name: 'Report Message' }));
    fireEvent.change(dialog.getByRole('textbox'), { target: { value: '  spam  ' } });
    const submit = dialog.getByRole('button', { name: 'Report' });
    fireEvent.click(submit);
    expect(dialog.getByRole('textbox').hasAttribute('disabled')).toBe(true);
    expect((await dialog.findByRole('alert')).textContent).toContain('Failed to report message');
    fireEvent.click(submit);
    expect((await dialog.findByRole('status')).textContent).toContain('Message has been reported');
    expect(report).toHaveBeenCalledTimes(2);
    expect(report).toHaveBeenLastCalledWith(room.roomId, '$event', -100, 'spam');
    expect(dialog.queryByRole('alert')).toBeNull();
    expect(dialog.queryByRole('button', { name: 'Report' })).toBeNull();
  });

  it('offers Save or Remove from Saved through the phone toolbar menu', async () => {
    allowMenuFocus();
    const { mx, text } = await mountMessage();
    vi.spyOn(mx.http, 'authedRequest').mockResolvedValue({ version: 1, items: [] });
    vi.spyOn(mx, 'setAccountDataRaw').mockResolvedValue({});
    await press(text, 'touch', row());
    await press(screen.getByRole('button', { name: 'More Options' }), 'touch');
    fireEvent.click(screen.getByText('Save for later'));
    await waitFor(() => expect(screen.queryByText('Save for later')).toBeNull());
    expect(screen.getByRole('img', { name: 'Saved for later' })).toBeTruthy();
    act(() => row().focus());
    fireEvent.click(screen.getByRole('button', { name: 'More Options' }));
    expect(screen.getByText('Remove from Saved')).toBeTruthy();
  });

  it.each([true, false])(
    'keeps Forward open after dismissing the phone menu and restores its opener (reading=%s)',
    async (reading) => {
      vi.spyOn(readingLayout, 'usePhoneReadingLayout').mockReturnValue(reading);
      allowMenuFocus();
      const { text } = await mountMessage(false, undefined, undefined, { collapse: reading });
      await press(text, 'touch', row());
      const opener = reading ? row() : screen.getByRole('button', { name: 'More Options' });
      if (!reading) await press(opener, 'touch', opener);
      fireEvent.click(screen.getByText('Forward', { exact: true }));
      const dialog = screen.getByRole('dialog', { name: 'Forward message' });
      expect(within(dialog).getByText('plain reply')).toBeTruthy();
      expect(screen.queryByText('Save for later')).toBeNull();
      await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
      fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
      await waitFor(() => expect(document.activeElement).toBe(opener));
      if (reading) expect(row().querySelector('[data-message-toolbar]')).toBeNull();
    }
  );

  function mockRoomAgent(hasAgent: boolean) {
    vi.spyOn(roomServer, 'useRoomMindroomServer').mockReturnValue({
      hasAgent,
      apiUrl: undefined,
      transport: undefined,
      pending: false,
      unavailable: false,
    });
  }

  it('probes only when the menu opens, opens Remind me, and returns focus to the phone toolbar', async () => {
    allowMenuFocus();
    const { route, send } = matrixRoute();
    mockRoomAgent(true);
    send.mockResolvedValue(new Response(null, { status: 200 }));
    vi.mocked(useRemindersTransports)
      .mockClear()
      .mockReturnValue({
        candidates: [route],
        discoveryPending: false,
      });
    const { text } = await mountMessage(
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      new QueryClient()
    );
    expect(useRemindersTransports).not.toHaveBeenCalled();
    await press(text, 'touch', row());
    expect(send).not.toHaveBeenCalled();
    const opener = screen.getByRole('button', { name: 'More Options' });
    await press(opener, 'touch', opener);
    fireEvent.click(await screen.findByText('Remind me', { exact: true }));
    expect(useRemindersTransports).toHaveBeenCalledWith(true);
    const dialog = screen.getByRole('dialog', { name: 'Remind me' });
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(document.activeElement).toBe(opener));
    await press(opener, 'touch', opener);
    expect(screen.getByText('Remind me', { exact: true })).toBeTruthy();
    expect(send).toHaveBeenCalledOnce();
  });

  it('does not offer or probe Remind me in a human-only room even with a capable backend', async () => {
    allowMenuFocus();
    mockRoomAgent(false);
    const { route, send } = matrixRoute();
    send.mockResolvedValue(new Response(null, { status: 200 }));
    vi.mocked(useRemindersTransports)
      .mockClear()
      .mockImplementation((enabled = true) => ({
        candidates: enabled ? [route] : [],
        discoveryPending: false,
      }));
    const { text } = await mountMessage(
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      new QueryClient()
    );
    await press(text, 'touch', row());
    fireEvent.click(screen.getByRole('button', { name: 'More Options' }));
    expect(screen.getByText('Save for later', { exact: true })).toBeTruthy();
    expect(screen.queryByText('Remind me', { exact: true })).toBeNull();
    expect(useRemindersTransports).toHaveBeenCalledWith(false);
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    [{ event_id: '~local' }, undefined],
    [{ unsigned: { redacted_because: {} } }, undefined],
    [undefined, EventStatus.SENDING],
  ] as const)(
    'does not discover reminders for an unconfirmed or redacted event %#',
    async (fields, status) => {
      allowMenuFocus();
      vi.mocked(useRemindersTransports).mockClear();
      const { text } = await mountMessage(
        false,
        undefined,
        undefined,
        undefined,
        fields,
        new QueryClient(),
        status
      );
      await press(text, 'touch', row());
      fireEvent.click(screen.getByRole('button', { name: 'More Options' }));
      expect(screen.queryByText('Remind me', { exact: true })).toBeNull();
      expect(useRemindersTransports).not.toHaveBeenCalled();
    }
  );

  it.each([
    { event_id: '~local' },
    { unsigned: { redacted_because: {} } },
    { content: { msgtype: 'm.location', body: 'Location' } },
  ])('does not offer Forward for %j', async (fields) => {
    allowMenuFocus();
    const { text } = await mountMessage(false, undefined, undefined, undefined, fields);
    await press(text, 'touch', row());
    fireEvent.click(screen.getByRole('button', { name: 'More Options' }));
    expect(screen.queryByText('Forward', { exact: true })).toBeNull();
    if (!('content' in fields)) expect(screen.queryByText('Save for later')).toBeNull();
  });

  it.each([MessageLayout.Modern, MessageLayout.Bubble, MessageLayout.Compact])(
    'keeps embedded messages focusable without timeline chrome (layout=%s)',
    async (messageLayout) => {
      const { text } = await mountMessage(false, undefined, undefined, {
        collapse: true,
        embedded: true,
        messageLayout,
      });
      const message = row();
      expect(message.contains(text)).toBe(true);
      expect(
        message.querySelector(`.${AvatarColumn}, .${BubbleContent}, [data-message-sender-line]`)
      ).toBeNull();
      expect(toolbarShown()).toBe(false);
      expect(message.querySelector('time')).toBeNull();
      await act(async () => message.focus());
      expect(toolbarShown()).toBe(true);
      expect(message.querySelector('[data-message-toolbar] time')?.getAttribute('datetime')).toBe(
        new Date(100_000).toISOString()
      );
    }
  );

  it.each([true, false])(
    'only mounts quick reactions in the open pill on a fine hovering pointer (fine=%s)',
    async (fine) => {
      if (fine) vi.stubGlobal('matchMedia', undefined);
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
        new DOMRect(0, 0, 500, 80)
      );
      const { mx, onReactionToggle } = await mountMessage(false, undefined, undefined, {
        canSendReaction: true,
      });
      const resting = mx.listenerCount(ClientEvent.AccountData);
      expect(row().querySelector('[data-message-toolbar]')).toBeNull();
      act(() => row().focus());
      const pill = row().querySelector<HTMLElement>('[data-message-toolbar]')!;
      const toolbar = within(pill);
      const quick = toolbar
        .getAllByRole('button')
        .filter((button) => /^(👍|❤️|😂)$/.test(button.textContent ?? ''));
      expect(quick).toHaveLength(fine ? 3 : 0);
      const separator = `.${MessageToolbarSeparator}`;
      expect(pill.querySelectorAll(separator)).toHaveLength(fine ? 1 : 0);
      if (fine) {
        expect(
          pill.querySelector(`.${MessageToolbarQuickReactionStrip} > ${separator}`)
        ).not.toBeNull();
        expect(mx.listenerCount(ClientEvent.AccountData)).toBeGreaterThan(resting);
      } else {
        expect(mx.listenerCount(ClientEvent.AccountData)).toBe(resting);
      }
      fireEvent.click(toolbar.getByRole('button', { name: 'Add Reaction' }));
      const picker = screen.getByRole('button', { name: 'Emoji board' });
      expect(picker.getAttribute('data-record-usage')).toBe('false');
      fireEvent.click(picker);
      expect(onReactionToggle).toHaveBeenCalledExactlyOnceWith('free text', undefined, false);
      act(() => row().blur());
      expect(mx.listenerCount(ClientEvent.AccountData)).toBe(resting);
    }
  );

  it.each([
    { width: 390, zoom: 1, visible: false },
    { width: 420, zoom: 1, visible: true },
    { width: 420, zoom: 1.5, visible: false },
    { width: 460, zoom: 1.5, visible: true },
  ])(
    'fits the full embedded pill at $width px and $zoom× Page Zoom',
    async ({ width, zoom, visible }) => {
      vi.stubGlobal('matchMedia', undefined);
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
        this: HTMLElement
      ) {
        const pill = this.querySelector(':scope > [data-message-toolbar]');
        if (!pill) return new DOMRect(0, 0, width, 80);
        // jsdom has no layout. At 150%, the full pill takes 420 px before its end inset.
        const buttons = [...pill.querySelectorAll('button')].filter(
          (button) => !button.closest('[hidden]')
        );
        this.style.insetInlineEnd = `${16 * zoom}px`;
        return new DOMRect(0, 0, (56 + buttons.length * 28) * zoom, 32 * zoom);
      });
      await mountMessage(
        false,
        undefined,
        undefined,
        { embedded: true, canSendReaction: true, canReplyInThread: false },
        {
          sender: agentId,
          content: {
            msgtype: 'm.text',
            body: 'plain reply',
            'io.mindroom.ai_run': { version: 1, status: 'completed', tools: { count: 3 } },
          },
        }
      );
      act(() => row().focus());
      const pill = row().querySelector<HTMLElement>('[data-message-toolbar]')!;
      const strip = pill.querySelector<HTMLElement>(`.${MessageToolbarQuickReactionStrip}`)!;
      expect(strip.hidden).toBe(!visible);
      expect(strip.lastElementChild?.classList.contains(MessageToolbarSeparator)).toBe(true);

      const order = [...pill.querySelectorAll(`time, button, .${MessageToolbarSeparator}`)]
        .filter((element) => !element.closest('[hidden]'))
        .map((element) => {
          if (element.tagName === 'TIME') return 'Time';
          if (element.classList.contains(MessageToolbarSeparator)) return 'divider';
          return strip.contains(element) ? element.textContent : element.getAttribute('aria-label');
        });
      expect(order).toEqual([
        'Time',
        'divider',
        ...(visible ? ['👍', '❤️', '😂', 'divider'] : []),
        'Add Reaction',
        'Copy Text',
        'Reply',
        'Reply stats',
        'More Options',
      ]);
    }
  );

  it('hit-tests text only once a finger rests, before holding selection on whitespace', async () => {
    allowMenuFocus();
    const text = await renderMessage();
    const pageSelect = () => document.documentElement.style.getPropertyValue('user-select');
    const hitTest = vi.spyOn(dom, 'selectableTextNear').mockImplementation((_target, x) => {
      expect(pageSelect()).toBe('');
      return x === 8;
    });
    const touch = (x: number) =>
      fireEvent.touchStart(text, { touches: [{ clientX: x, clientY: 8 }] });
    const tick = (ms: number) =>
      act(async () => {
        vi.advanceTimersByTime(ms);
      });
    vi.useFakeTimers();
    try {
      touch(8);
      await tick(SELECTION_HOLD_MS - 1);
      fireEvent.touchEnd(text);
      touch(8);
      await tick(SELECTION_HOLD_MS - 1);
      fireEvent.scroll(text);
      await tick(LONG_PRESS_MS);
      expect(hitTest).not.toHaveBeenCalled();

      touch(8);
      await tick(LONG_PRESS_MS);
      expect(hitTest).toHaveBeenCalledOnce();
      expect(pageSelect()).toBe('');
      expect(screen.queryByRole('menu')).toBeNull();
      fireEvent.touchEnd(text);

      touch(80);
      await tick(SELECTION_HOLD_MS);
      expect(pageSelect()).toBe('none');
      expect(screen.queryByRole('menu')).toBeNull();
      await tick(LONG_PRESS_MS - SELECTION_HOLD_MS);
      expect(screen.getByRole('menu')).toBeTruthy();
      fireEvent.touchEnd(text);
      expect(pageSelect()).toBe('');
    } finally {
      vi.useRealTimers();
    }
  });
  it('does not open the message menu for a hold on the contents of a reaction chip', async () => {
    await mountMessage(
      false,
      undefined,
      <button type="button" data-reaction-chip="">
        <span role="img" aria-label="Party popper" />
      </button>
    );
    vi.useFakeTimers();
    try {
      const emoji = screen.getByRole('img', { name: 'Party popper' });
      fireEvent.touchStart(emoji, { touches: [{ clientX: 8, clientY: 8 }] });
      act(() => {
        vi.advanceTimersByTime(LONG_PRESS_MS);
      });
      expect(screen.queryByRole('menu')).toBeNull();
      fireEvent.touchEnd(emoji);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows on a tap on the message, hides on the next tap, and shows on the one after', async () => {
    const text = await renderMessage();

    await press(text, 'touch', row());
    expect(toolbarShown()).toBe(true);

    // The row keeps the focus: the second tap gives no focus event.
    await press(text, 'touch');
    expect(toolbarShown()).toBe(false);
    expect(document.activeElement).not.toBe(row());

    await press(text, 'touch', row());
    expect(toolbarShown()).toBe(true);
  });

  it('releases WebKit row focus from a nested control so a tap on text still toggles the toolbar', async () => {
    const { text, message, control } = await mountWithControl();
    // Release focus after its event has bubbled, not during focus capture.
    await press(control, 'touch', message, () => expect(document.activeElement).toBe(message));
    expect(toolbarShown()).toBe(false);
    await waitFor(() => expect(document.activeElement).not.toBe(message));

    await press(text, 'touch', message);
    expect(document.activeElement).toBe(message);
    expect(toolbarShown()).toBe(true);
    await press(text, 'touch');
    expect(toolbarShown()).toBe(false);
  });

  it('keeps WebKit row focus without opening the toolbar after clicking a nested control with a mouse', async () => {
    const { message, control } = await mountWithControl();
    vi.useFakeTimers();
    try {
      await press(control, 'mouse', message);
      await act(async () => {
        vi.advanceTimersByTime(0);
      });

      expect(toolbarShown()).toBe(false);
      expect(document.activeElement).toBe(message);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps an open toolbar when a nested control tap leaves the row focused', async () => {
    const { text, message, control } = await mountWithControl();
    await press(text, 'touch', message);
    await press(control, 'touch', message);
    expect(toolbarShown()).toBe(true);

    act(() => message.blur());
    expect(toolbarShown()).toBe(false);
    // The tap gave no focus event; it must not be mistaken for later programmatic focus.
    await act(async () => message.focus());
    expect(document.activeElement).toBe(message);
    expect(toolbarShown()).toBe(true);
  });

  it('keeps an open toolbar when a nested control tap moves focus from Reply back to the row', async () => {
    const { text, message, control } = await mountWithControl();
    await press(text, 'touch', message);
    const reply = screen.getByRole('button', { name: 'Reply' });
    act(() => reply.focus());
    expect(document.activeElement).toBe(reply);

    await press(control, 'touch', message);
    expect(toolbarShown()).toBe(true);
    expect(document.activeElement).toBe(message);

    act(() => message.blur());
    expect(toolbarShown()).toBe(false);
  });

  it.each(['button', 'row'])(
    'keeps the toolbar when a tap on Reply focuses the %s',
    async (target) => {
      const text = await renderMessage();
      const message = row();
      mockPointerFocus(message);
      await press(text, 'touch', message);

      const reply = screen.getByRole('button', { name: 'Reply' });
      mockPointerFocus(reply);
      if (target === 'row') act(() => reply.focus()); // Move focus within the toolbar before WebKit falls back to the row.
      await press(reply, 'touch', target === 'row' ? message : reply);
      expect(toolbarShown()).toBe(true);
    }
  );

  it('keeps the toolbar for a tap that ends a text selection', async () => {
    const text = await renderMessage();
    await press(text, 'touch', row());

    // The browser clears the selection between the press and its click.
    const selection = document.getSelection();
    selection?.selectAllChildren(text);
    await press(text, 'touch', undefined, () => selection?.removeAllRanges());
    expect(toolbarShown()).toBe(true);
    expect(document.activeElement).toBe(row());
  });

  it('keeps the toolbar for a tap that selects text', async () => {
    const text = await renderMessage();
    await press(text, 'touch', row());

    const selection = document.getSelection();
    await press(text, 'touch', undefined, () => selection?.selectAllChildren(text));
    expect(toolbarShown()).toBe(true);
    selection?.removeAllRanges();
  });

  it('leaves a second mouse click on the message as the first left it', async () => {
    const text = await renderMessage();
    await press(text, 'mouse', row());
    const afterFirst = toolbarShown();

    await press(text, 'mouse');
    expect(toolbarShown()).toBe(afterFirst);
    expect(document.activeElement).toBe(row());
  });
});

describe('Message toolbar with an inline canvas', () => {
  it('keeps only the collapsed time on hover until the canvas is removed', async () => {
    vi.stubGlobal('matchMedia', undefined); // Without matchMedia, Message allows hover.
    const { removeCanvas } = await mountMessage(true);
    fireEvent.pointerEnter(row(), { pointerType: 'mouse' });
    fireEvent.mouseEnter(row());
    expect(toolbarShown()).toBe(false);
    expect(row().querySelector('time')).not.toBeNull();
    removeCanvas();
    expect(toolbarShown()).toBe(true);
  });

  it('hides the toolbar on focus without blurring or activating it on a second tap', async () => {
    const { text, removeCanvas } = await mountMessage(true);
    const element = row();
    act(() => element.focus());
    expect(toolbarShown()).toBe(false);
    await press(text, 'touch');
    expect(document.activeElement).toBe(element);

    act(() => element.blur());
    mockPointerFocus(element);
    await press(text, 'touch', element);
    await press(text, 'touch');
    expect(document.activeElement).toBe(element);
    removeCanvas();
    expect(toolbarShown()).toBe(false);
  });

  const addReaction = () => screen.getByRole('menuitem', { name: 'Add Reaction' });
  const shiftF10 = { key: 'F10', shiftKey: true };

  it('opens the right-click menu and Add Reaction without a toolbar', async () => {
    allowMenuFocus();
    const { text } = await mountMessage(true);
    fireEvent.contextMenu(text, { button: 2, clientX: 24, clientY: 24 });
    expect(toolbarShown()).toBe(false);
    fireEvent.click(addReaction());
    expect(screen.queryByRole('menu')).toBeNull();
    expect(screen.getByText('Emoji board')).toBeTruthy();
    expect(toolbarShown()).toBe(false);
  });

  it.each([shiftF10, { key: 'ContextMenu', shiftKey: false }])(
    'opens the menu for $key on the focused canvas row and dismisses it with Escape',
    async (shortcut) => {
      allowMenuFocus();
      await mountMessage(true);
      const element = row();
      act(() => element.focus());
      expect(fireEvent.keyDown(element, shortcut)).toBe(false);
      expect(toolbarShown()).toBe(false);

      fireEvent.keyDown(element, { key: 'ArrowDown' });
      expect(document.activeElement).toBe(addReaction());
      fireEvent.keyDown(addReaction(), { key: 'Escape' });
      expect(screen.queryByRole('menu')).toBeNull();
      expect(toolbarShown()).toBe(false);
    }
  );

  it('passes Shift+F10 on a nested canvas control through to the caller', async () => {
    const onKeyDown = vi.fn();
    await mountMessage(true, onKeyDown);
    const control = screen.getByRole('button', { name: 'Open canvas' });
    act(() => control.focus());
    expect(fireEvent.keyDown(control, shiftF10)).toBe(true);
    expect(onKeyDown).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('hides the open menu when the message enters edit mode externally', async () => {
    allowMenuFocus();
    const { startEdit } = await mountMessage(true);
    act(() => row().focus());
    fireEvent.keyDown(row(), shiftF10);
    expect(addReaction()).toBeTruthy();

    startEdit();
    expect(screen.getByRole('textbox', { name: 'Edit Message' })).toBeDefined();
    expect(screen.queryByRole('menu')).toBeNull();
    expect(fireEvent.keyDown(row(), shiftF10)).toBe(true);
    expect(toolbarShown()).toBe(false);
  });
});
