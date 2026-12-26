import { MatrixEvent, RoomState } from 'matrix-js-sdk';
import { normalize, removeHiddenChars } from 'matrix-js-sdk/lib/utils';
import unhomoglyph from 'unhomoglyph';
import data from 'unhomoglyph/data.json';
import { describe, expect, it, vi } from 'vitest';

const table: Readonly<Record<string, string>> = data;

function countFolds(name: string, run: () => void): number {
  const normalizeSpy = vi.spyOn(String.prototype, 'normalize');
  try {
    run();
    return normalizeSpy.mock.contexts.filter((value) => value === name).length;
  } finally {
    normalizeSpy.mockRestore();
  }
}

describe('Matrix SDK display name folding', () => {
  it('matches the original unhomoglyph regex for every mapping and Unicode edge cases', () => {
    const keys = Object.keys(table);
    const originalPattern = new RegExp(
      keys.map((key) => key.replace(/([.?*+^$[\]\\(){}|-])/g, '\\$1')).join('|'),
      'g'
    );
    const inputs = [
      ...keys,
      ...Array.from({ length: 128 }, (_, code) => String.fromCharCode(code)),
      '',
      'MindRoom DevAgent',
      'Bas Nijholt',
      '𝔐indℝoom 0аＯі',
      '👩🏽‍💻m😀𝔐!',
      '\ud800𝔐m\udc00ℝ\udbff!\udfff0',
      'constructor',
      '__proto__',
    ];

    expect(inputs.map(unhomoglyph)).toEqual(
      inputs.map((input) => input.replace(originalPattern, (key) => table[key]!))
    );
  });

  it('folds display names on WebViews without Object.hasOwn', () => {
    const hasOwn = Object.getOwnPropertyDescriptor(Object, 'hasOwn')!;
    let folded: string;
    try {
      Reflect.deleteProperty(Object, 'hasOwn');
      folded = removeHiddenChars('MindRoom DevAgent');
    } finally {
      Object.defineProperty(Object, 'hasOwn', hasOwn);
    }

    expect(folded).toBe('MindRoornDevAgent');
  });

  it('folds a repeated display name once across real room state copies', () => {
    const name = 'Élise Example';
    const roomId = '!folding:example.org';
    const userId = '@elise:example.org';
    const state = new RoomState(roomId);
    const folds = countFolds(name, () => {
      state.setStateEvents([
        new MatrixEvent({
          room_id: roomId,
          type: 'm.room.member',
          state_key: userId,
          sender: userId,
          content: { membership: 'join', displayname: name },
        }),
      ]);
      for (const copy of [state.clone(), state.clone()]) {
        expect(copy.getUserIdsWithDisplayName(name)).toEqual([userId]);
        expect(copy.getMember(userId)?.name).toBe(name);
      }
    });
    expect(folds).toBe(1);
  });

  it.each([
    ['A\u0410', 'AA'],
    ['Élise', 'Elise'],
    ['A\u200B\u2062ri', 'Ari'],
    [' \t\n', ''],
    ['', ''],
    [undefined, ''],
    [null, ''],
    [42, ''],
  ])('preserves folding for %j', (input, expected) => {
    expect(removeHiddenChars(input as string)).toBe(expected);
    expect(removeHiddenChars(input as string)).toBe(expected);
  });

  it('evicts old names at the bound without changing folding results', () => {
    const name = 'Évict Q';
    const folds = countFolds(name, () => {
      expect(removeHiddenChars(name)).toBe('EvictQ');
      expect(removeHiddenChars(name)).toBe('EvictQ');
      for (let i = 0; i < 1_024; i++) removeHiddenChars(`Cache entry ${i}`);
      expect(removeHiddenChars(name)).toBe('EvictQ');
      expect(removeHiddenChars(name)).toBe('EvictQ');
    });
    expect(folds).toBe(2);
  });

  it('does not retain oversized names passed through room-name normalization', () => {
    const name = 'À-\u200B'.repeat(384);
    const folds = countFolds(name.toLowerCase(), () => {
      expect(normalize(name)).toBe('a'.repeat(384));
      expect(normalize(name)).toBe('a'.repeat(384));
    });
    expect(folds).toBe(2);
  });

  it.each([
    ['a long name', '\u200B'.repeat(257), ''],
    ['a name with a long result', 'm'.repeat(129), 'rn'.repeat(129)],
  ])('does not retain %s', (_case, name, expected) => {
    const folds = countFolds(name, () => {
      expect(removeHiddenChars(name)).toBe(expected);
      expect(removeHiddenChars(name)).toBe(expected);
    });
    expect(folds).toBe(2);
  });

  it('folds display names without running a table-sized regex', () => {
    const replace = vi.spyOn(String.prototype, 'replace');
    let folded: string;
    let largestPattern = 0;
    try {
      folded = removeHiddenChars('Meadow Room');
      for (const [pattern] of replace.mock.calls) {
        if (pattern instanceof RegExp) {
          largestPattern = Math.max(largestPattern, pattern.source.length);
        }
      }
    } finally {
      replace.mockRestore();
    }

    expect(folded).toBe('MeadowRoorn');
    expect(largestPattern).toBeGreaterThan(0);
    expect(largestPattern).toBeLessThan(1_000);
  });
});
