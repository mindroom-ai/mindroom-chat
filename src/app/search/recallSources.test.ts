import { MatrixEvent, Room, createClient } from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import {
  buildCanvasResponseContent,
  buildCanvasResponsePreview,
} from '../messages/canvas/canvasMessages';
import { withLongTextSidecarMetadata } from '../matrix/protocol/longText';
import type { ThreadSummaryInfo } from '../matrix/protocol/threadSummary';
import { projectRecallMessage, projectRecallTitle, splitRecallText } from './recallSources';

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
  const root = event('$root', 'Release checklist');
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
  const source = projectRecallMessage(room, reply, [forged, current], root, new Set());
  expect(source).toMatchObject({
    eventId: '$reply',
    threadRootId: '$root',
    text: 'Visible answer',
    sourceIds: ['$reply', '$root', '$edit'],
  });
  const afterRemoval = projectRecallMessage(room, reply, [forged], root, new Set());
  expect(afterRemoval?.text).toBe('Before');
  expect(projectRecallMessage(room, reply, [], root, new Set([sender]))).toBeUndefined();
  expect(projectRecallMessage(room, reply, [], undefined, new Set())).toBeUndefined();
});

it('skips controls and does not index markup or hidden payloads', () => {
  const control = event('$control', 'Private text', { 'io.mindroom.secret_request': {} });
  const notice = event('$title', 'A title', {
    msgtype: 'm.notice',
    'io.mindroom.thread_summary': true,
  });
  const formatted = event('$formatted', 'Fallback should not win', {
    format: 'org.matrix.custom.html',
    formatted_body: '<mx-reply>Quote</mx-reply><b>Visible</b><script>Not a message</script>',
  });
  expect(projectRecallMessage(room, control, [], undefined, new Set())).toBeUndefined();
  expect(projectRecallMessage(room, notice, [], undefined, new Set())).toBeUndefined();
  expect(projectRecallMessage(room, formatted, [], undefined, new Set())?.text).toBe('Visible');
});

it('bounds even unbroken passages and preserves the original range', () => {
  const text = 'a'.repeat(1600);
  expect(splitRecallText(text)).toEqual([
    { start: 0, end: 800 },
    { start: 700, end: 1500 },
    { start: 1400, end: 1600 },
  ]);
});

it('admits a late root and recomputes its title after edits and redaction', async () => {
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
  const removed = new Set<string>();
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
        removed,
        new Set(),
        client,
        async (needed) => read(needed)
      )
    ).candidates;
  [reply, notice].forEach((item) => durable.set(item.getId()!, item));
  await expect(apply('$reply', '$title')).resolves.toEqual([]);
  durable.set('$root', root);
  const admitted = await apply('$root');
  expect(admitted).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: 'message', eventId: '$reply', text: 'Find this reply' }),
      expect.objectContaining({ kind: 'title', eventId: '$root', text: 'First title' }),
    ])
  );
  durable.set('$edit', ownEdit);
  durable.set('$forged', forged);
  expect((await apply('$edit', '$forged')).find((item) => item.kind === 'title')).toMatchObject({
    text: 'Current title',
    sourceIds: ['$root', '$title', '$edit'],
  });
  durable.delete('$edit');
  removed.add('$edit');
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
});

it('indexes visible submission captions and validated long-text previews, not file names', () => {
  const caption = event('$caption', 'Caption prose', { 'io.mindroom.submission': {} });
  const file = { msgtype: 'm.file', url: 'mxc://example.test/blob' };
  const preview = event('$long', 'Opening lines', {
    ...file,
    'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
  });
  const text = (item: MatrixEvent) =>
    projectRecallMessage(room, item, [], undefined, new Set())?.text;
  expect(text(caption)).toBe('Caption prose');
  expect(text(preview)).toBe('Opening lines');
  expect(text(event('$ordinary', 'filename.txt', file))).toBeUndefined();
});

it('omits canvas fallback text and rendered tool references', () => {
  const control = event('$canvas', 'Private fallback', { 'io.mindroom.ui_action': {} });
  expect(projectRecallMessage(room, control, [], undefined, new Set())).toBeUndefined();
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
  expect(projectRecallMessage(room, agentEvent, [], undefined, new Set(), trust)?.text).toBe(
    'Useful answer.'
  );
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
    undefined,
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
  expect(projectRecallMessage(room, plain, [], undefined, new Set())?.text).toBe('Ordinary prose');
  expect(projectRecallMessage(room, inline, [], undefined, new Set())).toBeUndefined();
  expect(projectRecallMessage(room, plain, [asEdit(answer)], undefined, new Set())).toBeUndefined();
  expect(
    projectRecallMessage(room, inline, [asEdit(plain.getContent())], undefined, new Set())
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
    projectRecallMessage(room, item, [], undefined, new Set(), client, read);
  expect(await project(file(preview))).toBeUndefined();
  expect(read).not.toHaveBeenCalled();
  expect(await project(file({ body: 'Unmarked preview' }))).toBeUndefined();
  expect(read).toHaveBeenCalledOnce();
});
