// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { within } from '@testing-library/dom';
import { getDefaultStore } from 'jotai';
import {
  EventType,
  MatrixEvent,
  MsgType,
  type IContent,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import type { Opts as LinkifyOpts } from 'linkifyjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClientConfigProvider } from '../../config/useClientConfig';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import type { AiRunErrorInfo } from '../../matrix/protocol/aiRun';
import { INTERACTIVE_INSTRUCTION_TEXT } from '../../matrix/protocol/interactiveQuestion';
import { getSettings, settingsAtom } from '../../preferences/settings';
import { isText, type ChildNode } from 'domhandler';
import { sanitizeText } from '../../rich-text/sanitize';
import { getReplySlot, parseRenderedHtml } from '../agent-run/replyDom';
import {
  collapseRestartMarkersDom,
  stripTrailingRunErrorDom,
  stripTrailingRunErrorText,
} from '../agent-run/runErrorHtml';
import { isDomElementNode } from '../agent-run/toolRefDom';
import { LINKIFY_OPTS } from '../html/react-custom-html-parser';
import { createCanvasPlacementSlots } from '../canvas/canvasPlacementSlots';
import { InlineCanvasPlacementContext } from '../canvas/inlineCanvasPlacement';
import {
  InlineSecretRequestsContext,
  NO_INLINE_SECRET_REQUESTS,
  createDrawnSecretRequests,
  type InlineSecretRequestPlan,
} from '../inlineSecretRequests';
import { liveDocsContent } from '../live/useLiveReplyContent';
import { RenderMessageContent } from './RenderMessageContent';

const VIEWER = '@reader:example.org';
const AGENT = '@mindroom_dev:example.org';
const HUMAN = '@colleague:example.org';
const ROOM_ID = '!room:example.org';

const serializeDom = (nodes: readonly ChildNode[]): string =>
  nodes
    .map((node) => {
      const slot = getReplySlot(node);
      if (slot?.kind === 'restartSeam') return `<restart-seam count="${slot.count}"/>`;
      if (isText(node)) return sanitizeText(node.data);
      if (!isDomElementNode(node)) return '';
      const attrs = Object.entries(node.attribs)
        .map(([name, value]) => ` ${name}="${sanitizeText(value)}"`)
        .join('');
      return node.name === 'br'
        ? `<br${attrs}>`
        : `<${node.name}${attrs}>${serializeDom(node.children)}</${node.name}>`;
    })
    .join('');

const stripTrailingRunErrorHtml = (html: string, error: AiRunErrorInfo) => {
  const result = stripTrailingRunErrorDom(parseRenderedHtml(html, {}), error);
  return { html: serializeDom(result.nodes), stripped: result.stripped };
};

const collapseRestartMarkersHtml = (html: string) => {
  const result = collapseRestartMarkersDom(parseRenderedHtml(html, {}));
  return { html: serializeDom(result.nodes), hasRestartSeam: result.hasRestartSeam };
};

const STALLED_FALLBACK =
  '[mindroom_dev] ⚠️ OpenRouter sent no data for 5 min (retried once automatically).';

const STALLED_ERROR: AiRunErrorInfo = {
  kind: 'stream_stalled',
  title: 'Model stopped responding',
  summary: 'OpenRouter sent no data for 5 min (retried once automatically).',
  code: 'stream_stalled',
  statusCode: 504,
  provider: 'OpenRouter',
  retryable: true,
  action: 'continue',
  fallback: STALLED_FALLBACK,
};

const RATE_LIMITED_FALLBACK =
  "⏱️ Rate limit reached — Neon hit OpenRouter's rate limit after automatic retries.";

const RATE_LIMITED_ERROR: AiRunErrorInfo = {
  kind: 'rate_limited',
  title: 'Rate limit reached',
  summary: "Neon hit OpenRouter's rate limit after automatic retries.",
  statusCode: 429,
  provider: 'OpenRouter',
  retryable: true,
  action: 'retry',
  fallback: RATE_LIMITED_FALLBACK,
};

const QUOTA_EXHAUSTED_FALLBACK =
  "💳 Account quota reached — OpenRouter rejected this request because the account's quota or credits are exhausted.";

const QUOTA_EXHAUSTED_ERROR: AiRunErrorInfo = {
  kind: 'quota_exhausted',
  title: 'Account quota reached',
  summary: "OpenRouter rejected this request because the account's quota or credits are exhausted.",
  code: 'quota_exhausted',
  statusCode: 402,
  provider: 'OpenRouter',
  retryable: false,
  fallback: QUOTA_EXHAUSTED_FALLBACK,
};

const MISSING_KEY_FALLBACK =
  "🔑 No AI provider key is set up yet, so I can't reply. Open the MindRoom dashboard, choose **Connect your AI provider**, paste your key, then send your message again.";

const MISSING_KEY_ERROR: AiRunErrorInfo = {
  kind: 'missing_api_key',
  title: 'No AI provider key configured',
  summary:
    "No AI provider key is set up yet, so I can't reply. Open the MindRoom dashboard, choose Connect your AI provider, paste your key, then send your message again.",
  code: 'missing_api_key',
  retryable: false,
  fallback: MISSING_KEY_FALLBACK,
};

describe('runErrorHtml transforms', () => {
  it('deduplicates exact fallback copy in both plain text and HTML, including markdown and arbitrary copy', () => {
    const cases: Array<{ name: string; plain: string; html: string; error: AiRunErrorInfo }> = [
      {
        name: '[agent] prefixed fallback',
        plain: STALLED_FALLBACK,
        html: `<p>${STALLED_FALLBACK}</p>`,
        error: STALLED_ERROR,
      },
      {
        name: '[team] prefixed fallback',
        plain: `[team] ${RATE_LIMITED_FALLBACK}`,
        html: `<p>[team] ${RATE_LIMITED_FALLBACK}</p>`,
        error: { ...RATE_LIMITED_ERROR, fallback: `[team] ${RATE_LIMITED_FALLBACK}` },
      },
      {
        name: 'quota_exhausted emoji fallback',
        plain: QUOTA_EXHAUSTED_FALLBACK,
        html: `<p>${QUOTA_EXHAUSTED_FALLBACK}</p>`,
        error: QUOTA_EXHAUSTED_ERROR,
      },
      {
        name: 'authentication_failed title: summary fallback',
        plain: '❌ Authentication failed (OpenRouter): Invalid API key',
        html: '<p>❌ Authentication failed (OpenRouter): Invalid API key</p>',
        error: {
          kind: 'authentication_failed',
          title: 'Authentication failed (OpenRouter)',
          summary: 'Invalid API key',
          statusCode: 401,
          provider: 'OpenRouter',
          retryable: false,
          fallback: '❌ Authentication failed (OpenRouter): Invalid API key',
        },
      },
      {
        name: 'NoteKind.ERROR bold markdown fallback',
        plain: '**[Response interrupted by an error: setup failed]**',
        html: '<p><strong>[Response interrupted by an error: setup failed]</strong></p>',
        error: {
          kind: 'runtime_error',
          title: 'Reply failed',
          summary: 'setup failed',
          retryable: false,
          fallback: '**[Response interrupted by an error: setup failed]**',
        },
      },
      {
        name: 'missing_api_key with bold markdown',
        plain: MISSING_KEY_FALLBACK,
        html: "<p>🔑 No AI provider key is set up yet, so I can't reply. Open the MindRoom dashboard, choose <strong>Connect your AI provider</strong>, paste your key, then send your message again.</p>",
        error: MISSING_KEY_ERROR,
      },
      {
        name: 'headless missing_api_key with inline code and __emphasis__',
        plain:
          "🔑 No AI provider key is set up yet, so I can't reply. Missing key. A `.env` file at __storage/.env__ works too.",
        html: "<p>🔑 No AI provider key is set up yet, so I can't reply. Missing key. A <code>.env</code> file at <strong>storage/.env</strong> works too.</p>",
        error: {
          kind: 'missing_api_key',
          title: 'No AI provider key configured',
          summary: "No AI provider key is set up yet, so I can't reply.",
          code: 'missing_api_key',
          retryable: false,
          fallback:
            "🔑 No AI provider key is set up yet, so I can't reply. Missing key. A `.env` file at __storage/.env__ works too.",
        },
      },
      {
        name: 'future backend copy change independent of title and summary',
        plain: '🔌 Upstream stream closed before tokens arrived.',
        html: '<p>🔌 Upstream stream closed before tokens arrived.</p>',
        error: {
          ...STALLED_ERROR,
          fallback: '🔌 Upstream stream closed before tokens arrived.',
        },
      },
    ];

    for (const testCase of cases) {
      expect(stripTrailingRunErrorHtml(testCase.html, testCase.error), testCase.name).toEqual({
        html: '',
        stripped: true,
      });
      expect(stripTrailingRunErrorText(testCase.plain, testCase.error), testCase.name).toEqual({
        body: '',
        stripped: true,
      });
    }
  });

  it('strips only the trailing fallback paragraph and preserves earlier streamed paragraphs', () => {
    const html =
      '<p>First paragraph of progress.</p>' +
      '<p>Second paragraph before failure.</p>' +
      `<p>${STALLED_FALLBACK}</p>`;

    expect(stripTrailingRunErrorHtml(html, STALLED_ERROR)).toEqual({
      html: '<p>First paragraph of progress.</p><p>Second paragraph before failure.</p>',
      stripped: true,
    });
  });

  it('never strips trailing text that does not match fallback', () => {
    const cases = [
      '<p>Partial answer that should stay visible.</p>',
      '<p>OpenRouter sent no data for 5 min (retried once automatically).</p>',
      '<p>⚠️ OpenRouter sent no data for 5 min (retried once automatically).</p>',
      '<p>⚠️ Note: earlier we saw OpenRouter sent no data for 5 min (retried once automatically). Please check the logs.</p>',
      '<p>[status] Logged error: OpenRouter sent no data for 5 min (retried once automatically). Next step is to inspect metrics.</p>',
    ];

    for (const html of cases) {
      expect(stripTrailingRunErrorHtml(html, STALLED_ERROR), html).toEqual({
        html,
        stripped: false,
      });
    }

    expect(
      stripTrailingRunErrorText('Earlier line.\n\nDifferent trailing paragraph.', STALLED_ERROR)
    ).toEqual({
      body: 'Earlier line.\n\nDifferent trailing paragraph.',
      stripped: false,
    });
  });

  it('matches error.summary verbatim on legacy payloads without fallback and does not strip arbitrary text', () => {
    const legacyError: AiRunErrorInfo = {
      kind: 'stream_stalled',
      title: 'Model stopped responding',
      summary: 'OpenRouter sent no data for 5 min (retried once automatically).',
      retryable: true,
      action: 'continue',
    };

    expect(
      stripTrailingRunErrorHtml(
        '<p>OpenRouter sent no data for 5 min (retried once automatically).</p>',
        legacyError
      )
    ).toEqual({ html: '', stripped: true });
    expect(
      stripTrailingRunErrorText(
        'OpenRouter sent no data for 5 min (retried once automatically).',
        legacyError
      )
    ).toEqual({ body: '', stripped: true });

    const prefixed = '<p>⚠️ OpenRouter sent no data for 5 min (retried once automatically).</p>';
    expect(stripTrailingRunErrorHtml(prefixed, legacyError)).toEqual({
      html: prefixed,
      stripped: false,
    });

    const unrelated = '<p>Partial output that stays visible.</p>';
    expect(stripTrailingRunErrorHtml(unrelated, legacyError)).toEqual({
      html: unrelated,
      stripped: false,
    });
  });

  it('deduplicates bold+italic ***...*** and ___...___ spans against Matrix HTML', () => {
    const redactedError: AiRunErrorInfo = {
      kind: 'authentication_failed',
      title: 'Authentication failed',
      summary: 'API key ***redacted*** failed for ___prod___ (***a*** and ***b***).',
      retryable: false,
    };

    expect(
      stripTrailingRunErrorHtml(
        '<p>API key <em><strong>redacted</strong></em> failed for <em><strong>prod</strong></em> (<em><strong>a</strong></em> and <em><strong>b</strong></em>).</p>',
        redactedError
      )
    ).toEqual({
      html: '',
      stripped: true,
    });
  });

  it('strips trailing fallback paragraph from plain text bodies', () => {
    expect(
      stripTrailingRunErrorText(`Earlier line.\n\n${STALLED_FALLBACK}`, STALLED_ERROR)
    ).toEqual({
      body: 'Earlier line.',
      stripped: true,
    });

    expect(
      stripTrailingRunErrorText(
        'Earlier line.\n\n**[Response interrupted by an error: setup failed]**',
        {
          kind: 'runtime_error',
          title: 'Reply failed',
          summary: 'setup failed',
          retryable: false,
          fallback: '**[Response interrupted by an error: setup failed]**',
        }
      )
    ).toEqual({
      body: 'Earlier line.',
      stripped: true,
    });
  });

  it('collapses standalone and consecutive restart markers without merging across content', () => {
    const consecutive =
      '<p>Before.</p>' +
      '<p><strong>[Response interrupted by service restart]</strong></p>' +
      '<p><strong>[Response interrupted by service restart]</strong></p>' +
      '<p>After.</p>';
    expect(collapseRestartMarkersHtml(consecutive)).toEqual({
      html: '<p>Before.</p><restart-seam count="2"/><p>After.</p>',
      hasRestartSeam: true,
    });

    const separated =
      '<p><strong>[Response interrupted by service restart]</strong></p>' +
      '<p>Middle work.</p>' +
      '<p><strong>[Response interrupted: agent restarted to apply a config change]</strong></p>';
    expect(collapseRestartMarkersHtml(separated)).toEqual({
      html: '<restart-seam count="1"/><p>Middle work.</p><restart-seam count="1"/>',
      hasRestartSeam: true,
    });

    const normal = '<p>Nothing restarted here.</p>';
    expect(collapseRestartMarkersHtml(normal)).toEqual({
      html: normal,
      hasRestartSeam: false,
    });
  });
});

describe('renderAgentMessageContent run error card & restart seam', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  const message = (
    content: IContent,
    {
      sender = AGENT,
      eventId = '$err-1',
      event,
      secrets = NO_INLINE_SECRET_REQUESTS,
      highlightRegex,
      disableRunErrorUi,
      urlPreview,
      linkifyOpts = {},
    }: {
      sender?: string;
      eventId?: string;
      event?: MatrixEvent;
      secrets?: InlineSecretRequestPlan;
      highlightRegex?: RegExp;
      disableRunErrorUi?: boolean;
      urlPreview?: boolean;
      linkifyOpts?: LinkifyOpts;
    } = {}
  ) => {
    const mEvent =
      event ??
      new MatrixEvent({
        type: EventType.RoomMessage,
        room_id: ROOM_ID,
        event_id: eventId,
        sender,
        origin_server_ts: 1000,
        content,
      });
    const room = {
      roomId: ROOM_ID,
      getMyMembership: () => 'join',
      currentState: { maySendEvent: () => true },
      getMember: () => ({ rawDisplayName: 'DevAgent' }),
      getThread: () => undefined,
      getUnfilteredTimelineSet: () => ({}),
      getLiveTimeline: () => ({ getEvents: () => [mEvent] }),
    } as unknown as Room;
    const mx = {
      getUserId: () => VIEWER,
      getRoom: (id: string) => (id === ROOM_ID ? room : null),
      makeTxnId: () => 'txn-1',
      sendMessage: async () => ({ event_id: '$sent' }),
      getUrlPreview: async () => ({
        'og:title': 'Referenced page',
        'og:description': 'Notes from the source.',
      }),
    } as unknown as MatrixClient;

    const node = (
      <ClientConfigProvider value={{}}>
        <MatrixClientProvider value={mx}>
          <InlineSecretRequestsContext value={secrets}>
            <RenderMessageContent
              mEvent={mEvent}
              eventId={eventId}
              roomId={ROOM_ID}
              displayName="DevAgent"
              msgType={String(content.msgtype ?? MsgType.Text)}
              ts={1000}
              highlightRegex={highlightRegex}
              disableRunErrorUi={disableRunErrorUi}
              urlPreview={urlPreview}
              getContent={() => content as never}
              htmlReactParserOptions={{}}
              linkifyOpts={linkifyOpts}
            />
          </InlineSecretRequestsContext>
        </MatrixClientProvider>
      </ClientConfigProvider>
    );
    return { mEvent, node };
  };

  const renderMessage = (...args: Parameters<typeof message>) => {
    const { mEvent, node } = message(...args);
    act(() => root.render(node));
    return mEvent;
  };

  const restart = '**[Response interrupted by service restart]**';
  const restartHtml = '<p><strong>[Response interrupted by service restart]</strong></p>';
  const narrative = 'Checked the build logs first.';
  const thought = 'The logs explain the failure.';
  const toolMarker = (name: string, index: number) => `🔧 \`${name}\` [${index}]`;
  const tool = toolMarker('bash', 1);
  const liveReply = (parts: string[], toolNames = ['bash']) =>
    liveDocsContent({
      md: parts.join('\n\n'),
      status: 'streaming',
      activity: '',
      reasoning: toolNames.length ? thought : '',
      segments: toolNames.length ? [{ start: 0, after_tool: 1 }] : [],
      tools: toolNames.map((tool_name, index) => ({
        type: 'tool_call_completed',
        tool_name,
        tool_call_id: `call_${index + 1}`,
      })),
    });
  const replyHtml = (formatted_body: string): IContent => ({
    msgtype: MsgType.Text,
    body: 'Partial reply',
    format: 'org.matrix.custom.html',
    formatted_body,
  });
  const seams = () => [...container.querySelectorAll('[data-restart-seam]')];
  const restartCounts = () => seams().map((seam) => seam.getAttribute('data-restart-seam'));
  const cogButton = () =>
    container.querySelector<HTMLButtonElement>('[data-tool-calls-fold] button');
  const bulbButton = () => within(container).getByRole('button', { name: 'Thinking' });
  const click = (button: HTMLElement) => act(() => button.click());
  const expectBetween = (boundary: Node) => {
    const pair = seams().slice(-2);
    expect(
      pair[0]!.compareDocumentPosition(boundary) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(
      boundary.compareDocumentPosition(pair[1]!) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  };

  it('keeps adjacent restart notices grouped as the same reply hydrates', () => {
    const event = renderMessage(liveReply([restart, narrative, restart, restart], []));
    expect(restartCounts()).toEqual(['1', '2']);

    renderMessage(liveReply([restart, narrative, restart, tool, restart]), { event });
    const cog = cogButton();
    expect(cog?.getAttribute('aria-expanded')).toBe('false');
    expect(cog?.textContent).toBe('1');
    expect(restartCounts()).toEqual(['1', '2']);
    expect(seams().at(-1)?.textContent).toBe('Service restarted (2×) · context preserved');
    expectBetween(within(container).getByText(narrative));
  });

  it('splits on cog open and recombines on close without replacing either disclosure control', () => {
    renderMessage(liveReply([restart, tool, restart]));
    const cog = cogButton()!;
    const bulb = bulbButton();
    expect(restartCounts()).toEqual(['2']);

    act(() => cog.focus());
    click(cog);
    expect(restartCounts()).toEqual(['1', '1']);
    expectBetween(within(container).getByRole('button', { name: /bash/ }));
    expect(cog.getAttribute('aria-expanded')).toBe('true');
    expect(cog.textContent).toBe('1');

    click(cog);
    expect(restartCounts()).toEqual(['2']);
    expect(within(container).queryByRole('button', { name: /bash/ })).toBeNull();
    expect(cogButton()).toBe(cog);
    expect(bulbButton()).toBe(bulb);
    expect(cog.getAttribute('aria-expanded')).toBe('false');
    expect(cog.textContent).toBe('1');
    expect(document.activeElement).toBe(cog);
  });

  it('recalculates adjacency when the showToolCalls preference changes', () => {
    const store = getDefaultStore();
    const initial = getSettings();
    renderMessage(liveReply([restart, tool, restart]));
    expect(restartCounts()).toEqual(['2']);

    try {
      act(() => store.set(settingsAtom, { ...initial, showToolCalls: true }));
      expect(restartCounts()).toEqual(['1', '1']);
      expectBetween(within(container).getByRole('button', { name: /bash/ }));
      expect(cogButton()).toBeNull();
    } finally {
      act(() => store.set(settingsAtom, initial));
    }
    expect(cogButton()?.textContent).toBe('1');
    expect(restartCounts()).toEqual(['2']);
  });

  it('splits around thinking anchored to an intervening hidden tool', () => {
    renderMessage(liveReply([restart, tool, restart]));
    const cog = cogButton();
    const bulb = bulbButton();
    expect(restartCounts()).toEqual(['2']);

    click(bulb);
    expect(restartCounts()).toEqual(['1', '1']);
    expectBetween(within(container).getByText(thought));
    expect(cog?.getAttribute('aria-expanded')).toBe('false');
    expect(within(container).queryByRole('button', { name: /bash/ })).toBeNull();

    click(bulb);
    expect(within(container).queryByText(thought)).toBeNull();
    expect(restartCounts()).toEqual(['2']);
    expect(cogButton()).toBe(cog);
  });

  it('sums a pre-collapsed pair and later seams as the reply streams', () => {
    const parts = [restart, restart, tool, restart];
    const event = renderMessage(liveReply(parts));
    expect(restartCounts()).toEqual(['3']);

    renderMessage(
      liveReply([...parts, toolMarker('read_file', 2), restart], ['bash', 'read_file']),
      {
        event,
      }
    );
    expect(restartCounts()).toEqual(['4']);
    expect(cogButton()?.textContent).toBe('2');
    click(cogButton()!);
    expect(restartCounts()).toEqual(['2', '1', '1']);
  });

  it('groups across a hidden secret line without releasing its row claim, but not across the shown line', () => {
    const drawn = createDrawnSecretRequests();
    const secret = {
      eventId: '$card',
      agentUserId: AGENT,
      request: {
        kind: 'temporary' as const,
        requestId: 'req-1',
        requesterId: VIEWER,
        env: 'EXAMPLE_TOKEN',
        keep: { memory: 900 },
        kept: 'memory' as const,
        reason: 'To check build logs',
        status: 'saved' as const,
        expiresAt: 0,
      },
    };
    const requestTool = 'request_temporary_secret';
    renderMessage(liveReply([restart, toolMarker(requestTool, 1), restart], [requestTool]), {
      secrets: {
        ...NO_INLINE_SECRET_REQUESTS,
        byReply: new Map([['$err-1', new Map([['call_1', secret]])]]),
        drawn,
      },
    });
    const hiddenClaim = drawn.claimOf('$card');
    expect(hiddenClaim?.hidden).toBe(true);
    expect(restartCounts()).toEqual(['2']);
    expect(
      seams()[0]?.nextElementSibling?.matches('div[hidden]:not([data-restart-seam-source])')
    ).toBe(true);

    const cog = cogButton()!;
    click(cog);
    expect(restartCounts()).toEqual(['1', '1']);
    expectBetween(container.querySelector('[data-secret-request-line="saved"]')!);
    expect(drawn.claimOf('$card')).toEqual({ drawer: hiddenClaim?.drawer, hidden: false });

    click(cog);
    expect(restartCounts()).toEqual(['2']);
    expect(drawn.claimOf('$card')?.drawer).toBe(hiddenClaim?.drawer);
    expect(drawn.claimOf('$card')?.hidden).toBe(true);
  });

  it('keeps a visible compaction seam between restarts even with the cog closed', () => {
    renderMessage({
      ...liveReply([restart, tool, restart]),
      'io.mindroom.live_compactions': [
        { id: 'cmp', phase: 'mid_turn', status: 'success', after_tool: 1, before_tokens: 500 },
      ],
    });
    expect(cogButton()?.getAttribute('aria-expanded')).toBe('false');
    expect(restartCounts()).toEqual(['1', '1']);
    expectBetween(container.querySelector('[data-compaction-seam]')!);
  });

  it('keeps a placed QuestionCard between restarts', () => {
    renderMessage({
      ...replyHtml(
        `${restartHtml}<p>Continue?</p><ol><li>✅ Yes</li></ol>` +
          `<p>${INTERACTIVE_INSTRUCTION_TEXT}</p>${restartHtml}`
      ),
      'io.mindroom.interactive': { question_text: 'Continue?', options: { '✅': 'Yes' } },
    });
    expect(restartCounts()).toEqual(['1', '1']);
    expectBetween(container.querySelector('[data-question-card]')!);
  });

  it('keeps a RunErrorCard outside its reply body and separate from the next reply', () => {
    const failed = message({
      ...replyHtml(restartHtml),
      'io.mindroom.ai_run': { version: 1, status: 'error', error: STALLED_ERROR },
    });
    const next = message(replyHtml(restartHtml), { eventId: '$next' });
    act(() =>
      root.render(
        <>
          {failed.node}
          {next.node}
        </>
      )
    );
    expect(restartCounts()).toEqual(['1', '1']);
    expectBetween(container.querySelector('[data-run-error-card="open"]')!);
  });

  it('keeps an InlineCanvasAnswerSlot between restarts', () => {
    const slots = createCanvasPlacementSlots();
    const canvas = new MatrixEvent({ event_id: '$canvas' });
    const notices = new Map([['$canvas', canvas]]);
    const link = '<a href="https://matrix.to/#/%21room%3Aexample.org/%24canvas">Canvas</a>';
    const { node } = message(replyHtml(`${restartHtml}<p>${link}</p>${restartHtml}`));
    act(() =>
      root.render(
        <InlineCanvasPlacementContext
          value={{ byReply: new Map([['$err-1', notices]]), notices, slots }}
        >
          {node}
        </InlineCanvasPlacementContext>
      )
    );
    expect(restartCounts()).toEqual(['1', '1']);
    const slot = slots.locationOf('$canvas');
    expect(typeof slot === 'object' && slot.kind).toBe('answer');
    if (typeof slot === 'object') expectBetween(slot.node);
  });

  it.each([
    ['paragraph text', '<p>Middle text</p>', 'p'],
    ['a link', '<a href="https://example.org/">Source</a>', 'a'],
    ['an image', '<img src="mxc://example.org/image" alt="Status" />', 'img'],
    ['a code block', '<pre><code>echo ok</code></pre>', 'pre'],
    ['a horizontal rule', '<hr />', 'hr'],
  ])('does not group across %s', (_name, html, selector) => {
    renderMessage(replyHtml(`${restartHtml}${html}${restartHtml}`));
    expect(restartCounts()).toEqual(['1', '1']);
    expectBetween(container.querySelector(selector)!);
  });

  it('does not group across bare text between double breaks', () => {
    renderMessage(replyHtml(`${restartHtml}<br><br>Middle text<br><br>${restartHtml}`));
    expect(restartCounts()).toEqual(['1', '1']);
    const middle = [...seams()[0]!.parentNode!.childNodes].find(
      (node) => node.nodeType === Node.TEXT_NODE && node.textContent === 'Middle text'
    );
    expect(middle).toBeDefined();
    expectBetween(middle!);
  });

  it('does not group across text trailing a hidden tool marker in the same paragraph', () => {
    renderMessage({
      ...liveReply([restart, tool, restart]),
      formatted_body: `${restartHtml}<p>🔧 <code>bash</code> [1]<br>Middle text</p>${restartHtml}`,
    });
    expect(cogButton()?.getAttribute('aria-expanded')).toBe('false');
    expect(restartCounts()).toEqual(['1', '1']);
    expectBetween(within(container).getByText('Middle text'));
  });

  it('does not group across the FinishedWorkFold work and answer split', () => {
    renderMessage({
      ...liveReply([restart, tool, restart, 'The final answer.']),
      'io.mindroom.stream_status': 'completed',
      'io.mindroom.ai_run': { version: 1, status: 'completed' },
    });
    const work = container.querySelector<HTMLButtonElement>('[data-work-fold]')!;
    expect(work.getAttribute('aria-expanded')).toBe('false');
    expect(restartCounts()).toEqual(['1']);
    const answerSeam = seams()[0];

    click(work);
    expect(restartCounts()).toEqual(['1', '1']);
    expect(seams()[1]).toBe(answerSeam);
    expect(seams()[0]?.parentElement).not.toBe(answerSeam?.parentElement);
  });

  it('puts link previews after the run error card', async () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      }
    );
    const body = 'Source: https://example.org/article';
    await act(async () =>
      renderMessage(
        {
          msgtype: MsgType.Text,
          body,
          'io.mindroom.ai_run': { version: 1, status: 'error', error: STALLED_ERROR },
        },
        { urlPreview: true }
      )
    );
    const errorCard = container.querySelector('[data-run-error-card]');
    const preview = container.querySelector(
      'a[target="_blank"][href="https://example.org/article"]'
    );
    expect(errorCard).not.toBeNull();
    expect(preview).not.toBeNull();
    expect(
      errorCard!.compareDocumentPosition(preview!) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  it('does not carry local success over to a different run on the same reply', async () => {
    const failedRun = (runId: string) => ({
      msgtype: MsgType.Text,
      body: 'Partial answer.',
      'io.mindroom.ai_run': { version: 1, run_id: runId, status: 'error', error: STALLED_ERROR },
    });
    renderMessage(failedRun('first'));
    const action = container.querySelector<HTMLButtonElement>(
      '[data-run-error-card="open"] button'
    );
    expect(action?.textContent).toContain('Continue');
    await act(async () => action!.click());
    expect(container.querySelector('[data-run-error-card="resumed"]')).not.toBeNull();

    renderMessage(failedRun('second'));
    expect(container.querySelector('[data-run-error-card="open"]')).not.toBeNull();
    expect(container.querySelector('[data-run-error-card="resumed"]')).toBeNull();
  });

  it('shows a run error even when the run status says completed', () => {
    renderMessage({
      msgtype: MsgType.Text,
      body: 'Partial answer.',
      'io.mindroom.stream_status': 'completed',
      'io.mindroom.ai_run': { version: 1, status: 'completed', error: STALLED_ERROR },
    });
    expect(container.querySelector('[data-run-error-card]')).not.toBeNull();
  });

  it('deduplicates trailing fallback text and renders RunErrorCard alone when body has only fallback error', () => {
    renderMessage({
      msgtype: MsgType.Text,
      body: '[mindroom_dev] ⚠️ OpenRouter sent no data for 5 min (retried once automatically).',
      format: 'org.matrix.custom.html',
      formatted_body:
        '<p>[mindroom_dev] ⚠️ OpenRouter sent no data for 5 min (retried once automatically).</p>',
      'io.mindroom.stream_status': 'error',
      'io.mindroom.ai_run': {
        version: 1,
        status: 'error',
        model: { id: 'google/gemini-4-neon', display_name: 'Neon', provider: 'openrouter' },
        error: {
          kind: 'stream_stalled',
          title: 'Model stopped responding',
          summary: 'OpenRouter sent no data for 5 min (retried once automatically).',
          code: 'stream_stalled',
          status_code: 504,
          provider: 'OpenRouter',
          retryable: true,
          action: 'continue',
          fallback: STALLED_FALLBACK,
        },
      },
    });

    const card = container.querySelector('[data-run-error-card="open"]');
    expect(card).not.toBeNull();
    // No duplicated raw prefix paragraph outside the card.
    expect(container.textContent).not.toContain('[mindroom_dev]');
    expect(container.querySelectorAll('p')).toHaveLength(0);
    // Summary appears once (inside the card), not twice.
    const matches = container.textContent?.match(/OpenRouter sent no data for 5 min/g) ?? [];
    expect(matches).toHaveLength(1);
  });

  it('deduplicates exact own-user backend shapes for rate_limited, quota_exhausted, and missing_api_key', () => {
    const cases: Array<{
      name: string;
      body: string;
      formattedBody: string;
      error: Record<string, unknown>;
      needle: string;
    }> = [
      {
        name: 'rate_limited',
        body: "⏱️ Rate limit reached — Neon hit OpenRouter's rate limit after automatic retries.",
        formattedBody:
          "<p>⏱️ Rate limit reached — Neon hit OpenRouter's rate limit after automatic retries.</p>",
        error: {
          kind: 'rate_limited',
          title: 'Rate limit reached',
          summary: "Neon hit OpenRouter's rate limit after automatic retries.",
          status_code: 429,
          provider: 'OpenRouter',
          retryable: true,
          action: 'retry',
          fallback: RATE_LIMITED_FALLBACK,
        },
        needle: "Neon hit OpenRouter's rate limit",
      },
      {
        name: 'quota_exhausted',
        body: "💳 Account quota reached — OpenRouter rejected this request because the account's quota or credits are exhausted.",
        formattedBody:
          "<p>💳 Account quota reached — OpenRouter rejected this request because the account's quota or credits are exhausted.</p>",
        error: {
          kind: 'quota_exhausted',
          title: 'Account quota reached',
          summary:
            "OpenRouter rejected this request because the account's quota or credits are exhausted.",
          code: 'quota_exhausted',
          status_code: 402,
          provider: 'OpenRouter',
          retryable: false,
          fallback: QUOTA_EXHAUSTED_FALLBACK,
        },
        needle: "account's quota or credits are exhausted",
      },
      {
        name: 'missing_api_key',
        body: MISSING_KEY_FALLBACK,
        formattedBody:
          "<p>🔑 No AI provider key is set up yet, so I can't reply. Open the MindRoom dashboard, choose <strong>Connect your AI provider</strong>, paste your key, then send your message again.</p>",
        error: {
          kind: 'missing_api_key',
          title: 'No AI provider key configured',
          summary:
            "No AI provider key is set up yet, so I can't reply. Open the MindRoom dashboard, choose Connect your AI provider, paste your key, then send your message again.",
          code: 'missing_api_key',
          retryable: false,
          fallback: MISSING_KEY_FALLBACK,
        },
        needle: 'No AI provider key is set up yet',
      },
      {
        name: 'note_error',
        body: '**[Response interrupted by an error: setup failed]**',
        formattedBody: '<p><strong>[Response interrupted by an error: setup failed]</strong></p>',
        error: {
          kind: 'runtime_error',
          title: 'Reply failed',
          summary: 'setup failed',
          retryable: false,
          fallback: '**[Response interrupted by an error: setup failed]**',
        },
        needle: 'setup failed',
      },
    ];

    for (const testCase of cases) {
      renderMessage({
        msgtype: MsgType.Text,
        body: testCase.body,
        format: 'org.matrix.custom.html',
        formatted_body: testCase.formattedBody,
        'io.mindroom.stream_status': 'error',
        'io.mindroom.ai_run': {
          version: 1,
          status: 'error',
          error: testCase.error,
        },
      });

      expect(container.querySelector('[data-run-error-card="open"]'), testCase.name).not.toBeNull();
      expect(container.querySelectorAll('p'), testCase.name).toHaveLength(0);
      const count = container.textContent?.split(testCase.needle).length ?? 0;
      expect(count - 1, testCase.name).toBe(1);
    }
  });

  it('preserves earlier streamed paragraphs and collapsed restart seams above RunErrorCard', () => {
    renderMessage({
      msgtype: MsgType.Text,
      body:
        'Checked the build logs first.\n\n' +
        '**[Response interrupted by service restart]**\n\n' +
        '**[Response interrupted by service restart]**\n\n' +
        '[mindroom_dev] ⚠️ OpenRouter sent no data for 5 min (retried once automatically).',
      format: 'org.matrix.custom.html',
      formatted_body:
        '<p>Checked the build logs first.</p>' +
        '<p><strong>[Response interrupted by service restart]</strong></p>' +
        '<p><strong>[Response interrupted by service restart]</strong></p>' +
        '<p>[mindroom_dev] ⚠️ OpenRouter sent no data for 5 min (retried once automatically).</p>',
      'io.mindroom.stream_status': 'error',
      'io.mindroom.ai_run': {
        version: 1,
        status: 'error',
        error: {
          kind: 'stream_stalled',
          title: 'Model stopped responding',
          summary: 'OpenRouter sent no data for 5 min (retried once automatically).',
          retryable: true,
          action: 'continue',
          fallback: STALLED_FALLBACK,
        },
      },
    });

    expect(container.textContent).toContain('Checked the build logs first.');
    const seams = container.querySelectorAll('[data-restart-seam]');
    expect(seams).toHaveLength(1);
    expect(seams[0]?.getAttribute('data-restart-seam')).toBe('2');
    expect(seams[0]?.textContent).toBe('Service restarted (2×) · context preserved');
    expect(container.textContent).not.toContain('[Response interrupted by service restart]');
    expect(container.textContent).not.toContain('[mindroom_dev]');
    expect(container.querySelector('[data-run-error-card="open"]')).not.toBeNull();
  });

  it('renders tool call rows, collapsed restart seam, and RunErrorCard together in one reply', () => {
    renderMessage({
      msgtype: MsgType.Text,
      body: 'Running checks.\n\n🔧 `bash` [1]\n\n**[Response interrupted by service restart]**\n\n⚠️ OpenRouter sent no data.',
      format: 'org.matrix.custom.html',
      formatted_body:
        '<p>Running checks.</p>' +
        '<p>🔧 <code>bash</code> [1]</p>' +
        '<p><strong>[Response interrupted by service restart]</strong></p>' +
        '<p>⚠️ OpenRouter sent no data.</p>',
      'io.mindroom.tool_trace': {
        version: 2,
        events: [
          {
            type: 'tool_call_completed',
            tool_name: 'bash',
            args_preview: 'npm test',
            result_preview: 'ok',
          },
        ],
      },
      'io.mindroom.stream_status': 'error',
      'io.mindroom.ai_run': {
        version: 1,
        status: 'error',
        error: {
          kind: 'stream_stalled',
          title: 'Model stopped responding',
          summary: 'OpenRouter sent no data.',
          retryable: true,
          action: 'continue',
          fallback: '⚠️ OpenRouter sent no data.',
        },
      },
    });

    expect(container.textContent).toContain('Running checks.');
    expect(container.querySelector('[data-message-disclosure]')).not.toBeNull();
    expect(container.querySelector('[data-restart-seam="1"]')?.textContent).toBe(
      'Service restarted · context preserved'
    );
    expect(container.querySelector('[data-run-error-card="open"]')).not.toBeNull();
  });

  it('keeps RunErrorCard visible outside a collapsed FinishedWorkFold', () => {
    renderMessage({
      msgtype: MsgType.Text,
      body: 'Checking files.\n\n🔧 `bash` [1]\n\nPartial summary.\n\n⚠️ Provider error.',
      format: 'org.matrix.custom.html',
      formatted_body:
        '<p>Checking files.</p>' +
        '<p>🔧 <code>bash</code> [1]</p>' +
        '<p>Partial summary.</p>' +
        '<p>⚠️ Provider error.</p>',
      'io.mindroom.tool_trace': {
        version: 2,
        events: [
          {
            type: 'tool_call_completed',
            tool_name: 'bash',
            args_preview: 'ls',
            result_preview: 'ok',
          },
        ],
      },
      'io.mindroom.stream_status': 'completed',
      'io.mindroom.ai_run': {
        version: 1,
        status: 'completed',
        error: {
          kind: 'provider_unavailable',
          title: 'Provider unavailable',
          summary: 'Provider error.',
          status_code: 503,
          retryable: true,
          action: 'retry',
          fallback: '⚠️ Provider error.',
        },
      },
    });

    const card = container.querySelector('[data-run-error-card="open"]');
    const workFold = container.querySelector('[data-work-fold]');
    expect(card).not.toBeNull();
    expect(workFold).not.toBeNull();
    expect(workFold?.getAttribute('aria-expanded')).toBe('false');
    // FinishedWorkFold collapsed the earlier tool work behind [data-work-fold],
    // while both the partial answer and RunErrorCard remain visible outside it.
    expect(container.textContent).not.toContain('Checking files.');
    expect(container.textContent).toContain('Partial summary.');
    expect(card?.closest('[data-work-fold]')).toBeNull();
    expect(workFold?.parentElement?.contains(card)).toBe(false);
  });

  it('keeps original highlighted text intact without RunErrorCard or RestartSeam in search results', () => {
    renderMessage(
      {
        msgtype: MsgType.Text,
        body:
          '**[Response interrupted by service restart]**\n\n' +
          "⏱️ Rate limit reached — Neon hit OpenRouter's rate limit after automatic retries.",
        format: 'org.matrix.custom.html',
        formatted_body:
          '<p><strong>[Response interrupted by service restart]</strong></p>' +
          "<p>⏱️ Rate limit reached — Neon hit OpenRouter's rate limit after automatic retries.</p>",
        'io.mindroom.stream_status': 'error',
        'io.mindroom.ai_run': {
          version: 1,
          status: 'error',
          error: {
            kind: 'rate_limited',
            title: 'Rate limit reached',
            summary: "Neon hit OpenRouter's rate limit after automatic retries.",
            status_code: 429,
            provider: 'OpenRouter',
            retryable: true,
            action: 'retry',
            fallback: RATE_LIMITED_FALLBACK,
          },
        },
      },
      { highlightRegex: /OpenRouter/gi }
    );

    expect(container.querySelector('[data-run-error-card]')).toBeNull();
    expect(container.querySelector('[data-restart-seam]')).toBeNull();
    expect(container.textContent).toContain('[Response interrupted by service restart]');
    expect(container.textContent).toContain(
      "⏱️ Rate limit reached — Neon hit OpenRouter's rate limit after automatic retries."
    );
    const highlighted = [...container.querySelectorAll('span')].find(
      (span) => span.textContent === 'OpenRouter' && span.style.backgroundColor !== ''
    );
    expect(highlighted).toBeDefined();
  });

  it('skips RunErrorCard, fallback stripping, and RestartSeam when disableRunErrorUi is true even without highlightRegex', () => {
    renderMessage(
      {
        msgtype: MsgType.Text,
        body:
          '**[Response interrupted by service restart]**\n\n' +
          "⏱️ Rate limit reached — Neon hit OpenRouter's rate limit after automatic retries.",
        format: 'org.matrix.custom.html',
        formatted_body:
          '<p><strong>[Response interrupted by service restart]</strong></p>' +
          "<p>⏱️ Rate limit reached — Neon hit OpenRouter's rate limit after automatic retries.</p>",
        'io.mindroom.stream_status': 'error',
        'io.mindroom.ai_run': {
          version: 1,
          status: 'error',
          error: {
            kind: 'rate_limited',
            title: 'Rate limit reached',
            summary: "Neon hit OpenRouter's rate limit after automatic retries.",
            status_code: 429,
            provider: 'OpenRouter',
            retryable: true,
            action: 'retry',
            fallback: RATE_LIMITED_FALLBACK,
          },
        },
      },
      { highlightRegex: undefined, disableRunErrorUi: true }
    );

    expect(container.querySelector('[data-run-error-card]')).toBeNull();
    expect(container.querySelector('[data-restart-seam]')).toBeNull();
    expect(
      [...container.querySelectorAll('button')].some((btn) => btn.textContent?.includes('Retry'))
    ).toBe(false);
    expect(container.textContent).toContain('[Response interrupted by service restart]');
    expect(container.textContent).toContain(
      "⏱️ Rate limit reached — Neon hit OpenRouter's rate limit after automatic retries."
    );
  });

  it('renders missing_api_key summary once with a clickable dashboard URL link', () => {
    const summary =
      'Add your provider key at https://dashboard.example.com/setup to resume replies.';
    renderMessage(
      {
        msgtype: MsgType.Text,
        body: `🔑 ${summary}`,
        format: 'org.matrix.custom.html',
        formatted_body:
          '<p>🔑 Add your provider key at <a href="https://dashboard.example.com/setup">https://dashboard.example.com/setup</a> to resume replies.</p>',
        'io.mindroom.stream_status': 'error',
        'io.mindroom.ai_run': {
          version: 1,
          status: 'error',
          error: {
            kind: 'missing_api_key',
            title: 'Missing API key',
            summary,
            retryable: false,
            fallback: `🔑 ${summary}`,
          },
        },
      },
      { linkifyOpts: LINKIFY_OPTS }
    );

    const card = container.querySelector('[data-run-error-card="open"]');
    expect(card).not.toBeNull();
    expect(container.textContent?.split(summary)).toHaveLength(2);
    const link = card?.querySelector('a[href="https://dashboard.example.com/setup"]');
    expect(link).not.toBeNull();
    expect(link?.textContent).toBe('https://dashboard.example.com/setup');
    expect(link?.getAttribute('target')).toBe('_blank');
    expect(link?.getAttribute('rel')).toBe('noreferrer noopener');
  });

  it('deduplicates ***redacted*** summary against <em><strong>redacted</strong></em> HTML', () => {
    renderMessage({
      msgtype: MsgType.Text,
      body: '❌ API key ***redacted*** was rejected by provider.',
      format: 'org.matrix.custom.html',
      formatted_body:
        '<p>❌ API key <em><strong>redacted</strong></em> was rejected by provider.</p>',
      'io.mindroom.stream_status': 'error',
      'io.mindroom.ai_run': {
        version: 1,
        status: 'error',
        error: {
          kind: 'authentication_failed',
          title: 'Authentication failed',
          summary: 'API key ***redacted*** was rejected by provider.',
          status_code: 401,
          retryable: false,
          fallback: '❌ API key ***redacted*** was rejected by provider.',
        },
      },
    });

    const card = container.querySelector('[data-run-error-card="open"]');
    expect(card).not.toBeNull();
    expect(container.querySelector('em')).toBeNull();
    expect(container.querySelector('strong')).toBeNull();
    expect(container.textContent?.split('was rejected by provider.')).toHaveLength(2);
  });

  it('renders RunErrorCard outside MessageTextBody so it never inherits body opacity dimming', () => {
    for (const msgtype of [MsgType.Text, MsgType.Notice]) {
      renderMessage({
        msgtype,
        body: 'Partial output.\n\n⚠️ OpenRouter sent no data for 5 min (retried once automatically).',
        format: 'org.matrix.custom.html',
        formatted_body:
          '<p>Partial output.</p><p>⚠️ OpenRouter sent no data for 5 min (retried once automatically).</p>',
        'io.mindroom.stream_status': 'error',
        'io.mindroom.ai_run': {
          version: 1,
          status: 'error',
          error: {
            kind: 'stream_stalled',
            title: 'Model stopped responding',
            summary: 'OpenRouter sent no data for 5 min (retried once automatically).',
            retryable: true,
            action: 'continue',
            fallback: '⚠️ OpenRouter sent no data for 5 min (retried once automatically).',
          },
        },
      });

      const card = container.querySelector('[data-run-error-card="open"]');
      const textBody = container.querySelector('[data-body-direction]');
      expect(card).not.toBeNull();
      expect(textBody).not.toBeNull();
      expect(card?.closest('[data-body-direction]')).toBeNull();
      expect(textBody?.contains(card)).toBe(false);
    }
  });

  it('ignores ai_run.error and restart markers on non-agent messages', () => {
    renderMessage(
      {
        msgtype: MsgType.Text,
        body: '**[Response interrupted by service restart]**\n\n⚠️ Spoofed error.',
        format: 'org.matrix.custom.html',
        formatted_body:
          '<p><strong>[Response interrupted by service restart]</strong></p><p>⚠️ Spoofed error.</p>',
        'io.mindroom.ai_run': {
          version: 1,
          status: 'error',
          error: {
            kind: 'runtime_error',
            title: 'Spoofed',
            summary: 'Spoofed error.',
            retryable: false,
            fallback: '⚠️ Spoofed error.',
          },
        },
      },
      { sender: HUMAN }
    );

    expect(container.querySelector('[data-run-error-card]')).toBeNull();
    expect(container.querySelector('[data-restart-seam]')).toBeNull();
    expect(container.textContent).toContain('[Response interrupted by service restart]');
  });

  it('renders literal sentinel strings in untrusted HTML as plain text without injecting RestartSeam or QuestionCard', () => {
    renderMessage({
      msgtype: MsgType.Text,
      body: '\uE000restart-seam:1\uE000 and \uE000question-card\uE000',
      format: 'org.matrix.custom.html',
      formatted_body: '<p>\uE000restart-seam:1\uE000</p><p>\uE000question-card\uE000</p>',
    });

    expect(container.querySelector('[data-restart-seam]')).toBeNull();
    expect(container.querySelector('[data-question-card]')).toBeNull();
    expect(container.textContent).toContain('\uE000restart-seam:1\uE000');
    expect(container.textContent).toContain('\uE000question-card\uE000');

    // Even when a real restart seam enables slot replacement, forged sentinel paragraphs stay literal text.
    renderMessage({
      msgtype: MsgType.Text,
      body: '[Response interrupted by service restart]\n\n\uE000restart-seam:9\uE000\n\n\uE000question-card\uE000',
      format: 'org.matrix.custom.html',
      formatted_body:
        '<p><strong>[Response interrupted by service restart]</strong></p><p>\uE000restart-seam:9\uE000</p><p>\uE000question-card\uE000</p>',
    });

    const seams = container.querySelectorAll('[data-restart-seam]');
    expect(seams).toHaveLength(1);
    expect(seams[0]?.getAttribute('data-restart-seam')).toBe('1');
    expect(container.querySelector('[data-question-card]')).toBeNull();
    expect(container.textContent).toContain('\uE000restart-seam:9\uE000');
    expect(container.textContent).toContain('\uE000question-card\uE000');
  });
});
