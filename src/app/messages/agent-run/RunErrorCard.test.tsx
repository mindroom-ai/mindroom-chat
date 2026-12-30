// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  EventStatus,
  EventType,
  MatrixEvent,
  MsgType,
  RelationType,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import { within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RUN_ERROR_ACTION_KEY, type AiRunErrorInfo } from '../../matrix/protocol/aiRun';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { ButtonFace } from '../../ui/kit/Button.css';
import { LINKIFY_OPTS } from '../html/react-custom-html-parser';
import { formatRunErrorCode } from './aiRunDisplay';
import { RestartSeam, RunErrorCard, type RunErrorCardProps, getRunErrorTone } from './RunErrorCard';
import { RunErrorReceiptsContext, useRunErrorReceipts } from './runErrorReceipts';

function LoadedConversation({
  room,
  events,
  revision,
  children,
}: {
  room: Room;
  events: readonly MatrixEvent[];
  revision?: number;
  children: ReactNode;
}) {
  const receipts = useRunErrorReceipts(room, VIEWER, events, revision);
  return <RunErrorReceiptsContext value={receipts}>{children}</RunErrorReceiptsContext>;
}

const discardFailedLocalEcho = vi.hoisted(() => vi.fn());
vi.mock('../../matrix/protocol/pendingLocalEcho', () => ({ discardFailedLocalEcho }));

const ROOM_ID = '!room:example.org';
const THREAD_ID = '$thread-root';
const VIEWER = '@alice:example.org';
const AGENT = '@mindroom_dev:example.org';

const makeEvent = (
  eventId: string,
  {
    sender = AGENT,
    threadId = THREAD_ID,
    type = EventType.RoomMessage,
    content = { msgtype: MsgType.Text, body: 'text' },
    status = EventStatus.SENT,
    roomId = ROOM_ID,
  }: {
    sender?: string;
    threadId?: string | null;
    type?: string;
    content?: Record<string, unknown>;
    status?: EventStatus | null;
    roomId?: string;
  } = {}
): MatrixEvent => {
  const fullContent =
    threadId && !('m.relates_to' in content)
      ? {
          ...content,
          'm.relates_to': {
            rel_type: RelationType.Thread,
            event_id: threadId,
            is_falling_back: true,
            'm.in_reply_to': { event_id: threadId },
          },
        }
      : content;
  const event = new MatrixEvent({
    event_id: eventId,
    room_id: roomId,
    sender,
    type,
    origin_server_ts: Date.now(),
    content: fullContent,
  });
  event.status = status;
  return event;
};

type MockRoomOptions = {
  membership?: string;
  canSend?: boolean;
  memberDisplayName?: string;
  pendingEcho?: MatrixEvent;
};

const createMockRoom = ({
  membership = 'join',
  canSend = true,
  memberDisplayName = 'DevAgent',
  pendingEcho,
}: MockRoomOptions = {}) => {
  const room = {
    roomId: ROOM_ID,
    getMyMembership: () => membership,
    currentState: {
      maySendEvent: () => canSend,
    },
    getMember: (userId: string) =>
      userId === AGENT && memberDisplayName ? { rawDisplayName: memberDisplayName } : null,
    getEventForTxnId: () => pendingEcho,
    findEventById: () => undefined,
  };
  return room as unknown as Room;
};

const createMockClient = (
  room: Room | null,
  sendMessage = vi.fn().mockResolvedValue({ event_id: '$sent' })
) => {
  const mx = {
    getUserId: () => VIEWER,
    getRoom: (id: string) => (room && id === ROOM_ID ? room : null),
    makeTxnId: () => 'txn-1',
    sendMessage,
  } as unknown as MatrixClient;
  return { mx, sendMessage };
};

const createDeferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const STALLED_ERROR: AiRunErrorInfo = {
  kind: 'stream_stalled',
  title: 'Model stopped responding',
  summary: 'OpenRouter sent no data for 5 min (retried once automatically).',
  detail: 'Timed out after 300s waiting for next SSE chunk',
  code: 'stream_stalled',
  statusCode: 504,
  provider: 'OpenRouter',
  retryable: true,
  action: 'continue',
};

const CONTEXT_ERROR: AiRunErrorInfo = {
  kind: 'context_window',
  title: 'Context window full',
  summary: 'This thread exceeded the model context limit.',
  code: 'context_window_exceeded',
  statusCode: 400,
  provider: 'OpenRouter',
  retryable: false,
  action: 'compact',
};

describe('RunErrorCard helpers', () => {
  it('maps transient and safeguard kinds to warning and hard failures to danger', () => {
    const warnKinds = [
      'stream_stalled',
      'provider_unavailable',
      'rate_limited',
      'timeout',
      'safeguard_refusal',
    ];
    for (const kind of warnKinds) {
      expect(getRunErrorTone({ kind, title: 'T', summary: 'S', retryable: false }), kind).toBe(
        'warning'
      );
    }

    const dangerKinds = [
      'context_window',
      'tokens_per_minute',
      'quota_exhausted',
      'missing_api_key',
      'authentication_failed',
      'runtime_error',
    ];
    for (const kind of dangerKinds) {
      expect(getRunErrorTone({ kind, title: 'T', summary: 'S', retryable: false }), kind).toBe(
        'danger'
      );
    }

    expect(
      getRunErrorTone({ kind: 'custom_transient', title: 'T', summary: 'S', retryable: true })
    ).toBe('warning');
    expect(
      getRunErrorTone({ kind: 'custom_fatal', title: 'T', summary: 'S', retryable: false })
    ).toBe('danger');
  });

  it('formats status code and error code cleanly', () => {
    expect(formatRunErrorCode(STALLED_ERROR)).toBe('504 · stream_stalled');
    expect(
      formatRunErrorCode({
        kind: 'timeout',
        title: 'T',
        summary: 'S',
        statusCode: 504,
        retryable: true,
      })
    ).toBe('504');
    expect(
      formatRunErrorCode({
        kind: 'timeout',
        title: 'T',
        summary: 'S',
        code: 'timed_out',
        retryable: true,
      })
    ).toBe('timed_out');
    expect(
      formatRunErrorCode({ kind: 'timeout', title: 'T', summary: 'S', retryable: true })
    ).toBeUndefined();
  });
});

describe('RunErrorCard', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    discardFailedLocalEcho.mockReset();
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.clearAllMocks();
  });

  const renderCard = (
    props: RunErrorCardProps,
    mx?: MatrixClient,
    events: readonly MatrixEvent[] = [],
    revision?: number
  ) => {
    const element = <RunErrorCard {...props} />;
    const room = mx?.getRoom(ROOM_ID);
    act(() => {
      root.render(
        mx ? (
          <MatrixClientProvider value={mx}>
            {room ? (
              <LoadedConversation room={room} events={events} revision={revision}>
                {element}
              </LoadedConversation>
            ) : (
              element
            )}
          </MatrixClientProvider>
        ) : (
          element
        )
      );
    });
  };

  it('renders warning tone, status chip, summary, and toggles technical details drawer', () => {
    const failedEvent = makeEvent('$failed');
    const room = createMockRoom();
    const { mx } = createMockClient(room);

    renderCard(
      {
        error: STALLED_ERROR,
        aiRun: {
          status: 'error',
          modelId: 'google/gemini-4-neon',
          modelDisplayName: 'Neon',
          modelProvider: 'openrouter',
          error: STALLED_ERROR,
        },
        mEvent: failedEvent,
        roomId: ROOM_ID,
        threadId: THREAD_ID,
      },
      mx
    );

    const card = container.querySelector('[data-run-error-card="open"]');
    expect(card?.getAttribute('data-tone')).toBe('warning');
    expect(container.textContent).toContain('Model stopped responding');
    expect(container.textContent).toContain('Stream stalled');
    expect(container.textContent).toContain('OpenRouter sent no data for 5 min');

    const detailsToggle = container.querySelector<HTMLButtonElement>('button[aria-expanded]');
    expect(detailsToggle?.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('dl')).toBeNull();

    act(() => {
      detailsToggle?.click();
    });

    expect(detailsToggle?.getAttribute('aria-expanded')).toBe('true');
    const rows = Object.fromEntries(
      [...container.querySelectorAll('dt')].map((dt) => [
        dt.textContent,
        dt.nextElementSibling?.textContent,
      ])
    );
    expect(rows).toEqual({
      Model: 'google/gemini-4-neon (Neon)',
      Provider: 'OpenRouter',
      Code: '504 · stream_stalled',
      Detail: 'Timed out after 300s waiting for next SSE chunk',
    });
  });

  it('renders danger tone with Context limit chip and hides Technical details when no tech fields exist', () => {
    const minimalDanger: AiRunErrorInfo = {
      kind: 'context_window',
      title: 'Context window full',
      summary: 'Compact or start a new thread.',
      retryable: false,
    };
    renderCard({ error: minimalDanger });

    const card = container.querySelector('[data-run-error-card="open"]');
    expect(card?.getAttribute('data-tone')).toBe('danger');
    expect(container.textContent).toContain('Context limit');
    expect(container.querySelector('button[aria-expanded]')).toBeNull();
    expect(container.querySelector('button')).toBeNull();
  });

  it('sends a threaded Continue mention and restores the expandable receipt on reopen', async () => {
    const failedEvent = makeEvent('$failed');
    const threadEvents = [failedEvent];
    const room = createMockRoom();
    const { mx, sendMessage } = createMockClient(room);
    const props = {
      error: STALLED_ERROR,
      mEvent: failedEvent,
      roomId: ROOM_ID,
      threadId: THREAD_ID,
    };
    renderCard(props, mx);

    const continueBtn = within(container).getByRole('button', { name: 'Continue' });
    expect(continueBtn.getAttribute('type')).toBe('button');
    expect(continueBtn.querySelector(`:scope > .${ButtonFace}`)?.textContent).toContain('Continue');

    await act(async () => {
      continueBtn.click();
      await Promise.resolve();
    });

    expect(sendMessage).toHaveBeenCalledWith(
      ROOM_ID,
      THREAD_ID,
      {
        msgtype: MsgType.Text,
        body: `${AGENT} Continue.`,
        format: 'org.matrix.custom.html',
        formatted_body: `<a href="https://matrix.to/#/${encodeURIComponent(AGENT)}">DevAgent</a> Continue.`,
        'm.mentions': { user_ids: [AGENT] },
        [RUN_ERROR_ACTION_KEY]: { action: 'continue', source_event_id: '$failed' },
        'm.relates_to': {
          event_id: THREAD_ID,
          rel_type: RelationType.Thread,
          is_falling_back: true,
          'm.in_reply_to': { event_id: THREAD_ID },
        },
      },
      'txn-1'
    );

    expect(container.querySelector('[data-run-error-card="resumed"]')).not.toBeNull();
    threadEvents.push(
      makeEvent('$sent', {
        sender: VIEWER,
        status: null,
        content: sendMessage.mock.calls[0]?.[2] as Record<string, unknown>,
      })
    );
    act(() => root.render(null));
    renderCard(props, mx, threadEvents);
    expect(sendMessage).toHaveBeenCalledOnce();

    const receipt = container.querySelector('[data-run-error-card="resumed"]');
    expect(receipt).not.toBeNull();
    expect(receipt?.textContent).toContain('Resumed');
    expect(receipt?.textContent).toContain('Model stopped responding');

    const receiptBtn = receipt?.querySelector<HTMLButtonElement>('button[aria-expanded]');
    expect(receiptBtn?.getAttribute('aria-expanded')).toBe('false');
    act(() => {
      receiptBtn?.click();
    });
    expect(receiptBtn?.getAttribute('aria-expanded')).toBe('true');
    expect(receipt?.textContent).toContain('OpenRouter sent no data for 5 min');
    expect(receipt?.querySelector('dl')).not.toBeNull();
  });

  it('uses Retried for Retry and Compacted for Compact receipts', async () => {
    const roomFailedEvent = makeEvent('$failed-room', { threadId: null });
    const room = createMockRoom();
    const { mx, sendMessage } = createMockClient(room);

    renderCard(
      {
        error: {
          kind: 'rate_limited',
          title: 'Rate limit reached',
          summary: 'Provider rate limit hit.',
          statusCode: 429,
          retryable: true,
          action: 'retry',
        },
        mEvent: roomFailedEvent,
        roomId: ROOM_ID,
      },
      mx
    );

    expect(container.textContent).toContain('429');
    const retryBtn = [...container.querySelectorAll('button')].find((btn) =>
      btn.textContent?.includes('Retry')
    );
    await act(async () => {
      retryBtn?.click();
      await Promise.resolve();
    });

    expect(sendMessage).toHaveBeenCalledWith(
      ROOM_ID,
      null,
      {
        msgtype: MsgType.Text,
        body: `${AGENT} Please try again.`,
        format: 'org.matrix.custom.html',
        formatted_body: `<a href="https://matrix.to/#/${encodeURIComponent(AGENT)}">DevAgent</a> Please try again.`,
        'm.mentions': { user_ids: [AGENT] },
        [RUN_ERROR_ACTION_KEY]: { action: 'retry', source_event_id: '$failed-room' },
      },
      'txn-1'
    );
    const retryReceipt = container.querySelector('[data-run-error-card="resumed"]');
    expect(retryReceipt?.textContent).toContain('Retried');
    expect(retryReceipt?.textContent).toContain('Rate limit reached');

    sendMessage.mockClear();
    const threadFailedEvent = makeEvent('$failed-compact');
    const threadRoom = createMockRoom();
    const compactClient = createMockClient(threadRoom, sendMessage);
    act(() => {
      root.unmount();
      root = createRoot(container);
    });

    renderCard(
      {
        error: CONTEXT_ERROR,
        mEvent: threadFailedEvent,
        roomId: ROOM_ID,
        threadId: THREAD_ID,
      },
      compactClient.mx
    );

    const compactBtn = [...container.querySelectorAll('button')].find((btn) =>
      btn.textContent?.includes('Compact')
    );
    await act(async () => {
      compactBtn?.click();
      await Promise.resolve();
    });

    expect(sendMessage).toHaveBeenCalledWith(
      ROOM_ID,
      THREAD_ID,
      {
        msgtype: MsgType.Text,
        body: '/compact',
        [RUN_ERROR_ACTION_KEY]: { action: 'compact', source_event_id: '$failed-compact' },
        'm.relates_to': {
          event_id: THREAD_ID,
          rel_type: RelationType.Thread,
          is_falling_back: true,
          'm.in_reply_to': { event_id: THREAD_ID },
        },
      },
      'txn-1'
    );
    const compactReceipt = container.querySelector('[data-run-error-card="resumed"]');
    expect(compactReceipt?.textContent).toContain('Compacted');
    expect(compactReceipt?.textContent).toContain('Context window full');
  });

  it('keeps a room Retry through delayed history and thread creation, until redaction', () => {
    const mEvent = makeEvent('$failed', { threadId: null });
    const props = {
      mEvent,
      roomId: ROOM_ID,
      aiRun: { runId: 'first-run' },
      error: { ...STALLED_ERROR, action: 'retry' as const },
    };
    const { mx } = createMockClient(createMockRoom());
    renderCard(props, mx, [mEvent]);
    expect(container.querySelector('[data-run-error-card="open"]')).not.toBeNull();

    const sent = makeEvent('$sent', {
      threadId: null,
      sender: VIEWER,
      content: {
        msgtype: MsgType.Text,
        body: 'Recovery',
        [RUN_ERROR_ACTION_KEY]: {
          action: 'retry',
          source_event_id: '$failed',
          run_id: 'first-run',
        },
      },
    });
    const history = [mEvent, sent];
    renderCard(props, mx, history);
    expect(container.querySelector('[data-run-error-card="resumed"]')?.textContent).toContain(
      'Retried'
    );

    mEvent.setThreadId('$failed');
    expect(mEvent.threadRootId).toBe('$failed');
    act(() => root.render(null));
    renderCard(props, mx, history);
    expect(container.querySelector('[data-run-error-card="resumed"]')).not.toBeNull();

    renderCard({ ...props, aiRun: { runId: 'second-run' } }, mx, history);
    expect(container.querySelector('[data-run-error-card="open"]')).not.toBeNull();

    const staleCopy = new MatrixEvent(structuredClone(sent.event));
    history.push(staleCopy);
    sent.makeRedacted(new MatrixEvent({ type: EventType.RoomRedaction, event_id: '$redaction' }), {
      getUnfilteredTimelineSet: () => undefined,
    } as unknown as Room);
    renderCard(props, mx, history, 1);
    expect(container.querySelector('[data-run-error-card="open"]')).not.toBeNull();
    expect(staleCopy.isRedacted()).toBe(false);
  });

  it('recovers cleanly when Matrix send fails: unfolds card, discards echo, shows inline alert, and allows retry', async () => {
    const failedEvent = makeEvent('$failed');
    const pendingEcho = makeEvent('$local-echo', { status: EventStatus.NOT_SENT });
    const room = createMockRoom({ pendingEcho });
    const sendMessage = vi
      .fn()
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce({ event_id: '$sent-retry' });
    const { mx } = createMockClient(room, sendMessage);

    renderCard(
      {
        error: STALLED_ERROR,
        mEvent: failedEvent,
        roomId: ROOM_ID,
        threadId: THREAD_ID,
      },
      mx
    );

    const getContinueBtn = () => within(container).getByRole('button', { name: 'Continue' });

    await act(async () => {
      getContinueBtn().click();
      await Promise.resolve();
    });

    expect(discardFailedLocalEcho).toHaveBeenCalledWith(mx, pendingEcho);
    expect(container.querySelector('[data-run-error-card="open"]')).not.toBeNull();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Could not send message'
    );

    await act(async () => {
      getContinueBtn().click();
      await Promise.resolve();
    });

    expect(container.querySelector('[data-run-error-card="resumed"]')).not.toBeNull();
  });

  it('keeps the card open and actionable even when later messages or thread-summary notices exist in the thread', () => {
    const failedEvent = makeEvent('$failed');
    const threadSummaryNotice = makeEvent('$summary-notice', {
      content: {
        msgtype: MsgType.Notice,
        body: 'Thread summary updated',
        'io.mindroom.thread_summary': { version: 1 },
      },
    });
    const content = { msgtype: MsgType.Text, body: `${AGENT} Continue.` };
    const marker = { action: 'continue', source_event_id: '$failed' };
    const marked = (id: string, options?: Parameters<typeof makeEvent>[1]) =>
      makeEvent(id, {
        sender: VIEWER,
        content: { ...content, [RUN_ERROR_ACTION_KEY]: marker },
        ...options,
      });
    const threadEvents = [
      failedEvent,
      threadSummaryNotice,
      makeEvent('$legacy', { sender: VIEWER, content }),
      marked('$other-sender', { sender: '@bob:example.org' }),
      marked('$other-room', { roomId: '!other:example.org' }),
      marked('$other-thread', { threadId: '$other-thread-root' }),
      marked('$pending', { status: EventStatus.SENDING }),
      marked('$failed-send', { status: EventStatus.NOT_SENT }),
      ...[{ action: 'retry' }, { source_event_id: '$other' }, { action: 'unknown' }].map(
        (patch, i) =>
          marked(`$wrong-${i}`, {
            content: { ...content, [RUN_ERROR_ACTION_KEY]: { ...marker, ...patch } },
          })
      ),
    ];
    const room = createMockRoom();
    const { mx } = createMockClient(room);

    renderCard(
      {
        error: STALLED_ERROR,
        mEvent: failedEvent,
        roomId: ROOM_ID,
        threadId: THREAD_ID,
      },
      mx,
      threadEvents
    );

    expect(container.querySelector('[data-run-error-card="open"]')).not.toBeNull();
    expect(container.querySelector('[data-run-error-card="resumed"]')).toBeNull();
    expect(
      [...container.querySelectorAll('button')].some((btn) => btn.textContent?.includes('Continue'))
    ).toBe(true);
  });

  it('moves keyboard focus to the receipt toggle on activation and restores it to the action button on send failure', async () => {
    const failedEvent = makeEvent('$failed');
    const room = createMockRoom();
    const firstSend = createDeferred<{ event_id: string }>();
    const secondSend = createDeferred<{ event_id: string }>();
    const thirdSend = createDeferred<{ event_id: string }>();
    const sendMessage = vi
      .fn()
      .mockReturnValueOnce(firstSend.promise)
      .mockReturnValueOnce(secondSend.promise)
      .mockReturnValueOnce(thirdSend.promise);
    const { mx } = createMockClient(room, sendMessage);

    const externalBtn = document.createElement('button');
    externalBtn.textContent = 'External control';
    document.body.append(externalBtn);

    try {
      renderCard(
        {
          error: STALLED_ERROR,
          mEvent: failedEvent,
          roomId: ROOM_ID,
          threadId: THREAD_ID,
        },
        mx
      );

      const getContinueBtn = () =>
        [...container.querySelectorAll('button')].find((btn) =>
          btn.textContent?.includes('Continue')
        );
      const getReceiptBtn = () =>
        container.querySelector<HTMLButtonElement>(
          '[data-run-error-card="resumed"] button[aria-expanded]'
        );

      // 1. Keyboard activation (detail: 0) moves focus to the folded receipt toggle.
      const continueBtn = getContinueBtn()!;
      act(() => {
        continueBtn.focus();
        continueBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }));
      });
      const receiptBtn = getReceiptBtn();
      expect(receiptBtn).not.toBeNull();
      expect(document.activeElement).toBe(receiptBtn);

      // 2. Send failure while focus is still on the receipt restores focus to the action button.
      await act(async () => {
        firstSend.reject(new Error('network down'));
        await Promise.resolve();
      });
      const restoredContinueBtn = getContinueBtn();
      expect(restoredContinueBtn).not.toBeNull();
      expect(document.activeElement).toBe(restoredContinueBtn);

      // 3. If the user moves focus elsewhere before send fails, focus is not stolen.
      act(() => {
        restoredContinueBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }));
      });
      expect(document.activeElement).toBe(getReceiptBtn());
      act(() => {
        externalBtn.focus();
      });
      await act(async () => {
        secondSend.reject(new Error('still down'));
        await Promise.resolve();
      });
      expect(getContinueBtn()).not.toBeNull();
      expect(document.activeElement).toBe(externalBtn);

      // 4. Pointer activation (detail: 1) does not move focus to receipt or action button.
      act(() => {
        externalBtn.focus();
        getContinueBtn()!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
      });
      expect(getReceiptBtn()).not.toBeNull();
      expect(document.activeElement).toBe(externalBtn);
      await act(async () => {
        thirdSend.reject(new Error('pointer send failed'));
        await Promise.resolve();
      });
      expect(getContinueBtn()).not.toBeNull();
      expect(document.activeElement).toBe(externalBtn);
    } finally {
      externalBtn.remove();
    }
  });

  it('hides action button when user cannot send or card is readOnly', () => {
    const failedEvent = makeEvent('$failed');
    const readOnlyRoom = createMockRoom({ canSend: false });
    const { mx } = createMockClient(readOnlyRoom);

    renderCard(
      {
        error: STALLED_ERROR,
        mEvent: failedEvent,
        roomId: ROOM_ID,
        threadId: THREAD_ID,
      },
      mx
    );
    expect(
      [...container.querySelectorAll('button')].some((btn) => btn.textContent?.includes('Continue'))
    ).toBe(false);
    // Technical details button remains available.
    expect(container.querySelector('button[aria-expanded]')).not.toBeNull();

    const writableRoom = createMockRoom();
    const writableClient = createMockClient(writableRoom);
    renderCard(
      {
        error: STALLED_ERROR,
        mEvent: failedEvent,
        roomId: ROOM_ID,
        threadId: THREAD_ID,
        readOnly: true,
      },
      writableClient.mx
    );
    expect(
      [...container.querySelectorAll('button')].some((btn) => btn.textContent?.includes('Continue'))
    ).toBe(false);
  });

  it('linkifies URLs in error.summary in both the open card and the expanded receipt body', async () => {
    const missingKeyError: AiRunErrorInfo = {
      kind: 'missing_api_key',
      title: 'Missing API key',
      summary: 'Configure your API key at https://dashboard.example.com/setup before retrying.',
      retryable: false,
    };
    const failedEvent = makeEvent('$missing-key');
    const room = createMockRoom();
    const { mx } = createMockClient(room);

    renderCard(
      {
        error: missingKeyError,
        mEvent: failedEvent,
        roomId: ROOM_ID,
        threadId: THREAD_ID,
        linkifyOpts: LINKIFY_OPTS,
      },
      mx
    );

    const openLink = container.querySelector(
      '[data-run-error-card="open"] a[href="https://dashboard.example.com/setup"]'
    );
    expect(openLink).not.toBeNull();
    expect(openLink?.textContent).toBe('https://dashboard.example.com/setup');
    expect(openLink?.getAttribute('target')).toBe('_blank');
    expect(openLink?.getAttribute('rel')).toBe('noreferrer noopener');

    const retryableWithUrl: AiRunErrorInfo = {
      ...STALLED_ERROR,
      summary: 'Check status at https://dashboard.example.com/setup and try again.',
    };
    renderCard(
      {
        error: retryableWithUrl,
        mEvent: failedEvent,
        roomId: ROOM_ID,
        threadId: THREAD_ID,
        linkifyOpts: LINKIFY_OPTS,
      },
      mx
    );

    const continueButton = [...container.querySelectorAll('button')].find((btn) =>
      btn.textContent?.includes('Continue')
    );
    expect(continueButton).toBeDefined();
    await act(async () => {
      continueButton!.click();
    });

    const receiptButton = container.querySelector<HTMLButtonElement>(
      '[data-run-error-card="resumed"] button[aria-expanded="false"]'
    );
    expect(receiptButton).not.toBeNull();
    act(() => {
      receiptButton!.click();
    });

    const receiptLink = container.querySelector(
      '[data-run-error-card="resumed"] a[href="https://dashboard.example.com/setup"]'
    );
    expect(receiptLink).not.toBeNull();
    expect(receiptLink?.textContent).toBe('https://dashboard.example.com/setup');
    expect(receiptLink?.getAttribute('target')).toBe('_blank');
    expect(receiptLink?.getAttribute('rel')).toBe('noreferrer noopener');
  });

  it('renders RestartSeam for single and repeated restarts', () => {
    act(() => {
      root.render(
        <>
          <RestartSeam count={1} />
          <RestartSeam count={3} />
        </>
      );
    });

    const seams = [...container.querySelectorAll('[data-restart-seam]')];
    expect(seams).toHaveLength(2);
    expect(seams[0]?.textContent).toBe('Service restarted · context preserved');
    expect(seams[1]?.textContent).toBe('Service restarted (3×) · context preserved');
  });

  it('projects an adjacent group from source counts, leaving unstyled hidden followers', () => {
    const group = (first: number) => (
      <>
        <RestartSeam count={first} groupAdjacent />
        {' \n '}
        <div hidden />
        <RestartSeam count={1} groupAdjacent />
        <RestartSeam count={3} groupAdjacent />
      </>
    );
    act(() => root.render(group(2)));

    const head = container.querySelector('[data-restart-seam="6"]')!;
    expect(head.getAttribute('data-restart-seam-source')).toBe('2');
    expect(head.textContent).toBe('Service restarted (6×) · context preserved');
    const followers = [...container.querySelectorAll('div[hidden][data-restart-seam-source]')];
    expect(followers.map((seam) => seam.getAttribute('data-restart-seam-source'))).toEqual([
      '1',
      '3',
    ]);
    for (const seam of followers) {
      expect(seam.className).toBe('');
      expect(seam.childNodes).toHaveLength(0);
      expect(seam.getAttribute('data-find-ignore')).toBe('true');
      expect(seam.hasAttribute('data-restart-seam')).toBe(false);
    }

    container.insertBefore(document.createComment('reply placeholder'), followers[0]!);
    act(() => root.render(group(1)));
    expect(container.querySelector('[data-restart-seam="5"]')).toBe(head);
  });

  it('stops at visible text and at seams that did not opt in', () => {
    act(() =>
      root.render(
        <>
          <RestartSeam count={2} groupAdjacent />
          {'Visible text'}
          <RestartSeam count={1} groupAdjacent />
          <RestartSeam count={3} />
          <RestartSeam count={1} groupAdjacent />
        </>
      )
    );
    expect(
      [...container.querySelectorAll('[data-restart-seam]')].map((seam) =>
        seam.getAttribute('data-restart-seam')
      )
    ).toEqual(['2', '1', '3', '1']);
  });
});
