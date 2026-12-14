// @vitest-environment jsdom
import type { ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { act } from 'react';
import { MatrixEvent, RelationType } from 'matrix-js-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hasRenderableAiRunDetails } from '../agent-run/aiRunDisplay';
import { ReplyDetails } from './ReplyDetails';
import {
  ThreadConversationCostProvider,
  type ReadConversationCost,
} from '../../event-store/threads/useThreadConversationCost';
import {
  summarizeThreadConversationCost,
  type ThreadConversationCost,
} from '../../event-store/threads/threadConversationCost';
import {
  AI_RUN_TOKEN_KINDS,
  getAiRunInfo,
  type AiRunInfo,
  type AiRunTokenCounts,
} from '../../matrix/protocol/aiRun';

vi.mock('../../i18n/useAppLanguageCode', () => ({ useAppLanguageCode: () => 'en' }));

const reply: AiRunInfo = {
  status: 'completed',
  runId: 'run-123',
  sessionId: 'session-456',
  modelConfig: 'luna',
  modelDisplayName: 'Luna',
  modelId: 'gpt-6-luna',
  modelProvider: 'openai',
  inputTokens: 1674,
  outputTokens: 31,
  cacheReadTokens: 1408,
  uncachedInputTokens: 266,
  timeToFirstToken: 0.412,
  contextInputTokens: 51663,
  contextWindowTokens: 258000,
  contextCacheReadInputTokens: 49886,
  contextUncachedInputTokens: 1777,
  toolCount: 2,
  costUsd: 0.0051,
};

/** A thread whose third of `costs` is the reply shown, its replies having used `tokens`. */
const thread = (
  costs: number[],
  complete = true,
  tokens: AiRunTokenCounts[] = [],
  unknown = false
): ThreadConversationCost => {
  let total = 0;
  const byEventId = new Map<string, { usd: number; replyCount: number; hasUnknownCost: boolean }>();
  const replies = costs.map((usd, index) => {
    total += usd;
    byEventId.set(`$r${index + 1}`, { usd: total, replyCount: index + 1, hasUnknownCost: unknown });
    return { eventId: `$r${index + 1}`, usd };
  });
  let counts: AiRunTokenCounts = {};
  const tokensByEventId = new Map(
    tokens.map((reply, index) => {
      counts = { ...counts };
      AI_RUN_TOKEN_KINDS.forEach((kind) => {
        if (reply[kind]) counts[kind] = (counts[kind] ?? 0) + reply[kind];
      });
      return [
        `$r${index + 1}`,
        { counts, replyCount: index + 1, hasUnknownUsage: unknown },
      ] as const;
    })
  );
  return {
    complete: complete && !unknown,
    historyComplete: complete,
    byEventId,
    replies,
    tokensByEventId,
  };
};

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const render = (
  info: AiRunInfo,
  eventId?: string,
  cost?: ThreadConversationCost,
  request?: Omit<
    NonNullable<ComponentProps<typeof ThreadConversationCostProvider>['value']>,
    'cost'
  >
) =>
  act(() => {
    root.render(
      <ThreadConversationCostProvider value={{ cost, ...request }}>
        <ReplyDetails info={info} eventId={eventId} />
      </ThreadConversationCostProvider>
    );
  });

const text = () => container.textContent ?? '';
const costThread = (runs: readonly Record<string, unknown>[], historyComplete = true) => {
  const sender = '@mindroom_agent:example.org';
  const events = runs.map(
    (run, index) =>
      new MatrixEvent({
        type: 'm.room.message',
        event_id: `$r${index + 1}`,
        sender,
        content: { 'io.mindroom.ai_run': { version: 1, ...run } },
      })
  );
  const cost = summarizeThreadConversationCost(events, {
    historyComplete,
    isTrustedSender: (id) => id === sender,
  });
  return { events, cost };
};
const histogram = () =>
  container.querySelector('ol[aria-label="Cost of each reply in this conversation"]');
const bars = () => [...(histogram()?.querySelectorAll('li') ?? [])];
const chartHeader = () => histogram()?.previousElementSibling;
const caption = () =>
  [...(chartHeader()?.lastElementChild?.children ?? [])].map((part) => part.textContent);
/** A pointer event as React reads it, which jsdom cannot construct with a pointer type. */
const pointer = (target: Element, type: string, clientX: number, pointerType: string) => {
  const event = new MouseEvent(type, { bubbles: true, clientX, relatedTarget: document.body });
  Object.defineProperty(event, 'pointerType', { value: pointerType });
  act(() => {
    target.dispatchEvent(event);
  });
};
const section = (heading: string) =>
  [...container.querySelectorAll('section')].find(
    (element) => element.querySelector('h3')?.textContent === heading
  );
const thisReply = () => section('This reply');
const conversation = () => section('Conversation');
const metric = (scope: Element | undefined, label: string) => {
  const term = [...(scope?.querySelectorAll('dt') ?? [])].find(
    (item) => item.textContent === label
  );
  return (
    term?.nextElementSibling &&
    [...term.nextElementSibling.children].map((part) => part.textContent).join(' ')
  );
};
const tokenBreakdown = () => conversation()?.querySelector('details');
const openBreakdown = () => act(() => tokenBreakdown()?.querySelector('summary')?.click());
const legend = (scope: Element | null | undefined) =>
  [...(scope?.querySelectorAll('ul > li') ?? [])].map((item) => item.textContent);

describe('ReplyDetails', () => {
  it('leads with the model and leaves out a completed status', () => {
    render(reply);

    expect(text()).toContain('Luna');
    expect(text()).toContain('openai · gpt-6-luna');
    expect(text().toLowerCase()).not.toContain('completed');
  });

  it.each([
    ['error', 'Failed'],
    ['cancelled', 'Stopped'],
  ])('flags a %s reply', (status, label) => {
    render({ ...reply, status });

    expect(text()).toContain(label);
  });

  it('shows the reply cost separately from the conversation total', () => {
    render(reply, '$r3', thread([0.0012, 0.0034, 0.0051]));

    expect(metric(thisReply(), 'Cost')).toBe('$0.0051');
    expect(metric(conversation(), 'Cost')).toBe('$0.0097 3 replies');
  });

  it('keeps reply usage visible while revealing conversation tokens with their own count', () => {
    const { events, cost } = costThread([
      { cost: { usd: 1 } },
      { usage: { input_tokens: 1_000_000 } },
      { status: 'cancelled', cost: { usd: 2 } },
      { cost: { usd: 0 }, usage: { output_tokens: 499_999 } },
      { cost: { usd: 40 }, usage: { output_tokens: 123 } },
    ]);
    render(getAiRunInfo(events[3]!.getContent())!, '$r4', cost);
    const selected = section('This reply');
    const conversation = section('Conversation');

    expect(metric(selected, 'Cost')).toBe('$0.00');
    expect(metric(selected, 'Tokens')).toBe('499,999');
    expect(metric(conversation, 'Cost')).toBe('$3.00 3 replies');
    expect(metric(conversation, 'Tokens')).toBe('≥ 1,499,999 2 replies · some token usage unknown');
    expect(conversation?.textContent).not.toContain('some spend unknown');
    const disclosure = conversation?.querySelector('details');
    expect(disclosure?.open).toBe(false);
    expect(disclosure?.querySelector('summary')?.textContent).toBe('Token breakdown');
    act(() => disclosure?.querySelector('summary')?.click());
    expect(disclosure?.open).toBe(true);
    expect(disclosure?.textContent).toContain('Input 1,000,000');
    expect(metric(selected, 'Tokens')).toBe('499,999');
    expect(caption()).toEqual(['This reply · 3 of 4']);
  });

  it.each([true, false])(
    'marks partial replies in the card and history (complete history: %s)',
    (historyComplete) => {
      const { events, cost } = costThread(
        [
          { cost: { usd: '0.0034' } },
          { cost: { usd: '0.0051', workflows_usd: '0.0012' }, cost_unknown: true },
          { cost: { usd: '0.0026' } },
        ],
        historyComplete
      );
      render(getAiRunInfo(events[1]!.getContent())!, '$r2', cost);

      expect(metric(thisReply(), 'Cost')).toBe('≥ $0.0063');
      expect(thisReply()?.textContent).toContain('Direct$0.0051Workflows$0.0012');
      expect(metric(conversation(), 'Cost')).toContain('≥ $0.0097');
      expect(bars().map((bar) => bar.textContent)).toEqual(
        historyComplete
          ? ['Reply 1: $0.0034', 'Reply 2: ≥ $0.0063', 'Reply 3: $0.0026']
          : ['$0.0034', '≥ $0.0063', '$0.0026']
      );
    }
  );

  it('marks the conversation cost as a lower bound while older replies are not loaded', () => {
    render(reply, '$r3', thread([0.0012, 0.0034, 0.0051], false));

    expect(conversation()?.textContent).toContain('≥ $0.0097');
    expect(conversation()?.textContent).toContain('3 loaded replies');
  });

  it('shows a lower bound for a stopped workflow-priced reply before and after history loads', () => {
    const { events, cost } = costThread([
      { status: 'cancelled', cost: { workflows_usd: '0.255' } },
      { status: 'completed', cost: { usd: '0.255' } },
    ]);
    const stopped = getAiRunInfo(events[0]!.getContent())!;
    const completed = getAiRunInfo(events[1]!.getContent())!;

    render(stopped, '$r1');
    expect(metric(thisReply(), 'Cost')).toBe('≥ $0.25 Workflows');

    render(stopped, '$r1', cost);
    expect(metric(thisReply(), 'Cost')).toBe('≥ $0.25 Workflows');
    expect(bars().map((bar) => bar.textContent)).toEqual(['Reply 1: ≥ $0.25', 'Reply 2: $0.26']);

    render(completed, '$r2', cost);
    expect(metric(thisReply(), 'Cost')).toBe('$0.26');
  });

  it('keeps exact numbering when all replies are loaded but spend is unknown', () => {
    render(reply, '$r2', thread([0.12, 0.006], true, [], true));
    expect(conversation()?.textContent).toContain('≥ $0.12');
    expect(conversation()?.textContent).toContain('2 replies · some spend unknown');
    expect(conversation()?.textContent).not.toContain('loaded replies');
    expect(bars()[1]?.textContent).toBe('Reply 2: $0.006');
    expect(caption()).toEqual(['This reply · 2 of 2']);
  });

  it('does not request history for run metadata alone', async () => {
    const read = vi.fn<ReadConversationCost>();
    render({ modelDisplayName: 'Luna', runId: 'metadata-only' }, '$r2', thread([0.02], false), {
      read,
    });
    await act(async () => undefined);
    expect(text()).toContain('Luna');
    expect(read).not.toHaveBeenCalled();
    expect(text()).not.toMatch(/Calculating|Retry/);
    expect(thisReply()).toBeUndefined();
    expect(conversation()).toBeUndefined();
  });

  it('keeps the child subtotal, histogram, and tokens without Retry when the parent is inaccessible', () => {
    const read = vi.fn<ReadConversationCost>();
    render({ ...reply, costUsd: 2 }, '$r2', undefined, { read });
    act(() =>
      read.mock.calls[0]![1]({
        status: 'unavailable',
        cost: thread([1, 2], false, [{ input: 10 }, { input: 20 }]),
      })
    );
    expect(metric(conversation(), 'Cost')).toBe('≥ $3.00 2 loaded replies');
    expect(bars()).toHaveLength(2);
    expect(metric(conversation(), 'Tokens')).toBe('≥ 30 2 loaded replies');
    openBreakdown();
    expect(legend(tokenBreakdown())).toEqual(['Input 30 100.0%']);
    expect(text()).not.toContain('Retry');
  });

  it('shows only the reply price when conversation history is inaccessible', () => {
    const read = vi.fn<ReadConversationCost>();
    render({ costUsd: 5 }, '$r1', undefined, { read });
    act(() => read.mock.calls[0]![1]({ status: 'unavailable' }));
    expect(metric(thisReply(), 'Cost')).toBe('$5.00');
    expect(conversation()).toBeUndefined();
  });

  it('keeps the stale price out of the subtotal when a shallow read finds an unpriced replacement', () => {
    const sender = '@mindroom_agent:example.org';
    const priced = new MatrixEvent({
      type: 'm.room.message',
      event_id: '$r1',
      sender,
      origin_server_ts: 1,
      content: {
        msgtype: 'm.text',
        body: 'Reply',
        'io.mindroom.ai_run': { version: 1, cost: { usd: 5 } },
      },
    });
    const unpriced = new MatrixEvent({
      ...priced.event,
      event_id: '$unpriced',
      origin_server_ts: 2,
      content: {
        'm.relates_to': { rel_type: RelationType.Replace, event_id: '$r1' },
        'm.new_content': { msgtype: 'm.text', body: 'Unpriced reply' },
      },
    });
    const cost = summarizeThreadConversationCost([priced], {
      historyComplete: false,
      isTrustedSender: (id) => id === sender,
      getEdits: () => [unpriced],
    });
    expect(cost).toBeUndefined();

    const read = vi.fn<ReadConversationCost>();
    render({ costUsd: 5 }, '$r1', undefined, { read });
    act(() => read.mock.calls[0]![1]({ status: 'failed', cost }));
    expect(metric(thisReply(), 'Cost')).toBe('$5.00');
    expect(metric(conversation(), 'Cost')).toBeUndefined();
    expect(conversation()?.querySelector('button')?.textContent).toBe('Retry');
  });

  it('renders cached cost before the reopened dialog subscribes', () => {
    const read = vi.fn<ReadConversationCost>();
    const cost = thread([0.08, 0.046]);
    const reopened = renderToStaticMarkup(
      <ThreadConversationCostProvider value={{ read, peek: () => ({ cost }) }}>
        <ReplyDetails info={reply} eventId="$r2" />
      </ThreadConversationCostProvider>
    );
    expect(read).not.toHaveBeenCalled();
    expect(reopened).toContain('Through this reply');
    expect(reopened).toContain('$0.13');
    expect(reopened).not.toContain('Calculating…');
  });

  it('requests history and shows the loading, retry, and exact states from its owner', () => {
    const read = vi.fn<ReadConversationCost>();
    const initial = renderToStaticMarkup(
      <ThreadConversationCostProvider value={{ read }}>
        <ReplyDetails info={reply} eventId="$r2" />
      </ThreadConversationCostProvider>
    );
    expect(initial).toContain('role="status">Calculating…');
    const partial = thread([0, 0.046], false);
    render(reply, '$r2', partial, { read });
    expect(read).toHaveBeenCalledTimes(1);
    const publish = read.mock.calls[0]![1];
    act(() => publish({ cost: partial, status: 'loading' }));
    expect(metric(thisReply(), 'Cost')).toBe('$0.0051');
    expect(conversation()?.querySelector('[role="status"]')?.textContent).toBe('Calculating…');
    expect(conversation()?.textContent).not.toContain('≥');
    act(() => publish({ cost: partial, status: 'failed' }));
    expect(metric(conversation(), 'Cost')).toBe('≥ $0.046 2 loaded replies');
    const retry = conversation()?.querySelector('button');
    expect(retry?.textContent).toBe('Retry');
    act(() => retry?.click());
    expect(read.mock.calls[0]![0].aborted).toBe(true);
    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls[1]![2]).toEqual({ bypassCache: true });
    act(() => read.mock.calls[1]![1]({ cost: thread([0.08, 0.046]) }));
    expect(metric(conversation(), 'Cost')).toBe('$0.13 2 replies');
    expect(conversation()?.textContent).not.toContain('≥');
  });

  it('keeps a lower bound numeric for tiny totals', () => {
    render(reply, '$r2', thread([0.00001, 0.00003], false));

    expect(conversation()?.textContent).toContain('≥ $0.00004');
  });

  it('does not fall back to the selected reply’s supersedable cost when history is incomplete', () => {
    const sender = '@mindroom_agent:example.org';
    const priced = new MatrixEvent({
      type: 'm.room.message',
      event_id: '$reply',
      sender,
      origin_server_ts: 1,
      content: {
        msgtype: 'm.text',
        body: 'Reply',
        'io.mindroom.ai_run': { version: 1, cost: { usd: 1 } },
      },
    });
    const pending = new MatrixEvent({
      type: 'm.room.encrypted',
      event_id: '$pending',
      sender,
      origin_server_ts: 2,
      content: { 'm.relates_to': { rel_type: RelationType.Replace, event_id: '$reply' } },
    });
    const cost = summarizeThreadConversationCost([priced], {
      historyComplete: false,
      isTrustedSender: (id) => id === sender,
      getEdits: () => [pending],
    });
    render({ ...reply, costUsd: 1 }, '$reply', cost, { status: 'failed' });
    expect(metric(thisReply(), 'Cost')).toBe('$1.00');
    expect(metric(conversation(), 'Cost')).toContain('≥ $0.00');
    expect(conversation()?.textContent).not.toContain('≥ $1.00');
  });

  it('shows both loaded replies and unknown spend when a loaded reply was cancelled without a price', () => {
    const sender = '@mindroom_agent:example.org';
    const events = [undefined, 1, 2].map(
      (usd, index) =>
        new MatrixEvent({
          type: 'm.room.message',
          event_id: `$r${index}`,
          sender,
          content: {
            'io.mindroom.ai_run': {
              version: 1,
              ...(usd === undefined ? { status: 'cancelled' } : { cost: { usd } }),
            },
          },
        })
    );
    const cost = summarizeThreadConversationCost(events, {
      historyComplete: false,
      isTrustedSender: (id) => id === sender,
    });
    render({ ...reply, costUsd: 2 }, '$r2', cost, { status: 'failed' });
    expect(conversation()?.textContent).toContain('2 loaded replies · some spend unknown');
  });

  it('shows only the reply cost outside a thread', () => {
    render(reply, '$r3');

    expect(metric(thisReply(), 'Cost')).toBe('$0.0051');
    expect(conversation()).toBeUndefined();
    expect(histogram()).toBeNull();
  });

  it.each([
    [{ usd: '0.0051' }, '$0.0051', ''],
    [{ subagents_usd: '0.42' }, '$0.42 Sub-agents', ''],
    [{ workflows_usd: '0' }, '$0.00 Workflows', ''],
    [{ usd: '0.0051', subagents_usd: '0.42' }, '$0.43', 'Direct$0.0051Sub-agents$0.42'],
    [{ usd: '0.0051', workflows_usd: '0.0012' }, '$0.0063', 'Direct$0.0051Workflows$0.0012'],
    [
      { subagents_usd: '0.0000014', workflows_usd: '0.0000014' },
      '$0.000002',
      'Sub-agents$0.0000014Workflows$0.0000014',
    ],
    [
      { usd: '0.0051', subagents_usd: '0.42', workflows_usd: '0.03' },
      '$0.46',
      'Direct$0.0051Sub-agents$0.42Workflows$0.03',
    ],
  ] as const)(
    'matches the reply headline and histogram for costs %j',
    (amounts, value, breakdown) => {
      const { events, cost } = costThread([{ cost: { usd: '0.0034' } }, { cost: amounts }]);
      render(getAiRunInfo(events[1]!.getContent())!, '$r2', cost);

      expect(metric(thisReply(), 'Cost')).toBe(value);
      expect(thisReply()?.querySelector('dl:nth-of-type(2)')?.textContent ?? '').toBe(breakdown);
      expect(bars()[1]?.textContent).toBe(`Reply 2: ${value.split(' ')[0]}`);
    }
  );

  it('shows token totals and history states when the selected reply has no cost', () => {
    const { events, cost } = costThread([
      { cost: { usd: 10 } },
      { usage: { output_tokens: 17 } },
      { usage: { output_tokens: 25 } },
    ]);
    const read = vi.fn<ReadConversationCost>();
    render(getAiRunInfo(events[2]!.getContent())!, '$r3', undefined, { read });
    expect(metric(thisReply(), 'Tokens')).toBe('25');
    expect(metric(thisReply(), 'Cost')).toBeUndefined();
    expect(conversation()?.querySelector('[role="status"]')?.textContent).toBe('Calculating…');
    act(() => read.mock.calls[0]![1]({ status: 'failed' }));
    const retry = conversation()?.querySelector('button');
    expect(retry?.textContent).toBe('Retry');
    act(() => retry?.click());
    act(() => read.mock.calls[1]![1]({ cost }));
    expect(metric(conversation(), 'Tokens')).toBe('42 2 replies');
    expect(metric(conversation(), 'Cost')).toBeUndefined();
    expect(histogram()).toBeNull();
  });

  it('shows cost totals but no token breakdown when the selected reply has no tokens', () => {
    const { events, cost } = costThread([{ usage: { output_tokens: 17 } }, { cost: { usd: 6 } }]);
    render(getAiRunInfo(events[1]!.getContent())!, '$r2', cost);
    expect(metric(thisReply(), 'Cost')).toBe('$6.00');
    expect(metric(thisReply(), 'Tokens')).toBeUndefined();
    expect(metric(conversation(), 'Cost')).toBe('$6.00 1 reply');
    expect(metric(conversation(), 'Tokens')).toBeUndefined();
    expect(tokenBreakdown()).toBeNull();
  });

  it("draws each reply's cost with this reply highlighted", () => {
    render(reply, '$r3', thread([0.0012, 0.0034, 0.0051, 0.0026]));

    expect(
      bars().map((bar) => [
        bar.textContent,
        bar.getAttribute('data-position'),
        bar.getAttribute('aria-current'),
      ])
    ).toEqual([
      ['Reply 1: $0.0012', 'earlier', null],
      ['Reply 2: $0.0034', 'earlier', null],
      ['Reply 3: $0.0051', 'current', 'true'],
      ['Reply 4: $0.0026', 'later', null],
    ]);
    expect(chartHeader()?.firstElementChild?.textContent).toBe('Cost by reply');
    expect(caption()).toEqual(['This reply · 3 of 4']);
  });

  /** Bars 8px wide with 2px gaps, the first at the left or, right to left, at the right. */
  const placeBars = (direction: 'ltr' | 'rtl') =>
    bars().forEach((bar, offset) => {
      const left = direction === 'ltr' ? offset * 10 : 30 - offset * 10;
      bar.getBoundingClientRect = () => ({ left, right: left + 8 }) as DOMRect;
    });

  it('names the reply under the pointer in the caption', () => {
    render(reply, '$r3', thread([0.0012, 0.0034, 0.0051, 0.0026]));
    placeBars('ltr');

    pointer(histogram()!, 'pointermove', 15, 'mouse');
    expect(caption()).toEqual(['Reply 2: $0.0034']);
    expect(bars().map((bar) => bar.hasAttribute('data-pointed'))).toEqual([
      false,
      true,
      false,
      false,
    ]);

    pointer(histogram()!, 'pointerout', 15, 'mouse');
    expect(caption()).toEqual(['This reply · 3 of 4']);

    // A tap keeps its reply named after the finger lifts, until it points past the bars.
    pointer(histogram()!, 'pointerdown', 35, 'touch');
    pointer(histogram()!, 'pointerout', 35, 'touch');
    expect(caption()).toEqual(['Reply 4: $0.0026']);
    pointer(histogram()!, 'pointermove', 45, 'touch');
    expect(caption()).toEqual(['This reply · 3 of 4']);

    // A finger that starts scrolling the dialog over the bars leaves none named.
    pointer(histogram()!, 'pointerdown', 15, 'touch');
    pointer(histogram()!, 'pointercancel', 15, 'touch');
    expect(caption()).toEqual(['This reply · 3 of 4']);
  });

  it('keeps naming the pointed reply as the thread changes, and forgets a redacted one', () => {
    render(reply, '$r3', thread([0.0012, 0.0034, 0.0051, 0.0026]));
    placeBars('ltr');
    pointer(histogram()!, 'pointerdown', 35, 'touch');
    expect(caption()).toEqual(['Reply 4: $0.0026']);

    // A new reply arrives: the tapped reply stays named.
    render(reply, '$r3', thread([0.0012, 0.0034, 0.0051, 0.0026, 0.0018]));
    expect(caption()).toEqual(['Reply 4: $0.0026']);

    // The tapped reply is redacted: the caption falls back to this reply.
    render(reply, '$r3', thread([0.0012, 0.0034, 0.0051]));
    expect(caption()).toEqual(['This reply · 3 of 3']);
  });

  it('names the pointed reply when the bars run right to left', () => {
    render(reply, '$r3', thread([0.0012, 0.0034, 0.0051, 0.0026]));
    placeBars('rtl');

    pointer(histogram()!, 'pointermove', 3, 'mouse');
    expect(caption()).toEqual(['Reply 4: $0.0026']);
    pointer(histogram()!, 'pointermove', 31, 'mouse');
    expect(caption()).toEqual(['Reply 1: $0.0012']);
  });

  it('numbers no replies while older ones are not loaded', () => {
    render(reply, '$r3', thread([0.0012, 0.0034, 0.0051, 0.0026], false));

    expect(bars().map((bar) => bar.textContent)).toEqual([
      '$0.0012',
      '$0.0034',
      '$0.0051',
      '$0.0026',
    ]);
    expect(caption()).toEqual(['This reply']);
  });

  it('draws no histogram for the only priced reply', () => {
    render(reply, '$r1', thread([0.0051]));

    expect(histogram()).toBeNull();
  });

  it('draws a window of bars around this reply in long threads', () => {
    render(reply, '$r50', thread(Array.from({ length: 60 }, () => 0.001)));

    expect(bars()).toHaveLength(40);
    expect(bars()[0]!.textContent).toBe('Reply 21: $0.001');
    expect(bars()[39]!.textContent).toBe('Reply 60: $0.001');
    expect(caption()).toEqual(['This reply · 50 of 60', '21–60']);
  });

  it('shows what the tokens were spent on', () => {
    render(reply);

    expect(metric(thisReply(), 'Tokens')).toBe('1,705');
    expect(conversation()).toBeUndefined();
    expect(legend(thisReply())).toEqual([
      'From cache 1,408 82.6%',
      'Uncached input 266 15.6%',
      'Output 31 1.8%',
    ]);
    expect(thisReply()?.querySelector('li')?.getAttribute('aria-label')).toBe(
      'From cache 1,408 · 82.6%'
    );
  });

  it('splits the new input into cache writes and the rest when the writes are counted', () => {
    render({ ...reply, cacheWriteTokens: 200 });

    expect(metric(thisReply(), 'Tokens')).toBe('1,705');
    expect(legend(thisReply())).toEqual([
      'From cache 1,408 82.6%',
      'Written to cache 200 11.7%',
      'Not cached 66 3.9%',
      'Output 31 1.8%',
    ]);
  });

  it("keeps the conversation headline compact and each breakdown count exact", () => {
    const earlier = { cacheRead: 52_000_000, cacheWrite: 8_000_000, input: 1_000_000 };
    const shown = { cacheRead: 100_000, cacheWrite: 300_000, newInput: 100_000, output: 200_000 };
    render(reply, '$r2', thread([0.01, 0.02], true, [earlier, shown]));
    expect(metric(thisReply(), 'Tokens')).toBe('1,705');
    expect(metric(conversation(), 'Tokens')).toBe('61.7M 2 replies');
    expect(tokenBreakdown()?.open).toBe(false);
    openBreakdown();
    expect(tokenBreakdown()?.open).toBe(true);
    expect(legend(tokenBreakdown())).toEqual([
      'From cache 52,100,000 84.4%',
      'Written to cache 8,300,000 13.5%',
      'Uncached input 100,000 0.2%',
      'Input 1,000,000 1.6%',
      'Output 200,000 0.3%',
    ]);
    expect(metric(thisReply(), 'Tokens')).toBe('1,705');
  });

  it("gives the conversation's tokens exactly, as a lower bound, while older replies are not loaded", () => {
    render(reply, '$r2', thread([0.01, 0.02], false, [{ input: 1_000_000 }, { output: 499_999 }]));
    expect(metric(conversation(), 'Tokens')).toBe('≥ 1,499,999 2 loaded replies');
    openBreakdown();
    expect(legend(tokenBreakdown())).toEqual(['Input 1,000,000 66.7%', 'Output 499,999 33.3%']);
  });

  it("shows only this reply's tokens when history has no token count through it", () => {
    render(reply, '$r3', thread([0.01, 0.02, 0.03], true, [{ output: 5 }, { output: 5 }]));
    expect(metric(thisReply(), 'Tokens')).toBe('1,705');
    expect(metric(conversation(), 'Tokens')).toBeUndefined();
    expect(tokenBreakdown()).toBeNull();
  });

  it('shows exact counts and shares for tiny context slices without hitting the meter', () => {
    render({
      contextInputTokens: 200_000,
      contextWindowTokens: 250_000,
      contextCacheReadInputTokens: 199_750,
      contextUncachedInputTokens: 250,
    });

    const context = section('Context window');
    const disclosure = context?.querySelector('details');
    const summary = disclosure?.querySelector('summary');
    expect(summary?.textContent).toBe('200,000 of 250,000 · 80.0%');
    expect(disclosure?.open).toBe(false);
    summary?.focus();
    expect(document.activeElement).toBe(summary);
    act(() => summary?.click());
    expect(disclosure?.open).toBe(true);
    expect(legend(disclosure)).toEqual(['From cache 199,750 79.9%', 'Uncached input 250 0.1%']);
    expect(context?.querySelector('[role="img"]')?.getAttribute('aria-label')).toBe(
      'From cache 199,750 · 79.9%, Uncached input 250 · 0.1%'
    );
  });

  it('shows how full the context window was', () => {
    render(reply);

    expect(section('Context window')?.textContent).toContain('51,663 of 258,000 · 20.0%');
    // Without a legend, the bar names its parts to screen readers.
    expect(
      section('Context window')?.querySelector('[role="img"]')?.getAttribute('aria-label')
    ).toBe('From cache 49,886 · 19.3%, Uncached input 1,777 · 0.7%');
    expect(thisReply()?.querySelector('[role="img"]')).toBeNull();
  });

  it('sums up the run activity in one line', () => {
    render(reply);

    expect(text()).toContain('2 tool calls');
    expect(text()).toContain('First token 412 ms');
    expect(text()).not.toContain('Speed');
  });

  it('shows streaming speed even when it is the only activity detail', () => {
    render({ outputTokensPerSecond: 68.4 });

    expect(text()).toContain('Speed 68 tok/s');
    expect(thisReply()).toBeUndefined();
    expect(conversation()).toBeUndefined();
  });

  it('isolates the speed value from right-to-left text', () => {
    container.dir = 'rtl';
    render({ outputTokensPerSecond: 68.4 });

    expect(container.querySelector('bdi[dir="ltr"]')?.textContent).toBe('68 tok/s');
  });

  it('keeps identifiers in collapsed technical details', () => {
    render(reply);
    const details = [...container.querySelectorAll('details')].find(
      (item) => item.querySelector('summary')?.textContent === 'Technical details'
    );

    expect(details?.open).toBe(false);
    expect(
      Object.fromEntries(
        [...(details?.querySelectorAll('dt') ?? [])].map((term) => [
          term.textContent,
          term.nextElementSibling?.textContent,
        ])
      )
    ).toEqual({
      'Configured model': 'luna',
      'Run ID': 'run-123',
      'Session ID': 'session-456',
    });
  });

  it('reports whether an AiRunInfo has at least one renderable detail section', () => {
    expect(hasRenderableAiRunDetails({})).toBe(false);
    expect(hasRenderableAiRunDetails({ status: 'completed' })).toBe(false);
    expect(hasRenderableAiRunDetails({ status: 'cached' })).toBe(false);
    expect(hasRenderableAiRunDetails({ status: 'interrupted' })).toBe(false);
    expect(hasRenderableAiRunDetails({ inputTokens: 0, outputTokens: 0 })).toBe(false);

    expect(
      hasRenderableAiRunDetails({
        modelDisplayName: 'Gemini 4 Neon',
        modelProvider: 'openrouter',
        modelId: 'google/gemini-4-neon',
        modelConfig: 'gemini4_neon',
      })
    ).toBe(true);
    expect(hasRenderableAiRunDetails({ status: 'error' })).toBe(true);
    expect(hasRenderableAiRunDetails({ status: 'cancelled' })).toBe(true);
    expect(hasRenderableAiRunDetails({ costUsd: 0 })).toBe(true);
    expect(hasRenderableAiRunDetails({ subagentsCostUsd: 0.01 })).toBe(true);
    expect(hasRenderableAiRunDetails({ workflowsCostUsd: 0.01 })).toBe(true);
    expect(hasRenderableAiRunDetails({ outputTokens: 12 })).toBe(true);
    expect(hasRenderableAiRunDetails({ contextInputTokens: 100, contextWindowTokens: 4000 })).toBe(
      true
    );
    expect(hasRenderableAiRunDetails({ toolCount: 0 })).toBe(true);
    expect(hasRenderableAiRunDetails({ timeToFirstToken: 0.42 })).toBe(true);
    expect(hasRenderableAiRunDetails({ outputTokensPerSecond: 68.4 })).toBe(true);
    expect(hasRenderableAiRunDetails({ modelConfig: 'default' })).toBe(true);
    expect(hasRenderableAiRunDetails({ runId: 'run-1' })).toBe(true);
    expect(hasRenderableAiRunDetails({ sessionId: 'session-1' })).toBe(true);
    expect(
      hasRenderableAiRunDetails({
        error: {
          kind: 'stream_stalled',
          title: 'Model stopped responding',
          summary: 'Provider sent no data.',
          retryable: true,
        },
      })
    ).toBe(true);
  });

  it('shows a compact error detail line inside technical details when info.error is present', () => {
    render({
      status: 'error',
      runId: 'run-err-1',
      error: {
        kind: 'rate_limited',
        title: 'Rate limit reached',
        summary: 'Too many requests.',
        code: 'rate_limited',
        statusCode: 429,
        retryable: true,
      },
    });

    const details = container.querySelector('details');
    expect(details).not.toBeNull();
    expect(
      Object.fromEntries(
        [...(details?.querySelectorAll('dt') ?? [])].map((term) => [
          term.textContent,
          term.nextElementSibling?.textContent,
        ])
      )
    ).toEqual({
      'Run ID': 'run-err-1',
      Error: 'Rate limit reached · 429 · rate_limited · Too many requests.',
    });
  });
});
