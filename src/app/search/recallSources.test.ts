// @vitest-environment jsdom
import { MatrixEvent, Room, createClient } from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import {
  buildCanvasResponseContent,
  buildCanvasResponsePreview,
} from '../messages/canvas/canvasMessages';
import { CALL_NOTES_KEY, CALL_ROW_KEY } from '../matrix/protocol/callRow';
import { CALL_TRANSCRIPT_KEY } from '../matrix/protocol/callTranscript';
import {
  WORKFLOW_QUESTION_CONTENT_KEY,
  WORKFLOW_RUN_CONTENT_KEY,
} from '../matrix/protocol/workflowRunContent';
import { withLongTextSidecarMetadata } from '../matrix/protocol/longText';
import type { ThreadSummaryInfo } from '../matrix/protocol/threadSummary';
import { parseRecallQuery, RecallIndex } from './recallIndex';
import { getSearchResultBodySnippet } from './searchResultPreview';
import {
  projectRecallMessage,
  projectRecallTitle,
  splitRecallText,
  type RecallSidecarReader,
} from './recallSources';

const roomId = '!r:example.test';
const sender = '@writer:example.test';
const client = createClient({ baseUrl: 'https://example.test', userId: '@reader:example.test' });
const room = new Room(roomId, client, client.getSafeUserId());
const event = (id: string, body: string, content = {}, from = sender, ts = 1) =>
  new MatrixEvent({
    event_id: id,
    room_id: roomId,
    sender: from,
    origin_server_ts: ts,
    type: 'm.room.message',
    content: { msgtype: 'm.text', body, ...content },
  });
const edit = (id: string, body: string, from: string, ts: number) =>
  event(
    id,
    `* ${body}`,
    {
      'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
      'm.new_content': { msgtype: 'm.text', body },
    },
    from,
    ts
  );

it('projects a visible reply for a nonparticipant and uses the original target after edits', () => {
  const reply = event('$reply', 'Before', {
    'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
  });
  const current = edit(
    '$edit',
    '> <@other:example.test> quoted words\n\n**Visible** answer',
    sender,
    2
  );
  const forged = edit('$forged', 'Not the real reply', '@other:example.test', 3);
  const source = projectRecallMessage(room, reply, [forged, current], new Set());
  expect(source).toMatchObject({
    eventId: '$reply',
    threadRootId: '$root',
    text: 'Visible answer',
    sourceIds: ['$reply', '$edit'],
  });
  const afterRemoval = projectRecallMessage(room, reply, [forged], new Set());
  expect(afterRemoval?.text).toBe('Before');
  expect(projectRecallMessage(room, reply, [], new Set([sender]))).toBeUndefined();
});

it('skips controls and does not index markup or hidden payloads', () => {
  const control = event('$control', 'Private text', { 'io.mindroom.secret_request': {} });
  const notice = event('$title', 'A title', {
    msgtype: 'm.notice',
    'io.mindroom.thread_summary': true,
  });
  const formatted = event('$formatted', 'Fallback should not win', {
    format: 'org.matrix.custom.html',
    formatted_body:
      '<mx-reply>Quote</mx-reply><b>Visible</b><script>Not a message</script><textarea>hidden marker</textarea><option>hidden marker</option>',
  });
  expect(projectRecallMessage(room, control, [], new Set())).toBeUndefined();
  expect(projectRecallMessage(room, notice, [], new Set())).toBeUndefined();
  expect(projectRecallMessage(room, formatted, [], new Set())?.text).toBe('Visible');
});

it('still indexes the prose of a scheduled wake', () => {
  const wake = event(
    '$wake',
    'Check the local weather',
    {
      'com.mindroom.source_kind': 'scheduled',
      'io.mindroom.scheduled_task_id': 'task-weather',
      'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
    },
    '@mindroom_helper:example.test'
  );
  expect(projectRecallMessage(room, wake, [], new Set(), client)?.text).toBe(
    'Check the local weather'
  );
});

it('bounds even unbroken passages and preserves the original range', () => {
  const text = 'a'.repeat(1600);
  expect(splitRecallText(text)).toEqual([
    { start: 0, end: 800 },
    { start: 700, end: 1500 },
    { start: 1400, end: 1600 },
  ]);
});

it('finishes a sliced projection when MessagePort wakeups are lost', async () => {
  const { createRecallProjection, projectRecallBatch } = await import('./recallProjection');
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  vi.stubGlobal('scheduler', undefined);
  vi.stubGlobal(
    'MessageChannel',
    class {
      port1 = { onmessage: null };
      port2 = { postMessage: () => undefined };
    }
  );
  let now = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => (now += 20));
  try {
    const steps: string[] = [];
    const events = new Map([
      ['$first', event('$first', 'First message')],
      ['$second', event('$second', 'Second message')],
    ]);
    window.setTimeout(() => steps.push('Foreground'), 0);
    void projectRecallBatch(
      createRecallProjection(),
      room,
      [...events.keys()],
      events,
      new Map(),
      new Set(),
      client,
      async () => new Map(),
      () => true
    ).then(({ candidates }) => steps.push(...(candidates ?? []).map(({ text }) => text)));
    await vi.advanceTimersByTimeAsync(0);
    expect(steps).toEqual(['Foreground', 'First message', 'Second message']);
  } finally {
    clock.mockRestore();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it('finds an independent reply before the root arrives and only titles readable roots', async () => {
  const { createRecallProjection, projectRecallBatch } = await import('./recallProjection');
  const relation = { 'm.relates_to': { rel_type: 'm.thread', event_id: '$root' } };
  const root = event('$root', 'Unrelated root');
  const reply = event('$reply', 'Find this reply', relation);
  const content = (body: string) => ({
    msgtype: 'm.notice',
    body,
    'io.mindroom.thread_summary': { version: 1, summary: body },
  });
  const notice = event('$title', 'First title', { ...content('First title'), ...relation });
  const retitle = (id: string, body: string, from: string, ts: number) =>
    event(
      id,
      `* ${body}`,
      {
        'm.relates_to': { rel_type: 'm.replace', event_id: '$title' },
        'm.new_content': content(body),
      },
      from,
      ts
    );
  const ownEdit = retitle('$edit', 'Current title', sender, 2);
  const forged = retitle('$forged', 'Wrong title', '@other:example.test', 3);
  const projection = createRecallProjection();
  const durable = new Map<string, MatrixEvent>();
  const winners = new Map<string, ThreadSummaryInfo>();
  const read = (ids: string[]) =>
    new Map(
      ids.flatMap((id) => {
        const item = durable.get(id);
        return item ? [[id, item] as const] : [];
      })
    );
  const apply = async (...ids: string[]) =>
    (
      await projectRecallBatch(
        projection,
        room,
        ids,
        read(ids),
        winners,
        new Set(),
        client,
        async (needed) => read(needed),
        () => true
      )
    ).candidates!;
  [reply, notice].forEach((item) => durable.set(item.getId()!, item));
  const beforeRoot = await apply('$reply', '$title');
  expect(beforeRoot).toEqual([
    expect.objectContaining({
      kind: 'message',
      eventId: '$reply',
      threadRootId: '$root',
      sourceIds: ['$reply'],
      text: 'Find this reply',
    }),
  ]);
  durable.set('$root', root);
  expect((await apply('$root')).find((item) => item.kind === 'title')).toMatchObject({
    eventId: '$root',
    text: 'First title',
    sourceIds: ['$root', '$title'],
  });
  durable.set('$edit', ownEdit);
  durable.set('$forged', forged);
  expect((await apply('$edit', '$forged')).find((item) => item.kind === 'title')).toMatchObject({
    text: 'Current title',
    sourceIds: ['$root', '$title', '$edit'],
  });
  durable.delete('$edit');
  expect((await apply('$edit')).find((item) => item.kind === 'title')).toMatchObject({
    text: 'First title',
  });
  winners.set('$root', { eventId: '$missing-notice', eventTs: 99, summaryText: 'Renamed' });
  expect((await apply('$root')).find((item) => item.kind === 'title')).toBeUndefined();
  winners.set('$root', {
    eventId: '$title',
    replacingEventId: '$missing-edit',
    eventTs: 99,
    summaryText: 'Edited',
  });
  expect((await apply('$root')).find((item) => item.kind === 'title')).toBeUndefined();
  winners.clear();
  durable.delete('$root');
  expect(await apply('$reply', '$title', '$root')).toEqual(beforeRoot);
});

it('indexes visible captions and ordinary prose, not unhydrated previews or file names', () => {
  const caption = event('$caption', 'Caption prose', { 'io.mindroom.submission': {} });
  const file = { msgtype: 'm.file', url: 'mxc://example.test/blob' };
  const preview = event('$long', 'Opening lines', {
    ...file,
    'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
  });
  const text = (item: MatrixEvent) => projectRecallMessage(room, item, [], new Set())?.text;
  expect(text(caption)).toBe('Caption prose');
  expect(text(preview)).toBeUndefined();
  expect(text(event('$prose', 'Opening lines'))).toBe('Opening lines');
  expect(text(event('$ordinary', 'filename.txt', file))).toBeUndefined();
  expect(text(event('$file-caption', 'Caption prose', { ...file, filename: 'notes.txt' }))).toBe(
    'Caption prose'
  );
});

it('omits canvas fallback text and rendered tool references', () => {
  const control = event('$canvas', 'Private fallback', { 'io.mindroom.ui_action': {} });
  expect(projectRecallMessage(room, control, [], new Set())).toBeUndefined();
  const agent = '@mindroom_helper:example.test';
  const trust = createClient({ baseUrl: 'https://example.test', userId: '@reader:example.test' });
  const agentEvent = event(
    '$tools',
    '🔧 `read_file` [1]\n\nUseful answer.',
    {
      format: 'org.matrix.custom.html',
      formatted_body: '<p>🔧 <code>read_file</code> [1]<br>Useful answer.</p>',
    },
    agent
  );
  expect(projectRecallMessage(room, agentEvent, [], new Set(), trust)?.text).toBe('Useful answer.');
});

it('uses the full text of a locally available sidecar instead of duplicating its preview', async () => {
  const preview = event('$long', 'Preview', {
    msgtype: 'm.file',
    url: 'mxc://example.test/blob',
    'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
  });
  const result = await projectRecallMessage(
    room,
    preview,
    [],
    new Set(),
    client,
    async ({ owner }) => {
      expect(owner).toMatchObject({ roomId, eventId: '$long', revisionTs: 1 });
      return { msgtype: 'm.text', body: 'Full downloaded prose' };
    }
  );
  expect(result).toMatchObject({ text: 'Full downloaded prose', revision: '$long' });
});

const canvasAnswer = buildCanvasResponseContent(
  {
    eventId: '$canvas',
    revisionEventId: '$canvas',
    agentUserId: '@agent:example.test',
    agentName: 'Agent',
  },
  { data: { choice: 'Private form data' }, label: 'Form answer' }
);

it('does not project inline canvas answers or edits that replace or conceal an answer', () => {
  const { 'm.relates_to': _reply, ...answer } = canvasAnswer;
  const inline = event('$reply', answer.body, answer);
  const plain = event('$reply', 'Ordinary prose');
  const asEdit = (replacement: object) =>
    event(
      '$edit',
      '* Edit',
      {
        'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
        'm.new_content': replacement,
      },
      sender,
      2
    );
  expect(projectRecallMessage(room, plain, [], new Set())?.text).toBe('Ordinary prose');
  expect(projectRecallMessage(room, inline, [], new Set())).toBeUndefined();
  expect(projectRecallMessage(room, plain, [asEdit(answer)], new Set())).toBeUndefined();
  expect(
    projectRecallMessage(room, inline, [asEdit(plain.getContent())], new Set())
  ).toBeUndefined();
  const summary = event('$title', 'Form answer', {
    msgtype: 'm.notice',
    'io.mindroom.thread_summary': { version: 1, summary: 'Form answer' },
  });
  expect(projectRecallTitle(room, inline, summary, [], new Set())).toBeUndefined();
});

it('excludes a marked canvas sidecar before reading it and also excludes a hydrated marker', async () => {
  const { 'm.relates_to': _reply, ...preview } = buildCanvasResponsePreview(canvasAnswer);
  const file = (fields: Record<string, unknown> & { body: string }) =>
    event('$file', fields.body, {
      ...withLongTextSidecarMetadata(fields, 50_000),
      msgtype: 'm.file',
      url: 'mxc://example.test/blob',
    });
  const read = vi.fn(async () => canvasAnswer);
  const project = (item: MatrixEvent) =>
    projectRecallMessage(room, item, [], new Set(), client, read);
  expect(await project(file(preview))).toBeUndefined();
  expect(read).not.toHaveBeenCalled();
  expect(await project(file({ body: 'Unmarked preview' }))).toBeUndefined();
  expect(read).toHaveBeenCalledOnce();
});

const turn = 'quartz handoff number';
const heading = '📞 Voice call · 2 min';
const transcript = {
  duration_seconds: 120,
  turns: [{ sender, text: turn, offset_seconds: 12 }],
};
const format = 'org.matrix.custom.html';
const voice = {
  msgtype: 'm.text',
  body: `${heading}\n\nTranscript\n\n[0:12] Speaker: ${turn}`,
  format,
  formatted_body: `<p>${heading}</p><details><summary>Transcript</summary><p>[0:12] <strong>Speaker</strong>: ${turn}</p></details>`,
  [CALL_TRANSCRIPT_KEY]: transcript,
};
const externalNotes = {
  msgtype: 'm.notice',
  body: `Release notes\n\nTranscript (Others are unidentified, not the recorder):\n\nOthers: ${turn}`,
  format,
  formatted_body:
    '<textarea>quartz</textarea><option>quartz</option><noscript>quartz</noscript><iframe>quartz</iframe><p>Release notes</p><span hidden>quartz</span>',
  [CALL_NOTES_KEY]: { call_id: 'call-1' },
  [CALL_TRANSCRIPT_KEY]: {
    ...transcript,
    source: 'external',
    turns: [{ ...transcript.turns[0], speaker: 'others' }],
  },
};
const nativeNotes = {
  ...externalNotes,
  body: 'Native meeting notes',
  formatted_body: '<p>Native meeting notes</p>',
  [CALL_TRANSCRIPT_KEY]: transcript,
};
const project = (content: Record<string, unknown> & { body: string }, edits: MatrixEvent[] = []) =>
  projectRecallMessage(room, event('$reply', content.body, content), edits, new Set());

it('separates adjacent header and data cells in searchable prose', () => {
  const document = project({
    body: 'Zelvok',
    format,
    formatted_body:
      '<table><tr><th>Velnor</th><th>Trivak</th><td>Fenzil</td><td>Zorven</td></tr></table>',
  });
  expect(document?.text).toBe('Velnor Trivak Fenzil Zorven');
});

it('omits voice writebacks and uses only formatted call notes in keyword hits and snippets', () => {
  const index = new RecallIndex();
  const docs = [voice, externalNotes].flatMap((content) => project(content) ?? []);
  index.update(docs.map(({ text }, i) => ({ key: String(i), text, starts: [0], ts: 0 })));
  expect(docs).toHaveLength(1);
  expect(index.search(parseRecallQuery('quartz'))).toEqual([]);
  const hit = index.search(parseRecallQuery('release'))[0]!;
  expect(getSearchResultBodySnippet(docs[Number(hit.key)]!.text, ['release'])).toBe(
    'Release notes'
  );
});

it('indexes a native notes reply under its call row, not the card or its hidden turns', () => {
  const root = event('$call', 'Call ended', {
    msgtype: 'm.notice',
    [CALL_ROW_KEY]: { call_id: 'call-1' },
  });
  const reply = event('$notes', nativeNotes.body, {
    ...nativeNotes,
    'm.relates_to': {
      rel_type: 'm.thread',
      event_id: '$call',
      is_falling_back: true,
      'm.in_reply_to': { event_id: '$call' },
    },
  });
  expect(projectRecallMessage(room, root, [], new Set())).toBeUndefined();
  const document = projectRecallMessage(room, reply, [], new Set());
  expect(document).toMatchObject({
    eventId: '$notes',
    threadRootId: '$call',
    sourceIds: ['$notes'],
  });
  const index = new RecallIndex();
  index.update([{ key: '$notes', text: document!.text, starts: [0], ts: 0 }]);
  expect(index.search(parseRecallQuery('native'))).toMatchObject([{ key: '$notes' }]);
  expect(index.search(parseRecallQuery('quartz'))).toEqual([]);
});

it('only reads the first direct summary of a closed disclosure and preserves open surrounding prose', () => {
  const content = {
    body: 'Plain fallback',
    format,
    formatted_body:
      '<p>Before</p><details><p><summary>Nested</summary></p><summary>Label <span data-mx-spoiler>Secret</span></summary><summary>Duplicate</summary><p>Closed</p></details><details open><summary>Open</summary><p>Visible</p></details><p>After</p>',
  };
  expect(project(content)?.text).toBe('Before Label Open Visible After');
  expect(
    project({ ...content, formatted_body: '<details><p>Only hidden prose</p></details>' })
  ).toBeUndefined();
  expect(
    project({
      ...content,
      formatted_body: '<think>Plan</think><span data-mindroom-paste-marker>Payload</span>Prose',
    })?.text
  ).toBe('Prose');
});

it('fails closed for malformed structured content, no usable HTML, and edits that strip a marker', () => {
  const { [CALL_TRANSCRIPT_KEY]: _sidecarOnly, ...fallback } = voice;
  for (const content of [
    { ...fallback, formatted_body: undefined },
    { ...voice, formatted_body: undefined },
    { ...voice, formatted_body: '' },
    { ...voice, formatted_body: `<p>${voice.body}</p>` },
    { ...voice, [CALL_TRANSCRIPT_KEY]: {} },
    { ...externalNotes, formatted_body: undefined },
    { ...nativeNotes, formatted_body: undefined },
    { ...nativeNotes, body: 'Call · 2 min', formatted_body: '<p>Call · 2 min</p>' },
    {
      ...externalNotes,
      body: `External call · 2 min\n\nTranscript (Others are unidentified, not the recorder):\n\nOthers: ${turn}`,
      formatted_body: '<p>External call · 2 min</p>',
    },
    { ...externalNotes, formatted_body: `<p>${externalNotes.body}</p>` },
    { ...externalNotes, [CALL_NOTES_KEY]: false },
    { ...voice, [WORKFLOW_RUN_CONTENT_KEY]: {} },
    { ...voice, [WORKFLOW_QUESTION_CONTENT_KEY]: null },
  ])
    expect(project(content)).toBeUndefined();
  const asEdit = (content: object) =>
    event(
      '$edit',
      '* Edit',
      {
        'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
        'm.new_content': { msgtype: 'm.text', ...content },
      },
      sender,
      2
    );
  expect(
    project(voice, [asEdit({ body: voice.body, format, formatted_body: `<p>${voice.body}</p>` })])
  ).toBeUndefined();
  expect(project({ body: 'Before' }, [asEdit(externalNotes)])?.text).toBe('Release notes');
  expect(project(externalNotes, [asEdit({ body: externalNotes.body })])).toBeUndefined();
  expect(
    project({ body: 'Before' }, [asEdit({ body: turn, [WORKFLOW_QUESTION_CONTENT_KEY]: {} })])
  ).toBeUndefined();
});

it('does not index a regenerated long-text preview and applies the same policy after hydration', async () => {
  const preview = withLongTextSidecarMetadata(
    {
      body: externalNotes.body,
      format,
      formatted_body: `<p>${externalNotes.body}</p>`,
      [CALL_NOTES_KEY]: externalNotes[CALL_NOTES_KEY],
      msgtype: 'm.notice',
      url: 'mxc://example.test/blob',
      filename: 'message-content.json',
    },
    50_000
  );
  const read = vi
    .fn<() => Promise<Record<string, unknown> | undefined>>()
    .mockResolvedValue(undefined);
  const item = event('$long', externalNotes.body, preview);
  const resolve = () => projectRecallMessage(room, item, [], new Set(), client, read);
  expect(await resolve()).toBeUndefined();
  read.mockResolvedValue(externalNotes);
  expect((await resolve())?.text).toBe('Release notes');
  read.mockResolvedValue({ ...externalNotes, formatted_body: undefined });
  expect(await resolve()).toBeUndefined();
  read.mockResolvedValue({ msgtype: 'm.notice', body: externalNotes.body });
  expect(await resolve()).toBeUndefined();
});

it('keeps the fully downloaded current revision of an ordinary edited sidecar', async () => {
  const preview = (body: string, url: string) =>
    withLongTextSidecarMetadata(
      {
        body,
        msgtype: 'm.file',
        url,
        filename: 'message-content.json',
      },
      50_000
    );
  const original = event('$reply', 'Old preview', preview('Old preview', 'mxc://example.test/old'));
  const replacement = event(
    '$edit',
    '* Updated',
    {
      'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
      'm.new_content': preview('New preview', 'mxc://example.test/new'),
    },
    sender,
    2
  );
  const read = vi.fn(async (source: Parameters<RecallSidecarReader>[0]) => {
    expect(source).toMatchObject({
      mxcUri: 'mxc://example.test/new',
      owner: { eventId: '$reply', revisionTs: 2 },
    });
    return { msgtype: 'm.text', body: 'The fully downloaded edit' };
  });
  const result = await projectRecallMessage(room, original, [replacement], new Set(), client, read);
  expect(result).toMatchObject({ text: 'The fully downloaded edit', revision: '$edit' });
});
