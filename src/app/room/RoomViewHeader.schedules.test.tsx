// @vitest-environment jsdom
import { DestinationTestProvider } from '../navigation/test-utils/DestinationTestProvider';
import { createStore, Provider } from 'jotai';
import { MatrixEvent, MsgType, RelationType } from 'matrix-js-sdk';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import slot from '../matrix/protocol/__fixtures__/schedule-slot.json';
import type { ParsedScheduledTask } from '../matrix/protocol/scheduledTaskContract';
import { StateEvent } from '../matrix/types/room';
import { getPendingRoomSchedules } from '../schedules/roomSchedules';
import { RoomViewHeader, type RoomViewHeaderProps } from './RoomViewHeader';

type CapturedOverlayProps = {
  onOpenThread: (threadId: string) => void;
  onCancelTask?: (task: ParsedScheduledTask) => Promise<void>;
};

const {
  perms,
  roomState,
  sendMessage,
  makeTxnId,
  getEventForTxnId,
  discardFailedLocalEcho,
  navigateRoomThread,
  overlayCapture,
} = vi.hoisted(() => ({
  perms: { canSend: true },
  roomState: {
    roomId: '!room:example.org',
    tombstone: undefined as { getType: () => StateEvent } | undefined,
  },
  sendMessage: vi.fn(async () => ({ event_id: '$sent' })),
  makeTxnId: vi.fn(() => 'txn-1'),
  getEventForTxnId: vi.fn((_txnId: string) => undefined as unknown),
  discardFailedLocalEcho: vi.fn(),
  navigateRoomThread: vi.fn(),
  overlayCapture: {
    openTrigger: undefined as (() => void) | undefined,
    props: undefined as CapturedOverlayProps | undefined,
  },
}));

vi.mock('react-router-dom', () => ({ useNavigate: () => vi.fn() }));
vi.mock('folds', async (importOriginal) => ({
  ...(await importOriginal<typeof import('folds')>()),
  PopOut: ({ anchor, content }: { anchor?: unknown; content: React.ReactNode }) =>
    anchor ? content : null,
}));
vi.mock('../notifications/MarkRoomReadMenuItem', () => ({ MarkRoomReadMenuItem: () => null }));
vi.mock('../rooms/archive/ArchiveRoomMenuItem', () => ({ ArchiveRoomMenuItem: () => null }));
vi.mock('../notifications/RoomNotificationSwitcher', () => ({
  RoomNotificationModeSwitcher: () => null,
}));
vi.mock('../matrix/hooks/useRoomsNotificationPreferences', () => ({
  getRoomNotificationMode: () => 'all_messages',
  getRoomNotificationModeIcon: () => undefined,
  useRoomsNotificationPreferencesContext: () => ({}),
}));
vi.mock('focus-trap-react', () => ({
  FocusTrap: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('../ui/page/Page', () => ({
  PageHeader: ({ children, ref }: React.PropsWithChildren<{ ref?: React.Ref<HTMLElement> }>) => (
    <header ref={ref}>{children}</header>
  ),
}));
vi.mock('../avatars/RoomAvatar', () => ({ RoomAvatar: () => null, RoomIcon: () => null }));
vi.mock('../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => ({
    getSafeUserId: () => '@me:example.org',
    getRoom: () => null,
    makeTxnId,
    sendMessage,
  }),
}));
vi.mock('../matrix/protocol/pendingLocalEcho', () => ({ discardFailedLocalEcho }));
vi.mock('../matrix/session/useSessionStore', async (original) => ({
  ...(await original<typeof import('../matrix/session/useSessionStore')>()),
  useActiveSession: () => ({ sessionId: 'me-session' }),
}));
vi.mock('../matrix/hooks/useRoom', () => ({
  useRoom: () => ({
    roomId: roomState.roomId,
    name: 'General',
    getJoinRule: () => undefined,
    isSpaceRoom: () => false,
    getEventForTxnId,
  }),
  useIsDirectRoom: () => false,
}));
vi.mock('../matrix/hooks/useSpace', () => ({ useSpaceOptionally: () => undefined }));
vi.mock('../matrix/hooks/useMediaAuthentication', () => ({ useMediaAuthentication: () => false }));
vi.mock('../matrix/hooks/useRoomMeta', () => ({
  useRoomAvatar: () => undefined,
  useRoomName: () => 'General',
  useRoomTopic: () => undefined,
}));
vi.mock('../matrix/hooks/useStateEvent', () => ({
  useStateEvent: (_room: unknown, type: string) =>
    type === `${StateEvent.RoomTombstone}` ? roomState.tombstone : undefined,
}));
vi.mock('../matrix/hooks/usePowerLevels', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../matrix/hooks/usePowerLevels')>()),
  usePowerLevels: () => ({}),
  usePowerLevelsContext: () => ({}),
}));
vi.mock('../matrix/hooks/useRoomCreators', () => ({ useRoomCreators: () => new Set() }));
vi.mock('../matrix/hooks/useRoomPermissions', () => ({
  useRoomPermissions: () => ({
    action: () => false,
    event: (type: string) => (type === 'm.room.message' ? perms.canSend : false),
    stateEvent: () => false,
  }),
}));
vi.mock('../event-store/threads/useThreadPinning', () => ({ usePinnedEventIds: () => [] }));
vi.mock('../messages/pins/RoomPinMenu', () => ({ RoomPinMenu: () => null }));
vi.mock('../navigation/useRoomNavigate', () => ({
  useRoomNavigate: () => ({ navigateRoomThread }),
}));
vi.mock('../navigation/useRoomSettingsState', () => ({ useOpenRoomSettings: () => vi.fn() }));
vi.mock('../triggers/useRoomTriggers', () => import('../triggers/useRoomTriggers.test.shared'));
vi.mock('../schedules/RoomSchedulesButton', () => ({
  RoomSchedulesButton: ({ onOpen }: { onOpen: () => void }) => {
    overlayCapture.openTrigger = onOpen;
    return null;
  },
  RoomSchedulesMenuEntry: () => null,
  RoomSchedulesOverlay: (props: CapturedOverlayProps) => {
    overlayCapture.props = props;
    return <div data-schedule-overlay="" />;
  },
  usePendingRoomSchedules: () => [],
}));
vi.mock('../lib/hooks/useScreenSize', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/hooks/useScreenSize')>()),
  useScreenSizeContext: () => 'Desktop',
}));
vi.mock('../navigation/useRoomViewMode', () => ({
  invalidateRoomMindroomAgent: () => undefined,
  useRoomHasMindroomAgent: () => false,
  useRoomViewMode: () => ({
    viewMode: 'compact',
    setViewMode: vi.fn(),
    availableViewModes: ['compact', 'threaded', 'classic'],
  }),
}));

const task = (overrides: Partial<ParsedScheduledTask> = {}): ParsedScheduledTask => ({
  taskId: 'sched-1',
  status: 'pending',
  threadId: null,
  newThread: false,
  executeAt: null,
  scheduleType: 'once',
  ...overrides,
});

let renderer: ReactTestRenderer | undefined;
afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  localStorage.clear();
  perms.canSend = true;
  roomState.roomId = '!room:example.org';
  roomState.tombstone = undefined;
  sendMessage.mockReset();
  sendMessage.mockResolvedValue({ event_id: '$sent' });
  makeTxnId.mockClear();
  getEventForTxnId.mockReset();
  discardFailedLocalEcho.mockClear();
  navigateRoomThread.mockClear();
  overlayCapture.openTrigger = undefined;
  overlayCapture.props = undefined;
});

const renderAndOpen = (props: RoomViewHeaderProps = {}) => {
  const store = createStore();
  act(() => {
    renderer = create(
      <Provider store={store}>
        <DestinationTestProvider>
          <RoomViewHeader hasMindroomAgents {...props} />
        </DestinationTestProvider>
      </Provider>
    );
  });
  act(() => overlayCapture.openTrigger?.());
};

describe('RoomViewHeader schedule actions', () => {
  it('does not expose schedules in a room without MindRoom agents', () => {
    renderAndOpen({ hasMindroomAgents: false });
    expect(overlayCapture.openTrigger).toBeUndefined();
    expect(overlayCapture.props).toBeUndefined();
  });

  it.each([
    { canSend: true, tombstoned: false, canCancel: true },
    { canSend: false, tombstoned: false, canCancel: false },
    { canSend: true, tombstoned: true, canCancel: false },
  ])('gates cancel on send permission and tombstone (%j)', ({ canSend, tombstoned, canCancel }) => {
    perms.canSend = canSend;
    if (tombstoned) roomState.tombstone = { getType: () => StateEvent.RoomTombstone };
    renderAndOpen();
    expect(Boolean(overlayCapture.props!.onCancelTask)).toBe(canCancel);
  });

  it('does not reopen schedules when returning to the original room or thread', () => {
    const store = createStore();
    const show = (threadId?: string) => (
      <Provider store={store}>
        <DestinationTestProvider>
          <RoomViewHeader hasMindroomAgents openThreadId={threadId} />
        </DestinationTestProvider>
      </Provider>
    );
    const overlays = () => renderer?.root.findAllByProps({ 'data-schedule-overlay': '' });
    act(() => {
      renderer = create(show('$original'));
    });
    act(() => overlayCapture.openTrigger?.());
    expect(overlays()).toHaveLength(1);
    act(() => renderer?.update(show('$different')));
    expect(overlays()).toHaveLength(0);
    act(() => renderer?.update(show('$original')));
    expect(overlays()).toHaveLength(0);
    act(() => overlayCapture.openTrigger?.());
    expect(overlays()).toHaveLength(1);
    roomState.roomId = '!other:example.org';
    act(() => renderer?.update(show()));
    expect(overlays()).toHaveLength(0);
    roomState.roomId = '!room:example.org';
    act(() => renderer?.update(show('$original')));
    expect(overlays()).toHaveLength(0);
  });

  it('opens the scheduled thread in the current room', () => {
    renderAndOpen({ threadId: '$current' });
    overlayCapture.props!.onOpenThread('$scheduled');
    expect(navigateRoomThread).toHaveBeenCalledExactlyOnceWith('!room:example.org', '$scheduled');
  });

  it('sends !cancel_schedule to thread or room with txnId, discards failed echo, and blocks unsafe IDs or unconfirmed threads', async () => {
    renderAndOpen();

    const successorId = 's1_abc_defghijklmno_0123456789ABCDEF';
    const [successor] = getPendingRoomSchedules([
      new MatrixEvent({ ...slot, content: { ...slot.content, task_id: successorId } }),
    ]);
    await overlayCapture.props!.onCancelTask!(successor!);
    expect(sendMessage).toHaveBeenLastCalledWith(
      '!room:example.org',
      '$example-thread',
      {
        msgtype: MsgType.Text,
        body: `!cancel_schedule ${successorId}`,
        'm.relates_to': {
          rel_type: RelationType.Thread,
          event_id: '$example-thread',
          is_falling_back: true,
          'm.in_reply_to': { event_id: '$example-thread' },
        },
      },
      'txn-1'
    );

    await overlayCapture.props!.onCancelTask!(task({ taskId: 'room-1', threadId: null }));
    expect(sendMessage).toHaveBeenLastCalledWith(
      '!room:example.org',
      null,
      { msgtype: MsgType.Text, body: '!cancel_schedule room-1' },
      'txn-1'
    );

    const failedEvent = { getId: () => '~local-failed' };
    getEventForTxnId.mockReturnValueOnce(failedEvent);
    sendMessage.mockRejectedValueOnce(new Error('send failed'));
    await expect(overlayCapture.props!.onCancelTask!(task({ taskId: 'room-2' }))).rejects.toThrow(
      'send failed'
    );
    expect(discardFailedLocalEcho).toHaveBeenCalledWith(expect.anything(), failedEvent);

    sendMessage.mockClear();
    await expect(overlayCapture.props!.onCancelTask!(task({ taskId: 'all' }))).rejects.toThrow(
      'Unsupported task ID'
    );
    await expect(
      overlayCapture.props!.onCancelTask!(task({ taskId: 'p1', threadId: '~local' }))
    ).rejects.toThrow('Unconfirmed thread destination');
    expect(sendMessage).not.toHaveBeenCalled();
  });
});
