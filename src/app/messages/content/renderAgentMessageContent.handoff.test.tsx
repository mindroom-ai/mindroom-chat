// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { createClient, MatrixEvent } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { showToolCalls } from '../../../test/utils/showToolCalls';
import { MindroomTransport } from '../../computer/mindroomTransport';
import { ClientConfigProvider } from '../../config/useClientConfig';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { ToolCallMessageContext } from '../agent-run/toolCallStatus';
import { liveDocsContent } from '../live/useLiveReplyContent';
import { ManualExpansionStateContext } from '../manualExpansionState';
import handoff from '../__fixtures__/nested-tool-handoff.json';
import { renderAgentMessageContent } from './renderAgentMessageContent';

const route = vi.hoisted(() => vi.fn());
vi.mock('../../computer/useAgentMindroomServer', () => ({ useAgentMindroomServer: route }));
vi.mock('../../matrix/hooks/useJoinedRoom', () => ({ useJoinedRoom: () => ({}) }));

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
const reply = (ended: boolean, expansion: Map<string, boolean>) => (
  <MatrixClientProvider value={mx}>
    <ClientConfigProvider value={{}}>
      <ManualExpansionStateContext value={expansion}>
        <ToolCallMessageContext value={{ ...scope, jobScope: scope }}>
          {renderAgentMessageContent({
            mEvent,
            fromMindroomAgent: true,
            displayName: 'Agent',
            msgType: ended ? 'm.text' : 'm.notice',
            content: ended ? finished : streamed,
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
