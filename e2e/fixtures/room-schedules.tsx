import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { createClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { color, configClass, varsClass } from 'folds';
import 'folds/dist/style.css';
import '@fontsource-variable/inter';
import '../../src/index.css';
import i18n from '../../src/app/i18n/i18n';
import { darkTheme, lightTheme } from '../../src/app/theme/colors.css';
import {
  RoomSchedulesButton,
  RoomSchedulesOverlay,
  usePendingRoomSchedules,
} from '../../src/app/schedules/RoomSchedulesButton';
import { MINDROOM_SCHEDULED_TASK_EVENT } from '../../src/app/matrix/protocol/scheduledTaskContract';
import { MatrixClientProvider } from '../../src/app/matrix/hooks/useMatrixClient';
import { useRoomEscapeReadReceipts } from '../../src/app/room/useRoomEscapeReadReceipts';
import { installOverlayFocus } from '../../src/app/lib/overlayFocus';
import { RoomTriggersDialog } from '../../src/app/triggers/RoomTriggersDialog';
import { parseRoomTriggersResponse } from '../../src/app/triggers/roomTriggersApi';
import { RoomDialogOverlay } from '../../src/app/ui/RoomDialogOverlay';

const params = new URLSearchParams(window.location.search);
const dark = params.has('dark');
if (params.has('longAction')) {
  i18n.addResource('en', 'translation', 'roomSchedules.details', 'Details'.repeat(20));
}
document.documentElement.className = `${configClass} ${varsClass} ${dark ? darkTheme : lightTheme}`;
const client = createClient({
  baseUrl: 'https://example.org',
  userId: '@alice:example.org',
  fetchFn: (input, init) => {
    if (init?.method !== 'POST' || !String(input).includes('/receipt/')) {
      return Promise.reject(new Error('Unexpected fixture request'));
    }
    window.dispatchEvent(new Event('fixture-receipt'));
    return Promise.resolve(Response.json({}));
  },
});
const room = new Room('!schedules:example.org', client, '@alice:example.org');
client.store.storeRoom(room);
void room.addLiveEvents(
  [
    new MatrixEvent({
      type: 'm.room.message',
      room_id: room.roomId,
      event_id: '$unread',
      sender: '@bob:example.org',
      origin_server_ts: 1,
      content: { msgtype: 'm.text', body: 'Unread fixture message' },
    }),
  ],
  { addToState: false }
);
const schedule = (
  id: string,
  workflow: Record<string, unknown>,
  status = 'pending',
  cron?: string
) =>
  new MatrixEvent({
    type: MINDROOM_SCHEDULED_TASK_EVENT,
    room_id: room.roomId,
    state_key: id,
    event_id: `$${id}-${status}`,
    sender: '@mindroom_agent:example.org',
    origin_server_ts: Date.now(),
    content: {
      status,
      created_at: '2026-09-15T12:00:00Z',
      updated_at:
        id === 'morning' ? '2026-09-16T12:00:00Z' : id === 'future' ? 'invalid' : undefined,
      cron_description: cron,
      workflow: JSON.stringify({ created_by: '@alice:example.org', ...workflow }),
    },
  });
room.currentState.setStateEvents([
  new MatrixEvent({
    type: 'm.room.member',
    room_id: room.roomId,
    state_key: '@alice:example.org',
    content: {
      membership: 'join',
      displayname: params.has('stress') ? 'Long display name '.repeat(20) : 'Alice',
    },
  }),
  schedule(
    'morning',
    {
      schedule_type: 'cron',
      message: 'Check `inbox` with @helper.\nSummarize urgent messages.',
      description: 'Morning inbox',
      model: params.has('stress') ? 'custom-model-'.repeat(40) : 'cheap',
      cron_schedule: {
        minute: params.has('stress') ? Array.from({ length: 60 }, (_, i) => i).join(',') : '30',
        hour: '16',
        day: '*',
        month: '*',
        weekday: '1-5',
      },
      silent: true,
      history_limit: 0,
      thread_id: '$inbox',
    },
    'pending',
    'At 09:30, Monday through Friday (America/Los_Angeles)'
  ),
  schedule('overdue', {
    schedule_type: 'once',
    execute_at: '2000-01-01T12:00:00Z',
    message: 'Send the report',
    description: 'Report reminder',
    history_limit: null,
  }),
  schedule('future', {
    schedule_type: 'once',
    execute_at: '2099-01-01T12:00:00Z',
    new_thread: true,
    thread_id: '$previous-thread',
    message: `Review https://example.org/${'long-path-'.repeat(30)}\nThen post findings.`,
    description: 'Project review',
    history_limit: 12,
  }),
  schedule('cancelled', { description: 'Cancelled reminder' }, 'cancelled'),
  schedule('completed', { description: 'Completed reminder' }, 'completed'),
]);

function Fixture() {
  const [open, setOpen] = useState(false);
  const pendingSchedules = usePendingRoomSchedules(room);
  const [statusMessage, setStatusMessage] = useState('');
  const [receiptCount, setReceiptCount] = useState(0);
  useRoomEscapeReadReceipts({ roomId: room.roomId, hideActivity: false });
  useEffect(() => installOverlayFocus(document), []);
  useEffect(() => {
    const receipt = () => setReceiptCount((count) => count + 1);
    const cancel = () => room.currentState.setStateEvents([schedule('overdue', {}, 'cancelled')]);
    window.addEventListener('cancel-schedule', cancel);
    window.addEventListener('fixture-receipt', receipt);
    return () => {
      window.removeEventListener('cancel-schedule', cancel);
      window.removeEventListener('fixture-receipt', receipt);
    };
  }, []);
  return (
    <main style={{ padding: 16, color: color.Surface.OnContainer }}>
      <RoomSchedulesButton
        total={pendingSchedules.length}
        open={open}
        onOpen={() => setOpen(true)}
      />
      {open && (
        <RoomSchedulesOverlay
          roomId={room.roomId}
          tasks={pendingSchedules}
          onClose={() => setOpen(false)}
          onOpenThread={(id) => setStatusMessage(`Opened ${id}`)}
          onCancelTask={async (task) => {
            setStatusMessage(`Cancelled ${task.taskId}`);
          }}
        />
      )}
      <p role="status">{statusMessage}</p>
      <output aria-label="Read receipts sent">{receiptCount}</output>
    </main>
  );
}
function TriggersFixture() {
  const [open, setOpen] = useState(false);
  const [enabled, setEnabled] = useState(true);
  const close = () => setOpen(false);
  useEffect(() => installOverlayFocus(document), []);
  const triggers =
    parseRoomTriggersResponse({
      triggers: [
        {
          trigger_id: 'inbox-watch',
          kind: 'room_message',
          relation: 'target',
          description: 'Inbox watch',
          owner_user_id: '@alice:example.org',
          target_thread_id: '$inbox',
          thread_mode: 'thread',
          enabled,
          can_manage: true,
        },
      ],
    }) ?? [];
  return (
    <main style={{ padding: 16 }}>
      <button type="button" onClick={() => setOpen(true)}>
        Open triggers
      </button>
      {open && (
        <RoomDialogOverlay onClose={close}>
          <RoomTriggersDialog
            roomId={room.roomId}
            triggers={triggers}
            onClose={close}
            onOpenThread={close}
            onToggleTrigger={(_, value) => {
              setEnabled(value);
              return Promise.resolve();
            }}
            onDeleteTrigger={() => Promise.reject(new Error('Unexpected deletion'))}
          />
        </RoomDialogOverlay>
      )}
    </main>
  );
}

createRoot(document.getElementById('root')!).render(
  <MatrixClientProvider value={client}>
    <MemoryRouter>{params.has('triggers') ? <TriggersFixture /> : <Fixture />}</MemoryRouter>
  </MatrixClientProvider>
);
