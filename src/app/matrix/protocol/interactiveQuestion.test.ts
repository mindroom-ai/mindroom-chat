import { createClient, MatrixEvent, RelationType, Room } from 'matrix-js-sdk';
import { describe, expect, it } from 'vitest';
import {
  questionOptionReactionKeys,
  readRoomQuestionAnswer,
  readLiveQuestion,
  readInteractiveQuestion,
  readInteractiveSourceEventId,
  readQuestionAnswer,
} from './interactiveQuestion';
import { getEditedEvent } from '../room';

const AGENT = '@mindroom_code:x';
const ME = '@alice:x';

// As MindRoom writes it, with the emoji keys in an order other than the options'.
const payload = {
  question_text: 'Which color?',
  options: { '🟢': 'green', '2': 'green', '🔴': 'red', '1': 'red' },
  option_labels: { '🟢': 'Green', '2': 'Green', '🔴': 'Red', '1': 'Red' },
  source_event_id: '$ask',
};
const content = { body: 'Which color?', 'io.mindroom.interactive': payload };

const reaction = (sender: string, key: string, ts: number, redacted = false) => {
  const event = new MatrixEvent({
    event_id: `$${sender}${key}`,
    sender,
    type: 'm.reaction',
    origin_server_ts: ts,
    content: { 'm.relates_to': { rel_type: RelationType.Annotation, event_id: '$q', key } },
  });
  if (redacted) Object.assign(event, { isRedacted: () => true });
  return event;
};

describe('readInteractiveQuestion', () => {
  it('lists the options in their numbers order, keyed by emoji', () => {
    expect(readInteractiveQuestion(content)).toEqual({
      text: 'Which color?',
      options: [
        { key: '🔴', label: 'Red', value: 'red', selectionKey: '1' },
        { key: '🟢', label: 'Green', value: 'green', selectionKey: '2' },
      ],
    });
  });

  it('uses the explicit numeric pairing when legacy choices are indistinguishable', () => {
    const duplicate = (option_order: unknown, overrides = {}) =>
      readInteractiveQuestion({
        'io.mindroom.interactive': {
          ...payload,
          options: { '🟢': 'same', '🔴': 'same', '1': 'same', '2': 'same' },
          option_labels: { '🟢': 'Same', '🔴': 'Same', '1': 'Same', '2': 'Same' },
          recommended_key: '🟢',
          ...overrides,
          option_order,
        },
      });
    const order = ['🔴', '🟢'];
    expect(duplicate(order)).toEqual({
      text: 'Which color?',
      options: [
        { key: '🔴', label: 'Same', value: 'same', selectionKey: '1' },
        { key: '🟢', label: 'Same', value: 'same', selectionKey: '2' },
      ],
      recommendedKey: '🟢',
    });
    for (const invalid of [null, '🔴', ['🔴'], ['🔴', '🔴'], ['1', '🟢'], ['🔴 ', '🟢'], [1, '🟢']]) {
      expect(duplicate(invalid)).toEqual(duplicate(undefined));
    }
    for (const overrides of [
      { options: { '🟢': 'same', '🔴': 'same', '1': 'same', '2': 'same', '0': false } },
      { options: { '🟢': 'same', '🔴': 'same', '1': 'different', '2': 'same' } },
      { option_labels: { '🟢': 'Same', '🔴': 'Same', '1': 'Different', '2': 'Same' } },
      { option_labels: { '🟢': 'Same', '🔴': 'Same', '1': 'Same', '2': 'Same', '3': 'Same' } },
    ]) {
      expect(duplicate(order, overrides)).toEqual(duplicate(undefined, overrides));
    }
  });

  it.each([null, true, ['🟢'], '  🟢', '🟢\ufe0f', '2', 'green', 'Green', 'toString'])(
    'ignores a recommendation that is not an exact displayed key: %j',
    (recommended_key) => {
      expect(
        readInteractiveQuestion({ 'io.mindroom.interactive': { ...payload, recommended_key } })
      ).toEqual(readInteractiveQuestion(content));
    }
  );

  it('never borrows a recommendation from a different payload on edit', () => {
    const asks = (hint: unknown, options: Record<string, unknown> = payload.options) => ({
      'io.mindroom.interactive': { ...payload, options, recommended_key: hint },
    });
    const original = asks('🟢');
    expect(readInteractiveQuestion(original)?.recommendedKey).toBe('🟢');
    expect(readInteractiveQuestion({}, original)).toEqual(readInteractiveQuestion(content));
    expect(readInteractiveQuestion(content, original)?.recommendedKey).toBeUndefined();
    expect(
      readInteractiveQuestion(asks('🟢', { ...payload.options, '🟢': 3 }), original)?.recommendedKey
    ).toBeUndefined();
    expect(readInteractiveQuestion(asks('🔴'), original)?.recommendedKey).toBe('🔴');
  });

  it('reads the original content when the shown one has none, and nothing without a question', () => {
    expect(readInteractiveQuestion({ body: 'x' }, content)?.options).toHaveLength(2);
    expect(readInteractiveQuestion({ body: 'x' })).toBeUndefined();
    expect(
      readInteractiveQuestion({ 'io.mindroom.interactive': { ...payload, question_text: '' } })
    ).toBeUndefined();
    expect(readInteractiveSourceEventId(content)).toBe('$ask');
  });
});

describe('readQuestionAnswer', () => {
  const question = readInteractiveQuestion(content)!;

  it("takes the first person's option reaction, not the agent's own or a taken back one", () => {
    const reactions = [
      reaction(AGENT, '🔴', 1),
      reaction(ME, '🔴', 2, true),
      reaction('@bob:x', '👍', 3),
      reaction('@bob:x', '🟢', 5),
      reaction(ME, '🔴', 6),
    ];
    expect(readQuestionAnswer(reactions, question, ME)).toEqual({ key: '🟢', senderId: '@bob:x' });
    expect(readQuestionAnswer(reactions.slice(0, 3), question, ME)).toBeUndefined();
  });
});

describe('questionOptionReactionKeys', () => {
  const message = (sender: string) =>
    new MatrixEvent({ event_id: '$q', sender, type: 'm.room.message', content });

  it("hides the options' chips of a MindRoom agent's question only", () => {
    expect([...questionOptionReactionKeys(message(AGENT), ME)]).toEqual(['🔴', '🟢']);
    expect(questionOptionReactionKeys(message('@bob:x'), ME).size).toBe(0);
    expect(questionOptionReactionKeys(undefined, ME).size).toBe(0);
  });
});

describe('committed question answers', () => {
  const ROOM_ID = '!q:x';
  const recorded = (id: string, revision: string, sender = AGENT, selection: unknown = '2') =>
    new MatrixEvent({
      event_id: id,
      room_id: ROOM_ID,
      sender,
      type: 'io.mindroom.interactive_answer',
      content: {
        version: 1,
        'm.relates_to': { rel_type: RelationType.Reference, event_id: '$q' },
        revision_event_id: revision,
        selection_key: selection,
        answerer_user_id: '@plugin-user:x',
        'io.mindroom.suppress_push': true,
      },
    });

  it('accepts only an exact revision and numbered key from the owning agent, and returns to a reaction if redacted', async () => {
    const mx = createClient({ baseUrl: 'https://example.org', userId: ME });
    const room = new Room(ROOM_ID, mx, ME);
    const timeline = room.getUnfilteredTimelineSet();
    const event = new MatrixEvent({
      event_id: '$q',
      room_id: ROOM_ID,
      sender: AGENT,
      type: 'm.room.message',
      content,
      unsigned: {
        'm.relations': {
          'm.replace': {
            event_id: '$edit',
            room_id: ROOM_ID,
            type: 'm.room.message',
            sender: AGENT,
            origin_server_ts: 2,
            content: {
              'm.new_content': content,
              'm.relates_to': { rel_type: RelationType.Replace, event_id: '$q' },
            },
          },
        },
      },
    });
    const edit = getEditedEvent('$q', event, timeline);
    expect(edit?.getId()).toBe('$edit');
    const read = () =>
      readRoomQuestionAnswer(room, readLiveQuestion({ event, edit, content })!, ME);
    const winner = recorded('$valid', '$edit');
    await room.addLiveEvents(
      [
        event,
        reaction(ME, '🔴', 3),
        recorded('$stale', '$q'),
        recorded('$other', '$edit', '@mindroom_other:x'),
        recorded('$not-a-string', '$edit', AGENT, 2),
      ],
      { addToState: false }
    );
    expect(read()).toEqual({ key: '🔴', senderId: ME });
    await room.addLiveEvents([winner], { addToState: false });
    expect(read()).toEqual({ key: '🟢', senderId: '@plugin-user:x' });
    winner.makeRedacted(new MatrixEvent({ type: 'm.room.redaction', redacts: '$valid' }), room);
    expect(read()).toEqual({ key: '🔴', senderId: ME });
    await room.addLiveEvents(
      [
        new MatrixEvent({
          event_id: '$remove-edit',
          room_id: ROOM_ID,
          sender: AGENT,
          type: 'm.room.redaction',
          redacts: '$edit',
          content: {},
        }),
      ],
      { addToState: false }
    );
    expect(room.redactedBundledEdits.has('$edit')).toBe(true);
    expect(read()).toBeUndefined();
  });
});
