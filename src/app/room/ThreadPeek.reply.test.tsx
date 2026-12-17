// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import {
  ClientEvent,
  createClient,
  EventStatus,
  MatrixEvent,
  Room,
  RoomEvent,
  ThreadEvent,
  type MatrixClient,
  type Thread,
} from 'matrix-js-sdk';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { showToolCalls } from '../../test/utils/showToolCalls';
import * as attachmentRepository from '../event-store/cache/attachmentRepository';
import { getBundledThreadPreviews } from '../event-store/threads/threadBundledPreviews';
import {
  buildPerTagStateKey,
  MINDROOM_THREAD_TAGS_EVENT,
  RESOLVED_TAG,
} from '../event-store/threads/threadTags';
import { ClientConfigProvider } from '../config/useClientConfig';
import { closeClient } from '../matrix/client/closeClient';
import { keepUnopenedThreadEditsShown } from '../matrix/client/unopenedThreadEdits';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { registerTrustClient } from '../matrix/protocol/agentTrustStore';
import {
  getLongTextSource,
  hydrateLongTextSource,
  withLongTextSidecarMetadata,
} from '../matrix/protocol/longText';
import { MINDROOM_SECRET_REQUEST_KEY } from '../matrix/protocol/secretRequest';
import {
  secretRequestEditContent,
  secretRequestPayload,
} from '../matrix/protocol/secretRequest.test.shared';
import { MINDROOM_TOOL_APPROVAL_EVENT } from '../matrix/protocol/toolApproval';
import { ThreadPeek } from './ThreadPeek';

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

const showPeek = (mx: MatrixClient, room: Room, thread: Thread, linkedReplyId?: string) =>
  render(
    <MemoryRouter>
      <MatrixClientProvider value={mx}>
        <ClientConfigProvider value={{}}>
          <ThreadPeek
            room={room}
            thread={thread}
            linkedReplyId={linkedReplyId}
            titleId="peek-title"
            close={vi.fn()}
          />
        </ClientConfigProvider>
      </MatrixClientProvider>
    </MemoryRouter>
  );

function fixture(root: MatrixEvent, events: MatrixEvent[], summary?: MatrixEvent) {
  const mx = createClient({ baseUrl: 'https://example.org', userId: ME });
  onTestFinished(() => closeClient(mx));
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
    show: () => showPeek(mx, room, thread),
  };
}

afterEach(cleanup);

it('shows when the linked thread is resolved and removes the label when it reopens', () => {
  const { thread, show } = fixture(message(ROOT, ME, 1, 'Plan'), []);
  const setResolved = (resolved: boolean) => {
    void act(() => {
      thread.room.currentState.setStateEvents([
        new MatrixEvent({
          event_id: resolved ? '$resolve' : '$reopen',
          room_id: ROOM,
          type: MINDROOM_THREAD_TAGS_EVENT,
          state_key: buildPerTagStateKey(ROOT, RESOLVED_TAG),
          sender: ME,
          content: resolved ? { set_by: ME, set_at: '2026-11-30T00:00:00.000Z' } : {},
        }),
      ]);
    });
  };

  show();
  expect(screen.queryByText('Resolved')).toBeNull();
  setResolved(true);
  expect(screen.getByText('Resolved')).toBeTruthy();
  setResolved(false);
  expect(screen.queryByText('Resolved')).toBeNull();
});

function captionedFile(id: string) {
  const file = message(id, ME, 10, 'notes.txt');
  const part = { version: 2, id: 'send', total: 2 };
  Object.assign(file.getOriginalContent(), {
    msgtype: 'm.file',
    url: 'mxc://example.org/notes',
    'io.mindroom.submission': { ...part, more: true, index: 0, role: 'attachment' },
  });
  const caption = message('$caption', ME, 20, 'The notes');
  caption.getOriginalContent()['io.mindroom.submission'] = {
    ...part,
    more: false,
    index: 1,
    role: 'caption',
  };
  return { file, caption };
}

it('hides a reply known only from the cached root after a valid sync redaction', async () => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: ME });
  onTestFinished(() => closeClient(mx));
  mx.threadSupportPending = new Promise(() => {});
  const room = new Room(ROOM, mx, ME);
  mx.store.storeRoom(room);
  mx.reEmitter.reEmit(room, [RoomEvent.Redaction, RoomEvent.Timeline]);
  const sync = (events: MatrixEvent[], fromCache = false) =>
    room.addLiveEvents(
      events.map(({ event }) => mx.getEventMapper()(event)),
      {
        addToState: false,
        fromCache,
      }
    );
  const root = message(ROOT, ME, 1, 'Plan');
  const reply = message('$detached', AGENT, 10, 'A detached reply');
  const title = message('$title', AGENT, 20, 'Thread title');
  Object.assign(title.getOriginalContent(), {
    msgtype: 'm.notice',
    'io.mindroom.thread_summary': { summary: 'Thread title' },
  });
  root.setUnsigned({
    'm.relations': {
      'm.thread': { count: 2, latest_event: title.event, 'io.mindroom.latest_reply': reply.event },
    },
  });
  const staleRoot = new MatrixEvent(structuredClone(root.event));
  await sync([root], true);
  const thread = room.createThread(ROOT, room.findEventById(ROOT), [], false, true);
  expect(thread.replyToEvent?.getId()).toBe('$title');
  expect(room.findEventById('$detached')).toBeUndefined();
  const peek = showPeek(mx, room, thread);
  expect(screen.getByText('A detached reply')).toBeTruthy();
  expect(screen.getByText('2 replies')).toBeTruthy();

  const removeBy = async (id: string, sender: string) => {
    const redaction = new MatrixEvent({
      event_id: id,
      room_id: ROOM,
      type: 'm.room.redaction',
      sender,
      redacts: '$detached',
      content: { redacts: '$detached' },
    });
    await act(async () => sync([redaction]));
    return redaction;
  };
  const invalid = await removeBy('$invalid', '@stranger:other.org');
  expect(screen.getByText('A detached reply')).toBeTruthy();
  await removeBy('$valid', AGENT);
  expect(screen.queryByText('A detached reply')).toBeNull();
  expect(screen.getByText('No reply preview available.')).toBeTruthy();
  expect(screen.queryByText(/^\d+ repl(?:y|ies)$/)).toBeNull();
  expect(reply.getContent().body).toBeUndefined();

  peek.unmount();
  showPeek(mx, room, thread);
  expect(screen.queryByText('A detached reply')).toBeNull();
  expect(screen.getByText('No reply preview available.')).toBeTruthy();
  expect(screen.queryByText(/^\d+ repl(?:y|ies)$/)).toBeNull();
  expect(getBundledThreadPreviews(room, staleRoot).reply).toBeUndefined();
  expect(invalid.getAssociatedId()).toBeUndefined();
  expect(invalid.getContent().redacts).toBeUndefined();
});

it('keeps the latest confirmed reply above a failed local echo', () => {
  const root = message(ROOT, ME, 1, 'Plan');
  const confirmed = message('$confirmed', ME, 10, 'Sent reply');
  const failed = message(`~${ROOM}:failed`, ME, 20, 'Unsent reply');
  failed.setStatus(EventStatus.NOT_SENT);
  fixture(root, [confirmed, failed]).show();

  expect(screen.getByText('Sent reply')).toBeTruthy();
  expect(screen.queryByText('Unsent reply')).toBeNull();
});

it('drops the stale root count after redacting a reply in a fully loaded thread', () => {
  const root = message(ROOT, ME, 1, 'Plan');
  const older = message('$older', ME, 10, 'Older reply');
  const latest = message('$latest', ME, 20, 'Latest reply');
  root.setUnsigned({ 'm.relations': { 'm.thread': { count: 2, latest_event: latest.event } } });
  const { thread, show } = fixture(root, [root, older, latest], latest);
  thread.initialEventsFetched = true;
  const length = vi.spyOn(thread, 'length', 'get').mockReturnValue(2);
  show();
  expect(screen.getByText('2 replies')).toBeTruthy();

  void act(() => {
    const redaction = new MatrixEvent({ type: 'm.room.redaction', redacts: '$older' });
    older.makeRedacted(redaction, thread.room);
    length.mockReturnValue(1);
    thread.emit(ThreadEvent.Update, thread);
  });

  expect(screen.getByText('1 reply')).toBeTruthy();
  expect(screen.getByText('Latest reply')).toBeTruthy();
});

it('folds a threaded upload caption into the root instead of counting it as a reply', () => {
  const { file: root, caption } = captionedFile(ROOT);
  const count = (n: number) =>
    root.setUnsigned({ 'm.relations': { 'm.thread': { count: n, latest_event: caption.event } } });
  count(1);
  const events = [caption];
  const f = fixture(root, events, caption);
  f.show();
  expect(screen.queryByText('The notes')).toBeNull();
  expect(screen.getByText('0 replies')).toBeTruthy();
  expect(screen.getByText('No replies yet')).toBeTruthy();

  void act(() => {
    events.unshift(message('$peer', IGNORED, 15, 'Independent reply'));
    count(2);
    f.thread.emit(ThreadEvent.Update, f.thread);
  });
  expect(screen.getByText('Independent reply')).toBeTruthy();
  expect(screen.getByText('1 reply')).toBeTruthy();
});

it('previews a linked root caption without counting it as a reply', () => {
  const { file: root, caption } = captionedFile(ROOT);
  const { mx, thread } = fixture(root, [caption], caption);
  showPeek(mx, thread.room, thread, caption.getId());
  expect(screen.getByText('The notes')).toBeTruthy();
  expect(screen.getByText('0 replies')).toBeTruthy();
});

it('previews a file reply’s caption and edit without counting it separately', () => {
  const root = message(ROOT, ME, 1, 'Plan');
  const { file, caption } = captionedFile('$file');
  root.setUnsigned({ 'm.relations': { 'm.thread': { count: 2, latest_event: caption.event } } });
  fixture(root, [file, caption]).show();
  expect(screen.getByText('The notes')).toBeTruthy();
  expect(screen.queryByText('notes.txt')).toBeNull();
  expect(screen.getByText('1 reply')).toBeTruthy();

  void act(() => {
    caption.makeReplaced(
      new MatrixEvent({
        ...caption.event,
        event_id: '$caption-edit',
        origin_server_ts: 30,
        content: {
          'm.relates_to': { rel_type: 'm.replace', event_id: caption.getId() },
          'm.new_content': { msgtype: 'm.text', body: 'The revised notes' },
        },
      })
    );
  });
  expect(screen.getByText('The revised notes')).toBeTruthy();
  expect(screen.getByText('1 reply')).toBeTruthy();
});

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

it.each(['timeline', 'summary'])(
  'does not revive a bundled secret prompt after the %s copy folds',
  (source) => {
    const root = message(ROOT, ME, 1, 'Plan');
    const earlier = message('$reply', AGENT, 10, 'Deploying the release');
    const request = message('$request', AGENT, 20, 'A credential is needed');
    Object.assign(request.getOriginalContent(), {
      msgtype: 'm.notice',
      [MINDROOM_SECRET_REQUEST_KEY]: secretRequestPayload(),
    });
    const bundled = { ...request.event, content: { ...request.getOriginalContent() } };
    root.setUnsigned({
      'm.relations': {
        'm.thread': { count: 2, latest_event: bundled, 'io.mindroom.latest_reply': bundled },
      },
    });
    const f =
      source === 'timeline'
        ? fixture(root, [earlier, request], new MatrixEvent(bundled))
        : fixture(root, [earlier], request);
    if (source === 'timeline') {
      vi.spyOn(f.thread, 'findEventById').mockImplementation((id) =>
        f.thread.events.find((event) => event.getId() === id)
      );
    }
    const stop = registerTrustClient(f.mx);
    try {
      f.show();
      expect(screen.getByText('A credential is needed')).toBeTruthy();

      void act(() => {
        request.makeReplaced(
          new MatrixEvent({
            ...request.event,
            event_id: '$request-saved',
            origin_server_ts: 30,
            content: secretRequestEditContent(request.getId()!),
          })
        );
        f.thread.emit(ThreadEvent.Update, f.thread);
      });

      expect(screen.getByText('Deploying the release')).toBeTruthy();
      expect(screen.queryByText('A credential is needed')).toBeNull();
    } finally {
      void act(stop);
    }
  }
);

it('omits quiet draft text from a peek and shows its public replacement', () => {
  const root = message(ROOT, ME, 1, 'Plan');
  const older = message('$older', ME, 5, 'Earlier result');
  const quiet = message('$quiet', AGENT, 10, 'Private checkpoint');
  Object.assign(quiet.getOriginalContent(), {
    msgtype: 'm.notice',
    'io.mindroom.quiet_progress': true,
    'io.mindroom.suppress_push': true,
    'io.mindroom.stream_status': 'streaming',
  });
  const { mx, show, thread } = fixture(root, [older, quiet], quiet);
  const stop = registerTrustClient(mx);
  try {
    show();
    expect(screen.getByText('Earlier result')).toBeTruthy();
    expect(screen.queryByText('Private checkpoint')).toBeNull();
    act(() => {
      quiet.makeReplaced(
        new MatrixEvent({
          ...quiet.event,
          event_id: '$finish',
          origin_server_ts: 20,
          content: {
            'm.relates_to': { rel_type: 'm.replace', event_id: '$quiet' },
            'm.new_content': {
              msgtype: 'm.text',
              body: 'Public result',
              'io.mindroom.stream_status': 'completed',
            },
          },
        })
      );
      thread.emit(ThreadEvent.Update, thread);
    });
    expect(screen.getByText('Public result')).toBeTruthy();
  } finally {
    stop();
  }
});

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

const toolBody = (body: string) => ({
  body,
  format: 'org.matrix.custom.html',
  formatted_body: `<p>${body}</p><p>🔧 <code>shell</code> [1]</p>`,
});
const toolTrace = {
  'io.mindroom.tool_trace': {
    version: 2,
    events: [{ type: 'tool_call_completed', tool_name: 'shell', tool_call_id: 'call_1' }],
  },
};

const approval = (reply: MatrixEvent, threadId: string, overrides: Record<string, unknown> = {}) =>
  new MatrixEvent({
    ...reply.event,
    event_id: `$approval-${threadId}`,
    type: MINDROOM_TOOL_APPROVAL_EVENT,
    origin_server_ts: 20,
    content: {
      approval_id: 'approval-1',
      tool_name: 'shell',
      tool_call_id: 'call_1',
      agent_name: 'scout',
      arguments: {},
      status: 'denied',
      requested_at: '2026-12-13T00:00:00Z',
      expires_at: '2999-01-01T00:00:00Z',
      thread_id: threadId,
      response_event_id: reply.getId(),
      ...overrides,
      'm.relates_to': { rel_type: 'm.thread', event_id: threadId },
    },
  });

it.each(['timeline', 'summary', 'bundle'])('shows only the target %s approval', (source) => {
  showToolCalls();
  const root = message(ROOT, ME, 1, 'Plan');
  const reply = message('$tools', AGENT, 10, 'Agent reply');
  Object.assign(reply.getOriginalContent(), toolBody('Agent reply'), toolTrace);
  const events = [approval(reply, '$other-root')];
  const f = fixture(root, events, reply);
  const stop = registerTrustClient(f.mx);
  onTestFinished(keepUnopenedThreadEditsShown(f.mx));
  try {
    f.show();
    expect(screen.getByText('Ran 1 tool call')).toBeTruthy();
    void act(() => {
      const denied = approval(reply, ROOT);
      if (source === 'timeline') events.push(denied);
      if (source === 'summary') f.summaryReply.mockReturnValue(denied);
      if (source === 'bundle') {
        root.setUnsigned({
          'm.relations': { 'm.thread': { 'io.mindroom.latest_reply': denied.event } },
        });
      }
      f.thread.emit(ThreadEvent.Update, f.thread);
    });
    expect(screen.getByText('Denied 1 tool call')).toBeTruthy();
  } finally {
    void act(stop);
  }
});

it('expires a waiting approval in the peek without another event', () => {
  vi.useFakeTimers();
  showToolCalls();
  const root = message(ROOT, ME, 1, 'Plan');
  const reply = message('$tools', AGENT, 10, 'Agent reply');
  Object.assign(reply.getOriginalContent(), toolBody('Agent reply'), toolTrace);
  const pending = approval(reply, ROOT, {
    status: 'pending',
    expires_at: new Date(Date.now() + 1_000).toISOString(),
  });
  const f = fixture(root, [pending], reply);
  const stop = registerTrustClient(f.mx);
  try {
    f.show();
    expect(screen.getByText('1 tool call waiting for approval')).toBeTruthy();
    void act(() => vi.advanceTimersByTime(1_000));
    expect(screen.getByText('1 tool call expired')).toBeTruthy();
    expect(screen.queryByText('1 tool call waiting for approval')).toBeNull();
  } finally {
    void act(stop);
    vi.useRealTimers();
  }
});

it('uses a warm sidecar in the peek without requesting hydration, even on a cold miss', async () => {
  showToolCalls();
  const root = message(ROOT, ME, 1, 'Plan');
  const reply = message('$long', AGENT, 10, 'Short preview');
  Object.assign(
    reply.getOriginalContent(),
    withLongTextSidecarMetadata(
      { ...toolBody('Short preview'), msgtype: 'm.file', url: 'mxc://example.org/long' },
      42_000
    )
  );
  const f = fixture(root, [reply], reply);
  const stop = registerTrustClient(f.mx);
  const hydrate = vi.spyOn(attachmentRepository, 'hydrateCachedLongText');
  try {
    f.show();
    expect(screen.getByText('Short preview')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Used 1 tool/ }));
    expect(screen.getByText('Tool details unavailable.')).toBeTruthy();
    expect(screen.queryByText('Still loading…')).toBeNull();
    await hydrateLongTextSource(
      getLongTextSource(reply.getContent())!,
      async () => JSON.stringify({ ...toolBody('Full reply'), ...toolTrace, msgtype: 'm.text' }),
      f.mx
    );
    void act(() => {
      f.thread.emit(ThreadEvent.Update, f.thread);
    });
    expect(screen.getByText('Full reply')).toBeTruthy();
    expect(screen.getByText('Ran 1 tool call')).toBeTruthy();
    expect(hydrate).not.toHaveBeenCalled();
  } finally {
    hydrate.mockRestore();
    void act(stop);
  }
});
