// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ContextType } from 'react';
import { flushSync } from 'react-dom';
import { MatrixEvent, type IContent } from 'matrix-js-sdk';
import { createEditor } from 'slate';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import '../test-utils/RoomTimeline.test.shared';
import { importBeforeTests } from '../../../test/utils/importBeforeTests';
import { ClientConfigProvider } from '../../config/useClientConfig';
import { ScreenSize, ScreenSizeProvider } from '../../lib/hooks/useScreenSize';
import { FindRevealContext, type FindRevealConsumer } from '../../messages/findReveal';
import { LIVE_REASONING_KEY } from '../../messages/live/useLiveReplyContent';
import { NO_MODEL_CHANGES } from '../../messages/modelChanges';
import { NO_VOICE_TRANSCRIPTS } from '../../messages/voiceTranscripts';
import { agentId, makeUiRoom, roomId } from '../../ui-actions/testUtils';
import { collectPaneFindRanges } from '../find/timelineFindHighlights';
import { buildTimelineFindIndex } from '../find/timelineFindIndex';
import type { TimelineMessageData } from './types';

// Keep the timeline harness's app-shell stubs, not its message or protocol stubs.
vi.doUnmock('folds');
vi.doUnmock('jotai');
vi.doUnmock('../../composer/roomInputDrafts');
vi.doUnmock('../../matrix/state/roomToParents');
vi.doUnmock('../../matrix/state/roomToUnread');
vi.doUnmock('../../threads/cross-room/roomThreadEntries');
vi.doUnmock('../../matrix/hooks/useMatrixClient');
vi.doUnmock('../../lib/time');
vi.doUnmock('../../matrix/matrix');
vi.doUnmock('../../matrix/room');
vi.doUnmock('../../messages/Message');
vi.doUnmock('../../messages/Time');
vi.doUnmock('../../messages/html/react-custom-html-parser');
vi.doUnmock('../../rich-text/CustomHtml.css');
vi.doUnmock('../../notifications/readReceipts');
vi.doUnmock('../../messages/content/RenderMessageContent');
vi.doUnmock('../../messages/content/MsgTypeRenderers');
vi.doUnmock('../../messages/content/FallbackContent');
vi.doUnmock('../../messages/layout/layout');
vi.doUnmock('../../messages/reactions/Reactions');
vi.doUnmock('../CollapsibleMessage');
vi.doUnmock('../../preferences/settings');
vi.doUnmock('../../preferences/useSetting');
vi.mock('../../plugins/messageBodyFormatters', () => ({
  useMessageBodyFormatter: () => undefined,
}));

const ROOT = '$garden';
const HINT = 'io.mindroom.start_collapsed';
const live = (body: string, hint: unknown = true): IContent => ({
  msgtype: 'm.notice',
  body,
  'io.mindroom.stream_status': 'streaming',
  'io.mindroom.conversation': true,
  'io.mindroom.suppress_push': true,
  [HINT]: hint,
});
const pending = (body: string): IContent => ({
  ...live(body),
  'io.mindroom.stream_status': 'pending',
});
const reply = (id: string, content: IContent, threadId?: string, sender = agentId) =>
  new MatrixEvent({
    room_id: roomId,
    event_id: id,
    type: 'm.room.message',
    sender,
    origin_server_ts: 10_000,
    content: {
      ...content,
      ...(threadId && { 'm.relates_to': { rel_type: 'm.thread', event_id: threadId } }),
    },
  });
const replace = (parent: MatrixEvent, ts: number, content: IContent) =>
  parent.makeReplaced(
    new MatrixEvent({
      room_id: roomId,
      event_id: `${parent.getId()}-edit-${ts}`,
      type: 'm.room.message',
      sender: parent.getSender(),
      origin_server_ts: ts,
      content: {
        ...content,
        body: `* ${content.body}`,
        'm.relates_to': { rel_type: 'm.replace', event_id: parent.getId() },
        'm.new_content': content,
      },
    })
  );

const loadFeature = () => import('./useTimelineMessageFeature');
importBeforeTests(loadFeature);
beforeEach(async () => (await import('../../../test/utils/showToolCalls')).showToolCalls());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function mount(events: MatrixEvent[], threadId?: string, stopFor?: string) {
  const { MatrixClientProvider } = await import('../../matrix/hooks/useMatrixClient');
  const { MessageLayout } = await import('../../preferences/settings');
  const { useTimelineMessageFeature } = await loadFeature();
  const { mx, room } = makeUiRoom();
  mx.store.storeRoom(room);
  vi.spyOn(mx, 'sendEvent').mockResolvedValue({ event_id: '$stop-request' });
  const timelineSet = room.getUnfilteredTimelineSet();
  if (stopFor) {
    timelineSet.relations.aggregateChildEvent(
      new MatrixEvent({
        room_id: roomId,
        event_id: '$stop-marker',
        type: 'm.reaction',
        sender: agentId,
        origin_server_ts: 11_000,
        content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: stopFor, key: '🛑' } },
      }),
      timelineSet
    );
  }
  const editor = createEditor();
  const data: TimelineMessageData = {
    threadRecordMap: new Map(),
    handleOpenReply: vi.fn(),
    approvalTimeline: {
      hiddenEventIds: new Set(),
      historyByResponseId: new Map(),
      fallbackGroupsByEventId: new Map(),
    },
    threadSummaryTimeline: { hiddenEventIds: new Set(), markersByEventId: new Map() },
    secretRequestTimeline: { hiddenEventIds: new Set() },
    voiceTranscripts: NO_VOICE_TRANSCRIPTS,
    modelChanges: NO_MODEL_CHANGES,
  };
  function Rows({ parents }: { parents: MatrixEvent[] }) {
    const feature = useTimelineMessageFeature({
      room,
      editor,
      threadId,
      showThreadRepliesInRoom: false,
      messageLayout: threadId ? MessageLayout.Modern : MessageLayout.Compact,
      messageSpacing: '400',
      hideActivity: false,
    });
    return feature.wrapExpansion(
      <>
        {parents.map((event, index) =>
          feature.renderEvent(
            {
              event,
              eventId: event.getId()!,
              index,
              timelineSet,
              collapse: false,
              highlighted: false,
            },
            data
          )
        )}
      </>
    );
  }
  const view = (parents: MatrixEvent[], reveal?: ContextType<typeof FindRevealContext>) => (
    <MatrixClientProvider value={mx}>
      <ClientConfigProvider value={{}}>
        <ScreenSizeProvider value={threadId ? ScreenSize.Mobile : ScreenSize.Desktop}>
          <FindRevealContext value={reveal}>
            <Rows parents={parents} />
          </FindRevealContext>
        </ScreenSizeProvider>
      </ClientConfigProvider>
    </MatrixClientProvider>
  );
  const { container, rerender } = render(view(events));
  return {
    container,
    mx,
    update: (parents = events, reveal?: ContextType<typeof FindRevealContext>) =>
      rerender(view(parents, reveal)),
  };
}

const WORKING = /Working.*mindroom_helper/i;
const working = (expanded: boolean) => screen.getByRole('button', { name: WORKING, expanded });

it.each([
  { view: 'a compact room', threadId: undefined },
  { view: 'a phone thread', threadId: ROOT },
])('opens the ordinary reply and stays open across edits in $view', async ({ threadId }) => {
  const first = reply('$check-one', pending('Looking at the beds.'), threadId);
  const other = reply('$check-two', live('Checking the shed.'), threadId);
  const { container, mx, update } = await mount([first, other], threadId, first.getId());
  const controls = screen.getAllByRole('button', {
    name: WORKING,
    expanded: false,
  });
  expect(controls).toHaveLength(2);
  expect(screen.queryByText('Looking at the beds.')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Stop reply' })).toBeNull();

  const control = controls[0]!;
  expect(control.tagName).toBe('BUTTON');
  const panel = document.getElementById(control.getAttribute('aria-controls') ?? '');
  expect(panel?.hidden).toBe(true);
  control.focus();
  fireEvent.click(control);
  expect(working(true)).toBe(document.activeElement);
  expect(panel?.hidden).toBe(false);
  expect(screen.getByText('Looking at the beds.')).toBeTruthy();
  expect(working(false)).toBe(controls[1]);
  expect(screen.queryByText('Checking the shed.')).toBeNull();

  replace(first, 20_000, {
    ...live('I checked the beds.'),
    format: 'org.matrix.custom.html',
    formatted_body: '<p>I checked the beds.</p><p>🔧 <code>read_file</code> [1]</p>',
    'io.mindroom.tool_trace': {
      version: 2,
      events: [{ type: 'tool_call_completed', tool_name: 'read_file', tool_call_id: 'call_1' }],
    },
  });
  update();
  expect(working(true)).toBe(control);
  expect(screen.getByText('I checked the beds.')).toBeTruthy();
  expect(screen.getByRole('button', { name: /read_file/ })).toBeTruthy();
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Stop reply' })));
  expect(mx.sendEvent).toHaveBeenCalledExactlyOnceWith(
    roomId,
    threadId ?? null,
    'm.reaction',
    { 'm.relates_to': { rel_type: 'm.annotation', event_id: '$check-one', key: '🛑' } },
    expect.any(String)
  );
  expect(screen.getByRole('button', { name: 'Stop reply' }).getAttribute('aria-disabled')).toBe(
    'true'
  );
  act(() => {
    flushSync(() => control.click());
    expect(panel?.hidden).toBe(true);
    expect(screen.queryByRole('button', { name: 'Stop reply' })).toBeNull();
    expect(container.querySelectorAll('[data-message-id="$check-one"]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-message-item="0"]')).toHaveLength(1);
  });
  fireEvent.click(control);
  const stopping = screen.getByRole('button', { name: 'Stop reply' });
  expect(stopping.getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(stopping);
  expect(mx.sendEvent).toHaveBeenCalledTimes(1);

  update([other]);
  expect(working(false)).toBeTruthy();
  update([first, other]);
  expect(working(true)).toBeTruthy();
  expect(screen.getByText('I checked the beds.')).toBeTruthy();

  replace(other, 30_000, {
    msgtype: 'm.text',
    body: 'The shed needs a latch.',
    'io.mindroom.stream_status': 'completed',
  });
  update();
  expect(
    screen
      .getByText('The shed needs a latch.')
      .closest('[data-message-id]')
      ?.getAttribute('data-message-id')
  ).toBe('$check-two');
  expect(screen.queryByRole('button', { name: WORKING, expanded: false })).toBeNull();
});

it('keeps opened thinking and tools visible when the marked reply finishes', async () => {
  const parent = reply('$working', pending('Queued'), ROOT);
  const workContent = {
    format: 'org.matrix.custom.html',
    'io.mindroom.tool_trace': {
      version: 2,
      events: [{ type: 'tool_call_completed', tool_name: 'read_file', tool_call_id: 'call_1' }],
    },
  };
  const work = '<p>Checking the beds.</p><p>🔧 <code>read_file</code> [1]</p>';
  replace(parent, 20_000, {
    ...live('Checking the beds.'),
    ...workContent,
    [LIVE_REASONING_KEY]: 'Comparing the planting dates.',
    formatted_body: work,
    'io.mindroom.ai_run': { version: 1, status: 'streaming' },
  });
  const { update } = await mount([parent], ROOT);
  fireEvent.click(working(false));
  fireEvent.click(screen.getByRole('button', { name: /Thinking/ }));
  fireEvent.click(screen.getByRole('button', { name: /read_file/ }));
  expect(screen.getByRole('button', { name: /read_file/, expanded: true })).toBeTruthy();
  expect(screen.getByText('Comparing the planting dates.')).toBeTruthy();

  replace(parent, 30_000, {
    ...workContent,
    msgtype: 'm.notice',
    body: 'The seedlings are ready.',
    formatted_body: `${work}<p>The seedlings are ready.</p>`,
    'io.mindroom.conversation': true,
    'io.mindroom.stream_status': 'completed',
    'io.mindroom.ai_run': { version: 1, status: 'completed' },
    'io.mindroom.reasoning': {
      text: 'Comparing the planting dates.',
      duration_ms: 4_000,
      segments: [{ start: 0, after_tool: 0, duration_ms: 4_000 }],
    },
  });
  update();
  expect(screen.queryByRole('button', { name: WORKING })).toBeNull();
  expect(screen.getByText('The seedlings are ready.')).toBeTruthy();
  expect(screen.getByRole('button', { name: /Worked/, expanded: true })).toBeTruthy();
  expect(screen.getByRole('button', { name: /read_file/, expanded: true })).toBeTruthy();
  expect(screen.getByText('Comparing the planting dates.')).toBeTruthy();
});

it('cold-opens a folded durable checkpoint without any live frames', async () => {
  const parent = reply('$cold', pending('Queued'), ROOT);
  replace(parent, 20_000, live('Watering the seedlings.'));
  await mount([parent], ROOT);
  expect(screen.queryByText('Watering the seedlings.')).toBeNull();
  fireEvent.click(working(false));
  expect(screen.getByText('Watering the seedlings.')).toBeTruthy();
});

it('opens only the folded row containing the active Find match', async () => {
  const target = reply('$target', pending('Queued'), ROOT);
  replace(target, 20_000, live('Mulching the seedlings.'));
  const other = reply('$other', live('Opening the greenhouse.'), ROOT);
  const { container, update } = await mount([other, target], ROOT);
  const query = 'seedlings';
  const [match] = buildTimelineFindIndex([{ event: other }, { event: target }], query);
  expect(match?.eventId).toBe('$target');
  expect(collectPaneFindRanges(container, query, match).activeRange).toBeNull();
  const consumed = new Set<FindRevealConsumer>();
  update(undefined, {
    request: { eventId: '$target', nonce: 1 },
    consume: (_request, consumer) => {
      if (consumed.has(consumer)) return false;
      consumed.add(consumer);
      return true;
    },
  });
  expect(collectPaneFindRanges(container, query, match).activeRange?.toString()).toBe(query);
  expect(screen.queryByText('Opening the greenhouse.')).toBeNull();
  expect(working(false)).toBeTruthy();
  fireEvent.click(working(true));
  expect(collectPaneFindRanges(container, query, match)).toEqual({ all: [], activeRange: null });
});

it('describes available timing and tool count without changing the Working name', async () => {
  const now = Date.now();
  const target = reply('$timed', pending('Queued'));
  vi.spyOn(target, 'getTs').mockReturnValue(now - 5_000);
  replace(target, now, {
    ...live('Mulching the seedlings.'),
    'io.mindroom.ai_run': { version: 1, status: 'streaming', tools: { count: 2 } },
  });
  await mount([target]);
  expect(screen.getByRole('button', { name: WORKING, description: /s.*2 tools/ })).toBe(
    working(false)
  );
});

it.each([
  ['an untrusted sender’s row', live('A normal row.'), '@robin:example.org'],
  ['string hint', live('A normal row.', 'true'), agentId],
  ['false hint', live('A normal row.', false), agentId],
  [
    'ordinary visible automation',
    { msgtype: 'm.text', body: 'A normal row.', 'io.mindroom.stream_status': 'streaming' },
    agentId,
  ],
  [
    'paused approval',
    { ...live('A normal row.'), 'io.mindroom.stream_status': 'approval_pending' },
    agentId,
  ],
  [
    'settled reply',
    { ...live('A normal row.'), 'io.mindroom.stream_status': 'completed' },
    agentId,
  ],
] as const)('keeps %s visible', async (_case, content, sender) => {
  await mount([reply('$ordinary', content, undefined, sender)]);
  expect(screen.getByText('A normal row.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: WORKING })).toBeNull();
});
