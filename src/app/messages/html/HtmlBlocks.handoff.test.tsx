// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import parse from 'html-react-parser';
import { createClient } from 'matrix-js-sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { markerParserOptions } from '../../../test/utils/markerParserOptions';
import { showToolCalls } from '../../../test/utils/showToolCalls';
import { MindroomTransport } from '../../computer/mindroomTransport';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { ToolCallMessageContext } from '../agent-run/toolCallStatus';
import handoff from '../__fixtures__/nested-tool-handoff.json';

const route = vi.hoisted(() => vi.fn());
vi.mock('../../computer/useAgentMindroomServer', () => ({ useAgentMindroomServer: route }));
vi.mock('../../matrix/hooks/useJoinedRoom', () => ({ useJoinedRoom: () => ({}) }));

const jobId = handoff.running.job_id;
const scope = {
  roomId: '!room:example.test',
  threadId: '$thread',
  sender: '@mindroom_demo:example.test',
  eventId: '$reply',
};
const mx = createClient({ baseUrl: 'https://example.test', userId: '@reader:example.test' });
const other = createClient({ baseUrl: 'https://example.test', userId: '@other:example.test' });
const send = vi.fn();
const transport = new MindroomTransport('fixture', undefined, undefined, { send });
const formattedBody = '<p>🔧 <code>shell</code> [1]</p><p>🔧 <code>demo</code> [2]</p>';
const reply = (jobScope = scope, client = mx, events = handoff.trace.events) => (
  <MatrixClientProvider value={client}>
    <ToolCallMessageContext value={{ jobScope, sender: scope.sender }}>
      {parse(
        formattedBody,
        markerParserOptions(
          {},
          {
            'io.mindroom.stream_status': 'completed',
            'io.mindroom.tool_trace': { version: 2, events },
          }
        )
      )}
    </ToolCallMessageContext>
  </MatrixClientProvider>
);
const run = () => screen.getByRole('button', { name: /^(Used 2 tools|Ran 2 tool calls)/ });
const inspect = () => screen.getByRole('button', { name: 'Continued in background' });
const label = 'Continued in background';
beforeEach(() => {
  showToolCalls();
  route.mockReturnValue({ transport, pending: false });
});
afterEach(() => {
  cleanup();
  send.mockReset();
  route.mockReset();
});

it('reads once on activation and reads again after closing, without changing the historical row', async () => {
  send.mockResolvedValueOnce(Response.json(handoff.running));
  render(reply());
  expect(run().textContent).toContain('Used 2 tools');
  expect(screen.queryByText(label)).toBeNull();
  fireEvent.click(run());
  expect(document.querySelector('[data-tool-elapsed]')).toBeNull();
  expect(send).not.toHaveBeenCalled();
  expect(route).not.toHaveBeenCalled();
  inspect().focus();
  fireEvent.click(inspect());
  expect(await screen.findByRole('status')).toBeTruthy();
  expect(await screen.findByText('Shell job: Running')).toBeTruthy();
  expect(document.activeElement).toBe(inspect());
  expect(send).toHaveBeenCalledExactlyOnceWith(
    `/api/rooms/!room%3Aexample.test/background-jobs/${jobId}?sender_id=%40mindroom_demo%3Aexample.test&thread_id=%24thread`,
    expect.objectContaining({ method: 'GET', cache: 'no-store' })
  );
  expect(route).toHaveBeenCalledWith(mx, scope.roomId, scope.sender, {
    trust: 'room',
    senderHttpsOnly: true,
  });
  fireEvent.click(inspect());
  expect(screen.queryByRole('status')).toBeNull();
  send.mockResolvedValueOnce(Response.json(handoff.completed));
  fireEvent.click(inspect());
  expect(screen.queryByText('Shell job: Running')).toBeNull();
  expect(await screen.findByText('Shell job: Done')).toBeTruthy();
  expect(inspect().getAttribute('aria-expanded')).toBe('true');
  expect(run().textContent).toContain('Used 2 tools');
  expect(send).toHaveBeenCalledTimes(2);
});

it('never renders extra output fields from a job status read', async () => {
  send.mockResolvedValueOnce(
    Response.json({ ...handoff.completed, result_preview: 'Unexpected output.', truncated: true })
  );
  render(reply());
  fireEvent.click(run());
  fireEvent.click(inspect());
  expect((await screen.findByText('Shell job: Done')).parentElement?.textContent).toBe(
    'Shell job: Done'
  );
});

it.each([
  ['denied', () => Response.json({ detail: 'Private output.' }, { status: 404 })],
  ['wrong ID', () => Response.json({ ...handoff.completed, job_id: 'fedcba9876543210' })],
  ['wrong tool', () => Response.json({ ...handoff.completed, tool: 'demo' })],
  ['unknown status', () => Response.json({ ...handoff.completed, status: 'other' })],
])('keeps a %s lookup unavailable', async (_name, response) => {
  send.mockResolvedValueOnce(response());
  render(reply());
  fireEvent.click(run());
  fireEvent.click(inspect());
  expect(await screen.findByText('Shell job details unavailable.')).toBeTruthy();
  expect(screen.queryByText('Private output.')).toBeNull();
});

it.each([
  ['account change', scope, other],
  ['conversation change', { ...scope, threadId: '$other-thread' }, mx],
] as const)(
  'discards an in-flight answer on %s even if the job ID and route match',
  async (_name, newScope, client) => {
    let complete!: (value: Response) => void;
    send.mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        complete = resolve;
      })
    );
    const view = render(reply());
    fireEvent.click(run());
    fireEvent.click(inspect());
    const signal = (send.mock.calls[0]?.[1] as RequestInit).signal;
    view.rerender(reply(newScope, client));
    expect(signal?.aborted).toBe(true);
    expect(inspect().getAttribute('aria-expanded')).toBe('false');
    complete(Response.json(handoff.completed));
    send.mockResolvedValueOnce(Response.json(handoff.running));
    fireEvent.click(inspect());
    expect(await screen.findByText('Shell job: Running')).toBeTruthy();
  }
);

it('leaves an unscoped handoff as text and never turns a legacy result into an inspection', () => {
  const content = {
    'io.mindroom.tool_trace': {
      version: 2,
      events: [
        { ...handoff.trace.events[0], result_preview: JSON.stringify(handoff.running) },
        handoff.trace.events[1],
      ],
    },
  };
  const { container } = render(
    <MatrixClientProvider value={mx}>
      {parse(formattedBody, markerParserOptions({}, content))}
    </MatrixClientProvider>
  );
  fireEvent.click(run());
  expect(screen.getByText(label)).toBeTruthy();
  expect(screen.queryByRole('button', { name: label })).toBeNull();
  expect(within(container).getAllByRole('button')).toHaveLength(2);
  expect(route).not.toHaveBeenCalled();
});
