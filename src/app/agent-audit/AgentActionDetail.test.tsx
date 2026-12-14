// @vitest-environment jsdom
import { type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { createClient, MatrixEvent, Room, RoomEvent } from 'matrix-js-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { focusRoomTimelineOptions } from '../routes/roomNavigateState';
import { AgentActionDetailModal } from './AgentActionDetailModal';
import type { AgentAction } from './agentAuditTypes';
import { action, detail, roomId, userId } from './agentAudit.test.shared';
import { useAgentActionContext } from './useAgentActionContext';
import { useAgentActionDetail } from './useAgentAudit';

const navigation = vi.hoisted(() => ({
  navigateRoom: vi.fn(),
  navigateRoomFocusEvent: vi.fn(),
  navigateRoomThreadDirect: vi.fn(),
}));
vi.mock('../navigation/useRoomNavigate', () => ({ useRoomNavigate: () => navigation }));
vi.unmock('../ui/glass/GlassPrimitives');
// jsdom has no tabbable layout. Playwright exercises the actual trap and overlay.
vi.mock('focus-trap-react', () => ({
  FocusTrap: ({ children }: { children: ReactNode }) => children,
}));

const open = (
  record: AgentAction,
  response: Promise<Response>,
  membership?: 'join' | 'invite' | 'leave'
) => {
  const mx = createClient({ baseUrl: 'https://matrix.example.test', userId });
  const room = membership ? new Room(roomId, mx, userId) : null;
  if (room && membership) {
    room.name = 'Workshop';
    room.updateMyMembership(membership);
  }
  vi.spyOn(mx, 'getRoom').mockReturnValue(room);
  const transport = { key: 'https://audit.example.test', send: vi.fn(() => response) };
  const close = vi.fn();
  const rooms = new Map(room && membership === 'join' ? [[roomId, room]] : []);
  const items = [record];
  function Detail() {
    const query = useAgentActionDetail(transport, userId, record.action_id);
    const { isTargetRedacted } = useAgentActionContext(items, rooms, query.data);
    return (
      <AgentActionDetailModal
        action={record}
        opener={document.createElement('button')}
        formatTime={(value) => value}
        close={close}
        query={query}
        isTargetRedacted={isTargetRedacted}
      />
    );
  }
  render(
    <MatrixClientProvider value={mx}>
      <QueryClientProvider client={new QueryClient()}>
        <Detail />
      </QueryClientProvider>
    </MatrixClientProvider>
  );
  return { dialog: within(screen.getByRole('dialog', { name: 'Action detail' })), close, mx, room };
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('audit detail', () => {
  it('renders optimistic list fields, then all redacted detail as plain text', async () => {
    let finish: (response: Response) => void = () => undefined;
    const pending = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    const { dialog, close } = open(action, pending, 'join');
    expect(dialog.getByText(action.summary)).toBeTruthy();
    expect(dialog.getByRole('status').textContent).toBe('Loading action detail…');
    expect(dialog.queryByText('Metadata')).toBeNull();
    finish(Response.json(detail));
    await dialog.findByText('12 ms');
    const dialogNode = screen.getByRole('dialog');
    expect([...dialogNode.querySelectorAll('pre > code')].map((node) => node.textContent)).toEqual([
      detail.redacted_error_preview,
      detail.redacted_args_preview,
      detail.redacted_result_preview,
      JSON.stringify(detail.metadata, null, 2),
    ]);
    expect(dialogNode.querySelector('pre img, pre script, pre strong, pre iframe')).toBeNull();
    fireEvent.click(dialog.getByRole('button', { name: 'Close action detail' }));
    expect(close).toHaveBeenCalledOnce();
  });

  it('leads with readable context and the error, keeping the original record below it', async () => {
    const failed = {
      ...action,
      summary: 'Tool call failed',
      tool_name: 'google_calendar_write',
      status: 'failed',
    } as const;
    const { dialog } = open(
      failed,
      Promise.resolve(Response.json({ ...detail, ...failed, metadata: {} })),
      'join'
    );
    expect(dialog.getByRole('heading', { name: 'Google Calendar change failed' })).toBeTruthy();
    expect(dialog.getByText('Workshop')).toBeTruthy();
    const error = await dialog.findByText(/fixture error/);
    const id = dialog.getByText(action.action_id);
    expect(error.compareDocumentPosition(id) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(dialog.getByText(failed.summary)).toBeTruthy();
    expect(dialog.getByText(failed.tool_name)).toBeTruthy();
    expect(dialog.getByText('failed', { exact: true })).toBeTruthy();
    expect(dialog.queryByText('Metadata')).toBeNull();
  });

  it('does not show joined room context for a detail redacted since the list loaded', async () => {
    const { dialog } = open(
      action,
      Promise.resolve(Response.json({ ...detail, summary: '[redacted]' })),
      'join'
    );
    await dialog.findByRole('heading', { name: 'Action redacted' });
    expect(dialog.queryByText('Workshop')).toBeNull();
    expect(dialog.queryByRole('button', { name: /Jump to room/ })).toBeNull();
  });

  it('blocks a stale jump at click time and removes it while the dialog stays open', async () => {
    const eventId = '$target';
    const record = { ...detail, event_id: eventId };
    const response = Promise.resolve(Response.json(record));
    const { dialog, mx, room, close } = open(record, response, 'join');
    if (!room) throw new Error('Expected a joined room');
    await dialog.findByText('Metadata');
    const jump = dialog.getByRole('button', { name: 'Jump to room / message' });
    const redactionEvent = {
      event_id: '$redaction',
      type: 'm.room.redaction',
      room_id: roomId,
      sender: userId,
      origin_server_ts: 102,
      redacts: eventId,
      content: { redacts: eventId },
      unsigned: {},
    };
    const redaction = new MatrixEvent(redactionEvent);
    const target = new MatrixEvent({
      event_id: eventId,
      unsigned: { redacted_because: redactionEvent },
    });
    vi.spyOn(room, 'findEventById').mockReturnValue(target);
    fireEvent.click(jump);
    expect(navigation.navigateRoomFocusEvent).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    act(() => {
      mx.emit(RoomEvent.Redaction, redaction, room);
    });
    expect(dialog.queryByRole('button', { name: 'Jump to room / message' })).toBeNull();
  });

  it('shows the expired status returned by the detail endpoint', async () => {
    const { dialog } = open(
      action,
      Promise.resolve(Response.json({ ...detail, status: 'expired' }))
    );
    expect(await dialog.findByText('Expired')).toBeTruthy();
    expect(dialog.queryByText('Completed')).toBeNull();
  });

  it.each([
    [404, /no longer available/],
    [403, /do not have permission/],
  ] as const)('shows an inline detail refusal for %i', async (status, message) => {
    const { dialog } = open(action, Promise.resolve(new Response(null, { status })));
    expect((await dialog.findByRole('alert')).textContent).toMatch(message);
    expect(dialog.queryByText('Metadata')).toBeNull();
  });

  it.each(['invite', 'leave', undefined] as const)(
    'does not offer a jump for room membership %s',
    async (membership) => {
      const { dialog } = open(action, Promise.resolve(Response.json(detail)), membership);
      await dialog.findByText('Metadata');
      expect(dialog.queryByRole('button', { name: /Jump to room/ })).toBeNull();
    }
  );

  it('does not offer a jump when the action has no room', async () => {
    const { dialog } = open(
      { ...action, room_id: null },
      Promise.resolve(Response.json({ ...detail, room_id: null })),
      'join'
    );
    await dialog.findByText('Metadata');
    expect(dialog.queryByRole('button', { name: /Jump to room/ })).toBeNull();
  });

  it('focuses the room message rows for a settled standalone approval', async () => {
    const record = {
      ...detail,
      category: 'approval',
      status: 'approved',
      event_id: '$approval',
    } as const;
    const { dialog } = open(record, Promise.resolve(Response.json(record)), 'join');
    await dialog.findByText('Metadata');
    fireEvent.click(dialog.getByRole('button', { name: 'Jump to room / message' }));
    expect(navigation.navigateRoomFocusEvent).toHaveBeenCalledExactlyOnceWith(
      roomId,
      '$approval',
      focusRoomTimelineOptions
    );
  });

  it.each([
    ['$thread', '$event', 'navigateRoomThreadDirect', [roomId, '$thread', '$event']],
    ['$thread', null, 'navigateRoomThreadDirect', [roomId, '$thread', undefined]],
    [null, '$event', 'navigateRoomFocusEvent', [roomId, '$event']],
    [null, null, 'navigateRoom', [roomId]],
  ] as const)(
    'closes before navigating to a joined room (thread %s, event %s)',
    async (threadId, eventId, method, args) => {
      const { dialog, close } = open(
        action,
        Promise.resolve(Response.json({ ...detail, thread_id: threadId, event_id: eventId })),
        'join'
      );
      await dialog.findByText('Metadata');
      fireEvent.click(
        dialog.getByRole('button', { name: threadId ? 'Open thread' : 'Jump to room / message' })
      );
      expect(navigation[method]).toHaveBeenCalledExactlyOnceWith(...args);
      expect(close).toHaveBeenCalledBefore(navigation[method]);
      expect(Object.values(navigation).filter((fn) => fn.mock.calls.length)).toHaveLength(1);
    }
  );
});
