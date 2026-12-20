import { describe, expect, it } from 'vitest';
import { isProgressPlaceholderBody, isThinkingPlaceholderBody } from './thinkingPlaceholder';
import { MINDROOM_TOOL_TRACE_KEY } from './toolTrace';

describe('isThinkingPlaceholderBody', () => {
  it('matches only the exact MindRoom thinking placeholder body', () => {
    expect(isThinkingPlaceholderBody({ body: 'Thinking...' })).toBe(true);
    expect(isThinkingPlaceholderBody({ body: 'Thinking' })).toBe(false);
    expect(isThinkingPlaceholderBody({ body: ' Thinking...' })).toBe(false);
    expect(isThinkingPlaceholderBody({ body: 'Thinking...\n' })).toBe(false);
  });

  it('uses m.new_content body when an edit wrapper is present', () => {
    expect(
      isThinkingPlaceholderBody({
        body: 'old text',
        'm.new_content': {
          body: 'Thinking...',
        },
      })
    ).toBe(true);

    expect(
      isThinkingPlaceholderBody({
        body: 'Thinking...',
        'm.new_content': {
          body: 'real answer',
        },
      })
    ).toBe(false);
  });
});

describe('isProgressPlaceholderBody', () => {
  const first = '🔧 `lookup` [1]';
  const third = '🔧 `shell` [3] ⏳';
  const trace = {
    version: 2,
    events: [
      { type: 'tool_call_completed', tool_name: 'lookup' },
      { type: 'tool_call_completed', tool_name: 'unplaced' },
      { type: 'tool_call_started', tool_name: 'shell' },
    ],
  };

  it.each([
    [`${first}\n\n${third}`, true],
    [third, true],
    ['', false],
    ['\n\n', false],
    [`${first}\n\nThe answer begins.`, false],
    [`${first} `, false],
    ['🔧 `other` [1]', false],
    ['🔧 `shell` [2] ⏳', false],
    ['🔧 `shell` [3]', false],
    [`${first}\n\n${first}`, false],
  ])('classifies %j only when every nonblank line is backed by its own call', (body, expected) => {
    expect(isProgressPlaceholderBody({ body, [MINDROOM_TOOL_TRACE_KEY]: trace })).toBe(expected);
  });

  it.each([undefined, {}, { ...trace, version: 3 }, { version: 2, events: [null] }])(
    'does not count an absent or malformed trace as evidence: %j',
    (malformed) => {
      expect(isProgressPlaceholderBody({ body: first, [MINDROOM_TOOL_TRACE_KEY]: malformed })).toBe(
        false
      );
    }
  );
});
