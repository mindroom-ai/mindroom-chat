// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createClient, MatrixEvent } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { showToolCalls } from '../../../test/utils/showToolCalls';
import { MindroomTransport } from '../../computer/mindroomTransport';
import { ClientConfigProvider } from '../../config/useClientConfig';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import type { LongTextSource } from '../../matrix/protocol/longText';
import { ToolCallClockContext, ToolCallMessageContext } from '../agent-run/toolCallStatus';
import { liveDocsContent } from '../live/useLiveReplyContent';
import { ManualExpansionStateContext } from '../manualExpansionState';
import handoff from '../__fixtures__/nested-tool-handoff.json';
import { renderAgentMessageContent } from './renderAgentMessageContent';

const route = vi.hoisted(() => vi.fn());
const hydrate = vi.hoisted(() => vi.fn());
vi.mock('../../computer/useAgentMindroomServer', () => ({ useAgentMindroomServer: route }));
vi.mock('../../matrix/hooks/useJoinedRoom', () => ({ useJoinedRoom: () => ({}) }));
vi.mock('../../event-store/cache/attachmentRepository', () => ({ hydrateCachedLongText: hydrate }));

const scope = {
  roomId: '!room:example.test',
  sender: '@mindroom_demo:example.test',
  eventId: '$reply',
};
const now = 1_800_000_000;
const mx = createClient({ baseUrl: 'https://example.test', userId: '@reader:example.test' });
const mEvent = new MatrixEvent({
  event_id: scope.eventId,
  room_id: scope.roomId,
  sender: scope.sender,
  type: 'm.room.message',
  content: { msgtype: 'm.notice', body: 'Let me run the demonstration.' },
});
const parserOptions = {};
const linkifyOpts = {};
const body = 'Let me run the demonstration.\n\n🔧 `shell` [1]\n\n🔧 `demo` [2]';
const streamed = liveDocsContent(
  {
    md: body,
    tools: handoff.trace.events,
    status: 'streaming',
    reasoning: '',
    activity: '',
    segments: [],
  },
  { msgtype: 'm.notice' }
);
const finished = {
  msgtype: 'm.text',
  body: `${body}\n\nThe reply is finished.`,
  format: 'org.matrix.custom.html',
  formatted_body:
    '<p>Let me run the demonstration.</p><p>🔧 <code>shell</code> [1]</p><p>🔧 <code>demo</code> [2]</p><p>The reply is finished.</p>',
  'io.mindroom.stream_status': 'completed',
  'io.mindroom.ai_run': { version: 1, status: 'completed' },
  'io.mindroom.tool_trace': handoff.trace,
};
const preview = {
  msgtype: 'm.file',
  body: 'The reply is finished.',
  format: 'org.matrix.custom.html',
  formatted_body: '<p>The reply is finished.</p>',
  'io.mindroom.stream_status': 'completed',
  'io.mindroom.ai_run': { version: 1, status: 'completed' },
  'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
  url: 'mxc://example.test/answer',
};
const reply = (
  ended: boolean,
  expansion: Map<string, boolean>,
  {
    sidecar = false,
    client = mx,
    jobScope = scope,
    liveContent = streamed,
  }: {
    sidecar?: boolean;
    client?: typeof mx;
    jobScope?: typeof scope & { threadId?: string };
    liveContent?: typeof streamed;
  } = {}
) => (
  <MatrixClientProvider value={client}>
    <ClientConfigProvider value={{}}>
      <ManualExpansionStateContext value={expansion}>
        <ToolCallClockContext value={now * 1000}>
          <ToolCallMessageContext value={{ ...scope, jobScope }}>
            {renderAgentMessageContent({
              mEvent,
              fromMindroomAgent: true,
              displayName: 'Agent',
              msgType: sidecar ? 'm.file' : ended ? 'm.text' : 'm.notice',
              content: sidecar ? preview : ended ? finished : liveContent,
              htmlReactParserOptions: parserOptions,
              linkifyOpts,
            })}
          </ToolCallMessageContext>
        </ToolCallClockContext>
      </ManualExpansionStateContext>
    </ClientConfigProvider>
  </MatrixClientProvider>
);

const inspectButton = () => screen.getByRole('button', { name: 'Continued in background' });

afterEach(() => {
  cleanup();
  route.mockReset();
  hydrate.mockReset();
});

it.each(['pending', 'loaded'])(
  'keeps a focused inspection with %s details when the same reply finishes',
  async (phase) => {
    showToolCalls();
    let resolveRead!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      resolveRead = resolve;
    });
    const send = vi.fn(() => pending);
    const transport = new MindroomTransport('handoff', undefined, undefined, { send });
    route.mockReturnValue({ transport, pending: false });
    const expansion = new Map<string, boolean>();
    const { rerender, unmount } = render(reply(false, expansion));
    fireEvent.click(screen.getByRole('button', { name: /^Used 2 tools/ }));
    const inspect = inspectButton();
    inspect.focus();
    fireEvent.click(inspect);
    expect(inspect.getAttribute('aria-expanded')).toBe('true');
    const panel = within(document.getElementById(inspect.getAttribute('aria-controls')!)!);
    if (phase === 'loaded') {
      resolveRead(Response.json(handoff.completed));
      await panel.findByText('Shell job: Done');
    }
    const status = panel.getByRole('status');

    rerender(reply(true, expansion));
    expect(screen.getByText('The reply is finished.')).toBeTruthy();
    expect(inspectButton()).toBe(inspect);
    expect(document.activeElement).toBe(inspect);
    expect(panel.getByRole('status')).toBe(status);
    if (phase === 'pending') resolveRead(Response.json(handoff.completed));
    expect(await panel.findByText('Shell job: Done')).toBeTruthy();
    expect(send).toHaveBeenCalledOnce();

    fireEvent.click(inspect);
    expect(document.activeElement).toBe(inspect);
    expect(panel.queryByRole('status')).toBeNull();
    send.mockResolvedValueOnce(Response.json(handoff.completed));
    fireEvent.click(inspect);
    expect(await panel.findByText('Shell job: Done')).toBeTruthy();
    expect(send).toHaveBeenCalledTimes(2);

    unmount();
    render(reply(true, expansion));
    expect(screen.getByRole('button', { name: /^Worked/ })).toBeTruthy();
    expect(screen.queryByText('Shell job: Done')).toBeNull();
    expect(send).toHaveBeenCalledTimes(2);
  }
);

const loadingSidecar = async (liveContent = streamed) => {
  showToolCalls();
  let finishHydration!: (content: Record<string, unknown>) => void;
  hydrate.mockReturnValue(
    new Promise((resolve) => {
      finishHydration = resolve;
    })
  );
  const send = vi.fn(async (_path: string, _init: RequestInit) => Response.json(handoff.running));
  route.mockReturnValue({
    transport: new MindroomTransport('handoff', undefined, undefined, { send }),
    pending: false,
  });
  const expansion = new Map<string, boolean>();
  const { rerender, container } = render(reply(false, expansion, { liveContent }));
  fireEvent.click(screen.getByRole('button', { name: /^(Used 2 tools|Running 3 tool calls)/ }));
  const inspect = inspectButton();
  inspect.focus();
  fireEvent.click(inspect);
  const status = await screen.findByText('Shell job: Running');

  const showSidecar = (options?: Parameters<typeof reply>[2]) =>
    rerender(reply(true, expansion, { sidecar: true, ...options }));
  if (liveContent !== streamed) {
    expect(container.querySelector('[data-live-shell="3"]')).not.toBeNull();
    expect(container.querySelector('[data-tool-elapsed]')).not.toBeNull();
  }
  showSidecar();
  await waitFor(() => expect(hydrate).toHaveBeenCalledOnce());
  expect(inspectButton()).toBe(inspect);
  expect(document.activeElement).toBe(inspect);
  expect(screen.getByText('Shell job: Running')).toBe(status);
  return { finishHydration, showSidecar, inspect, status, send, container };
};

it('keeps a focused shell inspection while a terminal answer-only sidecar loads', async () => {
  const { finishHydration, inspect, status, send } = await loadingSidecar();
  await act(async () => finishHydration(finished));
  expect(screen.getByText('The reply is finished.')).toBeTruthy();
  expect(inspectButton()).toBe(inspect);
  expect(document.activeElement).toBe(inspect);
  expect(screen.getByText('Shell job: Running')).toBe(status);
  expect(send).toHaveBeenCalledOnce();
});

it('stops a live sibling while the focused inspection survives a cold terminal sidecar', async () => {
  const liveContent = liveDocsContent(
    {
      md: `${body}\n\n🔧 \`run_shell_command\` [3] ⏳`,
      tools: [
        ...handoff.trace.events,
        {
          type: 'tool_call_started',
          tool_name: 'run_shell_command',
          tool_call_id: 'sibling-shell',
          started_at: now - 20,
          progress: 'Working on a different command.',
        },
      ],
      status: 'streaming',
      reasoning: '',
      activity: '',
      segments: [],
    },
    { msgtype: 'm.notice' }
  );
  const { container, inspect, send } = await loadingSidecar(liveContent);
  const sibling = container.querySelector<HTMLElement>('[data-tool-index="3"]')!;
  expect(within(sibling).getByText('No result in this reply')).toBeTruthy();
  expect(container.querySelector('[data-live-tool-preview]')).toBeNull();
  expect(container.querySelector('[data-tool-elapsed], [data-live-step-elapsed]')).toBeNull();
  expect(inspect.getAttribute('aria-expanded')).toBe('true');
  expect(send).toHaveBeenCalledOnce();
});

it.each(['failed download', 'changed job'])('releases an open inspection on %s', async (change) => {
  const { finishHydration, send } = await loadingSidecar();
  const hydrated =
    change === 'failed download'
      ? (hydrate.mock.calls[0]![1] as LongTextSource).previewContent
      : {
          ...finished,
          'io.mindroom.tool_trace': {
            version: 2,
            events: handoff.trace.events.map((event) =>
              'background_job_id' in event
                ? { ...event, background_job_id: 'fedcba9876543210' }
                : event
            ),
          },
        };
  await act(async () => finishHydration(hydrated));
  expect(screen.getByText('The reply is finished.')).toBeTruthy();
  expect(screen.queryByText('Shell job: Running')).toBeNull();
  expect(send.mock.calls[0]?.[1].signal?.aborted).toBe(true);
  expect(send).toHaveBeenCalledOnce();
  if (change === 'failed download') {
    expect(screen.queryByRole('button', { name: 'Continued in background' })).toBeNull();
  } else {
    expect(inspectButton().getAttribute('aria-expanded')).toBe('false');
  }
});

it.each([
  [
    'account change',
    { client: createClient({ baseUrl: 'https://example.test', userId: '@other:example.test' }) },
  ],
  ['conversation change', { jobScope: { ...scope, threadId: '$thread' } }],
] as const)('drops the retained sidecar body on %s', async (_change, options) => {
  const { showSidecar, send } = await loadingSidecar();
  showSidecar(options);
  expect(screen.getByText('The reply is finished.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Continued in background' })).toBeNull();
  expect(screen.queryByText('Shell job: Running')).toBeNull();
  expect(send.mock.calls[0]?.[1].signal?.aborted).toBe(true);
});
