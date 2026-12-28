// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { createClient, MatrixEvent } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { showToolCalls } from '../../../test/utils/showToolCalls';
import { MindroomTransport } from '../../computer/mindroomTransport';
import { ClientConfigProvider } from '../../config/useClientConfig';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { createCanvasPlacementSlots } from '../canvas/canvasPlacementSlots';
import { InlineCanvasPlacementContext } from '../canvas/inlineCanvasPlacement';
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
    reasoning: 'Plan the demonstration.',
    activity: 'Preparing the demonstration.',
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
const reply = (content: Record<string, unknown>, expansion: Map<string, boolean>) => (
  <MatrixClientProvider value={mx}>
    <ClientConfigProvider value={{}}>
      <ManualExpansionStateContext value={expansion}>
        <ToolCallMessageContext value={{ ...scope, jobScope: scope }}>
          {renderAgentMessageContent({
            mEvent,
            fromMindroomAgent: true,
            displayName: 'Agent',
            msgType: typeof content.msgtype === 'string' ? content.msgtype : 'm.text',
            content,
            htmlReactParserOptions: parserOptions,
            linkifyOpts,
          })}
        </ToolCallMessageContext>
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

function openInspection() {
  fireEvent.click(screen.getByRole('button', { name: /^Used 2 tools/ }));
  const inspect = inspectButton();
  inspect.focus();
  fireEvent.click(inspect);
  expect(inspect.getAttribute('aria-expanded')).toBe('true');
  return inspect;
}

it('keeps the focused inspection when an inline final edit preserves its marker', async () => {
  showToolCalls();
  let resolveRead!: (response: Response) => void;
  const send = vi.fn(
    () =>
      new Promise<Response>((resolve) => {
        resolveRead = resolve;
      })
  );
  route.mockReturnValue({
    transport: new MindroomTransport('handoff', undefined, undefined, { send }),
    pending: false,
  });
  const expansion = new Map<string, boolean>();
  const { rerender, unmount } = render(reply(streamed, expansion));
  const inspect = openInspection();

  rerender(reply(finished, expansion));
  expect(screen.getByText('The reply is finished.')).toBeTruthy();
  expect(inspectButton()).toBe(inspect);
  expect(document.activeElement).toBe(inspect);
  resolveRead(Response.json(handoff.completed));
  expect(await screen.findByText('Shell job: Done')).toBeTruthy();
  expect(send).toHaveBeenCalledOnce();

  fireEvent.click(inspect);
  expect(document.activeElement).toBe(inspect);
  unmount();
  render(reply(finished, expansion));
  expect(screen.getByRole('button', { name: /^Worked/ })).toBeTruthy();
  expect(send).toHaveBeenCalledOnce();
});

it('shows the cold terminal preview and aborts its missing inspection until the reader reopens after hydration', async () => {
  showToolCalls();
  let finishHydration!: (content: typeof finished) => void;
  hydrate.mockReturnValue(
    new Promise((resolve) => {
      finishHydration = resolve;
    })
  );
  let resolveRead!: (response: Response) => void;
  const initialRead = new Promise<Response>((resolve) => {
    resolveRead = resolve;
  });
  const send = vi.fn((_path: string, _init: RequestInit) => initialRead);
  route.mockReturnValue({
    transport: new MindroomTransport('handoff', undefined, undefined, { send }),
    pending: false,
  });
  const expansion = new Map<string, boolean>();
  const { rerender } = render(reply(streamed, expansion));
  expect(screen.getByText('Preparing the demonstration.')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Thinking' })).toBeTruthy();
  openInspection();
  const signal = send.mock.calls[0]?.[1].signal;
  expect(signal?.aborted).toBe(false);

  rerender(reply(preview, expansion));
  expect(screen.getByText('The reply is finished.')).toBeTruthy();
  expect(screen.queryByText('Let me run the demonstration.')).toBeNull();
  expect(screen.queryByText('Preparing the demonstration.')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Thinking' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Continued in background' })).toBeNull();
  expect(signal?.aborted).toBe(true);

  await act(async () => {
    resolveRead(Response.json(handoff.running));
    finishHydration(finished);
  });
  expect(screen.getAllByText('The reply is finished.')).toHaveLength(1);
  expect(send).toHaveBeenCalledOnce();
  const fold = screen.getByRole('button', { name: /^Worked/ });
  fireEvent.click(fold);
  const run = screen.getByRole('button', { name: /^Used 2 tools/ });
  if (run.getAttribute('aria-expanded') === 'false') fireEvent.click(run);
  const inspect = inspectButton();
  expect(inspect.getAttribute('aria-expanded')).toBe('false');
  const panel = within(document.getElementById(inspect.getAttribute('aria-controls')!)!);
  expect(panel.queryByRole('status')).toBeNull();
  send.mockResolvedValueOnce(Response.json(handoff.completed));
  fireEvent.click(inspect);
  expect(await panel.findByText('Shell job: Done')).toBeTruthy();
  expect(send).toHaveBeenCalledTimes(2);
});

it('keeps a placed Canvas through a cold preview without keeping tool inspection or live timing', () => {
  showToolCalls();
  hydrate.mockReturnValue(new Promise(() => undefined));
  const send = vi.fn((_path: string, _init: RequestInit) => new Promise<Response>(() => undefined));
  route.mockReturnValue({
    transport: new MindroomTransport('handoff', undefined, undefined, { send }),
    pending: false,
  });
  const canvasId = '$canvas';
  const canvas = new MatrixEvent({ event_id: canvasId });
  const ids = new Map([[canvasId, canvas]]);
  const slots = createCanvasPlacementSlots();
  const placement = {
    byReply: new Map([[scope.eventId, ids]]),
    notices: ids,
    slots,
  };
  const href = 'https://matrix.to/#/%21room%3Aexample.test/%24canvas';
  const expansion = new Map<string, boolean>();
  const now = 1_800_000_000;
  const placed = (content: Record<string, unknown>) => (
    <InlineCanvasPlacementContext value={placement}>
      <ToolCallClockContext value={now * 1000}>{reply(content, expansion)}</ToolCallClockContext>
    </InlineCanvasPlacementContext>
  );
  const { container, rerender } = render(
    placed({
      ...streamed,
      formatted_body: `<p>🔧 <code>shell</code> [1]</p><p>🔧 <code>demo</code> [2]</p><p>One more check.</p><p>🔧 <code>run_shell_command</code> [3] ⏳</p><p><a href="${href}">Sample Canvas</a></p>`,
      'io.mindroom.tool_trace': {
        version: 2,
        events: [
          ...handoff.trace.events,
          {
            type: 'tool_call_started',
            tool_name: 'run_shell_command',
            started_at: now - 20,
          },
        ],
      },
    })
  );
  const destination = slots.locationOf(canvasId);
  expect(destination).toMatchObject({ kind: 'answer', node: expect.any(HTMLDivElement) });
  openInspection();
  fireEvent.click(screen.getByRole('button', { name: /^Running 1 tool call/ }));
  expect(container.querySelector('[data-tool-elapsed]')).not.toBeNull();
  rerender(placed(preview));
  expect(slots.locationOf(canvasId)).toBe(destination);
  expect(screen.queryByRole('button', { name: 'Continued in background' })).toBeNull();
  expect(
    container.querySelector(
      '[data-shell-job-details], [data-tool-elapsed], [data-live-step-elapsed]'
    )
  ).toBeNull();
  expect(send.mock.calls[0]?.[1].signal?.aborted).toBe(true);
});
