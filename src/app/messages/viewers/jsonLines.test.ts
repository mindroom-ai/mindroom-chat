import { describe, expect, it } from 'vitest';
import { parseJsonLines } from './jsonLines';

describe('parseJsonLines', () => {
  it('keeps source line numbers, first-seen columns, safe keys and a separate mixed-value column', () => {
    const source =
      '\ufeff{"b":2,"__proto__":"safe","value":"regular"}\r\n\r\ninvalid\n{"a":[1,{"x":2}],"b":10}\nfalse\n';
    const result = parseJsonLines(source);
    expect(result).toMatchObject({
      status: 'ok',
      invalidLines: 1,
      data: { headers: ['#', 'b', '__proto__', 'value', 'a', '(value)'] },
    });
    if (result.status !== 'ok') throw new Error('Expected table');
    expect(result.data.rows.map((row) => Array.from(row))).toEqual([
      ['1', '2', 'safe', 'regular'],
      ['4', '10', undefined, undefined, '[1,{"x":2}]'],
      ['5', undefined, undefined, undefined, undefined, 'false'],
    ]);
    expect(Object.prototype).not.toHaveProperty('safe');
  });

  it('bounds nested display without discarding a valid record', () => {
    const source = `{"wide":["${'x'.repeat(2000)}"],"deep":${'['.repeat(5000)}0${']'.repeat(5000)}}`;
    const result = parseJsonLines(source);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('Expected table');
    expect(result.data.rows[0]?.[1]).toHaveLength(1001);
    expect(result.data.rows[0]?.[2]).toBe('[…]');
  });

  it('does not split a surrogate pair in a truncated nested value', () => {
    const prefix = 'x'.repeat(997);
    expect(parseJsonLines(JSON.stringify({ nested: [`${prefix}🌱suffix`] }))).toMatchObject({
      status: 'ok',
      data: { rows: [['1', `["${prefix}…`]] },
    });
  });

  it('uses Raw for non-objects and for char, row or column caps', () => {
    expect(parseJsonLines('true\n[]\nnot-json\n42')).toEqual({ status: 'noObjects' });
    expect(parseJsonLines(' '.repeat(5_000_001))).toEqual({ status: 'tooLarge' });
    expect(parseJsonLines('{}\n'.repeat(50_001))).toEqual({ status: 'tooLarge' });
    expect(parseJsonLines(`{}\n${'invalid\n'.repeat(50_000)}`)).toEqual({ status: 'tooLarge' });
    expect(parseJsonLines(Array.from({ length: 201 }, (_, i) => `{"c${i}":0}`).join('\n'))).toEqual(
      { status: 'tooLarge' }
    );
  });
});
