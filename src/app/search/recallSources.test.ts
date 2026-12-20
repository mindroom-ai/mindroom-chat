import { MatrixEvent, Room, createClient } from 'matrix-js-sdk';
import { expect, it } from 'vitest';
import { projectRecallMessage, splitRecallText } from './recallSources';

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
        new Map(),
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
});
