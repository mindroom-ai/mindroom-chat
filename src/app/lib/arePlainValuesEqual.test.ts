import { describe, expect, it } from 'vitest';
import { arePlainValuesEqual } from './arePlainValuesEqual';

describe('arePlainValuesEqual', () => {
  it('ignores key order and omitted optional fields', () => {
    expect(arePlainValuesEqual({ a: 1, b: undefined, c: [{}] }, { c: [{}], a: 1 })).toBe(true);
    expect(arePlainValuesEqual({ a: 1 }, { a: 2 })).toBe(false);
  });

  it('does not match a key against an inherited property', () => {
    const left: unknown = JSON.parse('{"__proto__":{}}');
    expect(arePlainValuesEqual(left, { other: {} })).toBe(false);
    expect(arePlainValuesEqual(left, JSON.parse('{"__proto__":{}}'))).toBe(true);
  });
});
