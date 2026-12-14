// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { ClientEvent, createClient, MatrixEvent, Room, ThreadEvent } from 'matrix-js-sdk';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { translateFromEn } from '../../test/utils/i18n';
import { ClientConfigProvider } from '../config/useClientConfig';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { registerTrustClient } from '../matrix/protocol/agentTrustStore';
import { MINDROOM_TOOL_APPROVAL_EVENT } from '../matrix/protocol/toolApproval';
import { ThreadPeek } from './ThreadPeek';

vi.mock('react-i18next', async (original) => ({
  ...(await original<object>()),
  useTranslation: () => ({ t: translateFromEn, i18n: { language: 'en' } }),
}));

const ROOM = '!room:example.org';
const ROOT = '$root';
const ME = '@reader:example.org';
const AGENT = '@mindroom_scout:example.org';
const IGNORED = '@ignored:example.org';

const message = (id: string, sender: string, ts: number, body: string) =>
  new MatrixEvent({
    event_id: id,
    room_id: ROOM,
    sender,
    origin_server_ts: ts,
    type: 'm.room.message',
    content: {
      msgtype: 'm.text',
      body,
      ...(id !== ROOT && { 'm.relates_to': { rel_type: 'm.thread', event_id: ROOT } }),
    },
  });

function fixture(root: MatrixEvent, events: MatrixEvent[], summary?: MatrixEvent) {
  const mx = createClient({ baseUrl: 'https://example.org', userId: ME });
  mx.threadSupportPending = new Promise(() => {});
  const room = new Room(ROOM, mx, ME);
  room.updateMyMembership('join');
  mx.store.storeRoom(room);
  const thread = room.createThread(ROOT, root, [], false);
  vi.spyOn(thread, 'events', 'get').mockReturnValue(events);
  const summaryReply = vi.spyOn(thread, 'replyToEvent', 'get').mockReturnValue(summary ?? null);
  return {
    mx,
    thread,
    summaryReply,
    show: () =>
      render(
        <MemoryRouter>
          <MatrixClientProvider value={mx}>
            <ClientConfigProvider value={{}}>
              <ThreadPeek room={room} thread={thread} titleId="peek-title" close={vi.fn()} />
            </ClientConfigProvider>
          </MatrixClientProvider>
        </MemoryRouter>
      ),
  };
}

afterEach(cleanup);

it('hides ignored replies from all sources and never previews the raw root title', () => {
  const root = message(ROOT, IGNORED, 1, 'Hidden root text');
  Object.assign(root.event.content!, {
    format: 'org.matrix.custom.html',
    formatted_body: '<span data-mx-spoiler>Hidden root text</span>',
  });
  const older = message('$older', ME, 10, 'Earlier visible reply');
  const hidden = message('$hidden', IGNORED, 20, 'Ignored timeline reply');
  const summary = message('$summary', IGNORED, 30, 'Ignored summary reply');
  const bundle = message('$bundle', IGNORED, 40, 'Ignored bundled reply');
  root.setUnsigned({ 'm.relations': { 'm.thread': { 'io.mindroom.latest_reply': bundle.event } } });
  const f = fixture(root, [older, hidden], summary);
  f.show();
  expect(screen.getByRole('heading', { name: 'Thread' })).toBeTruthy();
  expect(screen.queryByText('Hidden root text')).toBeNull();
  expect(screen.getByText('Ignored bundled reply')).toBeTruthy();

  const ignore = new MatrixEvent({
    type: 'm.ignored_user_list',
    content: { ignored_users: { [IGNORED]: {} } },
  });
  void act(() => {
    f.mx.store.storeAccountDataEvents([ignore]);
    f.mx.emit(ClientEvent.AccountData, ignore);
  });

  expect(screen.getByText('Earlier visible reply')).toBeTruthy();
  expect(screen.queryByText(IGNORED)).toBeNull();
  expect(screen.queryByText(/Ignored .* (reply|text)/)).toBeNull();
});

it.each(['timeline', 'summary', 'bundle'])(
  'keeps a streaming reply above a %s approval',
  (source) => {
    const root = message(ROOT, ME, 1, 'Plan');
    const reply = message('$progress', AGENT, 10, 'Looking into it');
    reply.event.content!['io.mindroom.stream_status'] = 'streaming';
    const approval = new MatrixEvent({
      ...reply.event,
      event_id: '$approval',
      type: MINDROOM_TOOL_APPROVAL_EVENT,
      origin_server_ts: 20,
      content: {
        status: 'pending',
        'm.relates_to': { rel_type: 'm.thread', event_id: ROOT },
      },
    });
    const events = [reply];
    const f = fixture(root, events, reply);
    f.show();
    expect(screen.getByText('Looking into it')).toBeTruthy();

    void act(() => {
      if (source === 'timeline') events.push(approval);
      if (source === 'summary') f.summaryReply.mockReturnValue(approval);
      if (source === 'bundle') {
        root.setUnsigned({
          'm.relations': { 'm.thread': { 'io.mindroom.latest_reply': approval.event } },
        });
      }
      f.thread.emit(ThreadEvent.Update, f.thread);
    });
    expect(screen.getByText('Looking into it')).toBeTruthy();
  }
);

it('brings a finishing reply forward without promoting later ordinary edits', () => {
  const root = message(ROOT, ME, 1, 'Plan');
  const agent = message('$agent', AGENT, 10, 'Checking');
  const followUp = message('$follow-up', ME, 20, 'Notes attached');
  const events = [agent, followUp];
  const f = fixture(root, events, followUp);
  const stop = registerTrustClient(f.mx);
  const revise = (ts: number, body: string, status?: string) => {
    const edit = new MatrixEvent({
      ...agent.event,
      event_id: `$edit-${ts}`,
      origin_server_ts: ts,
      content: {
        'm.relates_to': { rel_type: 'm.replace', event_id: agent.getId() },
        'm.new_content': { msgtype: 'm.text', body, 'io.mindroom.stream_status': status },
      },
    });
    void act(() => {
      agent.makeReplaced(edit);
      f.thread.emit(ThreadEvent.Update, f.thread);
    });
    return edit;
  };

  try {
    f.show();
    revise(15, 'Still checking', 'streaming');
    expect(screen.getByText('Notes attached')).toBeTruthy();
    const finish = revise(30, 'Review complete', 'completed');
    expect(screen.getByText('Review complete')).toBeTruthy();
    agent.setUnsigned({ 'm.relations': { 'm.replace': finish.event } });

    const next = message('$next', ME, 40, 'Next review');
    void act(() => {
      events.push(next);
      f.thread.emit(ThreadEvent.NewReply, f.thread, next);
    });
    revise(50, 'Review complete!');
    expect(screen.getByText('Next review')).toBeTruthy();
    expect(screen.queryByText('Review complete!')).toBeNull();
  } finally {
    stop();
  }
});
