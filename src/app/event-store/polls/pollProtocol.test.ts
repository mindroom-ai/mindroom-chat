import { M_POLL_START, M_POLL_RESPONSE, M_POLL_END, M_TEXT, RelationType } from 'matrix-js-sdk';
import { describe, expect, it, vi } from 'vitest';
import { contentBytes, MAX_EVENT_CONTENT_BYTES } from '../../matrix/protocol/longText';
import { buildRoomTimelineReplyDraft } from '../../timeline/roomTimelineReplyDraft';
import { event, pollId, setupPoll } from './__tests__/pollTestFixtures';
import {
  buildPollEditContent,
  buildPollEndContent,
  buildPollResponseContent,
  buildPollStartContent,
  newPollAnswerId,
  parsePollResponseContent,
  parsePollStartContent,
  readPollQuestionText,
  validatePollDraft,
} from './pollProtocol';
import type { PollDraft } from './pollTypes';

const draft: PollDraft = {
  question: '  Which trail?  ',
  kind: 'disclosed',
  maxSelections: 2,
  answers: [
    { id: 'north', text: ' North ' },
    { id: 'south', text: ' South' },
  ],
};

describe('poll wire format', () => {
  it.each([M_POLL_START.name, M_POLL_START.altName])(
    'round-trips %s with both text keys',
    (type) => {
      const content = buildPollStartContent(draft, type);
      expect(content.body).toBe('Which trail?\n1. North\n2. South');
      expect(content[M_TEXT.name]).toBe(content.body);
      expect(content[M_TEXT.altName]).toBe(content.body);
      expect(readPollQuestionText(content)).toBe('Which trail?');
      expect(parsePollStartContent(content)).toEqual({
        ...draft,
        question: 'Which trail?',
        answers: [
          { id: 'north', text: 'North' },
          { id: 'south', text: 'South' },
        ],
      });
    }
  );

  it('uses a stable replacement with its current answer IDs and user order', () => {
    const content = buildPollEditContent(M_POLL_START.altName, '$poll', {
      ...draft,
      answers: [...draft.answers].reverse(),
    });
    expect(content).toHaveProperty(['m.poll.start']);
    expect(content).not.toHaveProperty([M_POLL_START.name]);
    expect(content['m.relates_to']).toEqual({ rel_type: RelationType.Replace, event_id: '$poll' });
    expect(content.body).toBe('* Which trail?\n1. South\n2. North');
    expect(parsePollStartContent(content['m.new_content'])?.answers.map(({ id }) => id)).toEqual([
      'south',
      'north',
    ]);
  });

  it('read-only interoperates with extensible renderings, unknown kinds and invalid selection limits', () => {
    const content = {
      'm.poll.start': {
        question: {
          'm.message': [{ body: '<b>HTML</b>', mimetype: 'text/html' }, { body: 'Plain text' }],
        },
        kind: 'm.poll.other',
        max_selections: -5,
        answers: [
          { id: 'x', 'm.text': 'One' },
          { id: 'y', [M_TEXT.name]: 'Two' },
        ],
      },
    };
    expect(parsePollStartContent(content)).toMatchObject({
      question: 'Plain text',
      kind: 'undisclosed',
      maxSelections: 1,
    });
    expect(
      parsePollStartContent({ 'm.poll.start': { ...content['m.poll.start'], answers: [null] } })
    ).toBeUndefined();
    expect(parsePollStartContent(null)).toBeUndefined();
  });

  it.each([false, true])('quotes the question from a poll with no body (thread: %s)', (thread) => {
    const { room } = setupPoll();
    const poll = event({
      event_id: pollId,
      sender: '@sender:example.org',
      type: 'm.poll.start',
      content: {
        'm.text': 'Which trail?\n1. North\n2. South',
        'm.poll.start': {
          question: { 'm.text': 'Which trail?' },
          answers: [
            { id: 'north', 'm.text': 'North' },
            { id: 'south', 'm.text': 'South' },
          ],
        },
      },
    });
    vi.spyOn(room, 'findEventById').mockReturnValue(poll);
    expect(buildRoomTimelineReplyDraft(room, pollId, thread)).toMatchObject({
      draft: {
        body: 'Which trail?',
        eventId: pollId,
        relation: thread ? { rel_type: RelationType.Thread, event_id: pollId } : undefined,
      },
      threadRootId: pollId,
    });
  });

  it('serializes an explicit retraction and distinguishes malformed responses', () => {
    const content = buildPollResponseContent('$poll', []);
    expect(JSON.stringify(content)).toContain('"answers":[]');
    expect(parsePollResponseContent(content)).toEqual([]);
    expect(parsePollResponseContent({ [M_POLL_RESPONSE.altName]: { answers: ['south'] } })).toEqual(
      ['south']
    );
    expect(
      parsePollResponseContent({ [M_POLL_RESPONSE.altName]: { answers: [2, 'south'] } })
    ).toBeUndefined();
    expect(parsePollResponseContent({ [M_POLL_RESPONSE.name]: {} })).toBeUndefined();
    expect(content).not.toHaveProperty('body');
  });

  it('describes the end without including any selections in fallback', () => {
    const end = buildPollEndContent('$poll');
    expect(end).toEqual({
      body: 'Poll closed.',
      'm.text': 'Poll closed.',
      [M_TEXT.name]: 'Poll closed.',
      [M_POLL_END.name]: {},
      'm.relates_to': { rel_type: 'm.reference', event_id: '$poll' },
    });
  });
});

describe('poll draft validation', () => {
  it('generates a 16-character ID', () => {
    expect(newPollAnswerId()).toMatch(/^[a-f0-9]{16}$/);
  });

  it('rejects a draft that only fits without the replacement envelope', () => {
    const largeDraft = { ...draft, question: 'x'.repeat(5000) };
    expect(contentBytes(buildPollStartContent(largeDraft))).toBeLessThan(MAX_EVENT_CONTENT_BYTES);
    expect(
      contentBytes(buildPollEditContent(M_POLL_START.name, '$edit', largeDraft))
    ).toBeGreaterThan(MAX_EVENT_CONTENT_BYTES);
    expect(validatePollDraft(largeDraft, 'create')).toBeUndefined();
    expect(validatePollDraft(largeDraft, 'edit')).toBe('size');
  });

  it('accepts a valid trimmed draft and rejects blank fields and duplicates', () => {
    expect(validatePollDraft(draft)).toBeUndefined();
    expect(validatePollDraft({ ...draft, question: ' ' })).toBe('question');
    expect(validatePollDraft({ ...draft, answers: [] })).toBe('answerCount');
    expect(
      validatePollDraft({
        ...draft,
        answers: [
          { id: 'x', text: ' ' },
          { id: 'y', text: 'Y' },
        ],
      })
    ).toBe('answerText');
    expect(
      validatePollDraft({
        ...draft,
        answers: [
          { id: 'x', text: 'Same' },
          { id: 'y', text: ' same ' },
        ],
      })
    ).toBe('duplicateAnswers');
    expect(validatePollDraft({ ...draft, maxSelections: 3 })).toBe('maxSelections');
    expect(validatePollDraft({ ...draft, question: '🌲'.repeat(4000) })).toBe('size');
  });
});
