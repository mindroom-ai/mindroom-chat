import { describe, expect, it } from 'vitest';
import { parseDelimitedText } from './delimitedText';

const csv = (text: string) => parseDelimitedText(text, 'csv');
describe('parseDelimitedText', () => {
  it('accepts BOM, sep=, embedded newlines, escaped quotes, and ragged or empty fields', () => {
    expect(csv('\ufeffsep=;\r\nitem;note\r\na;"one;\r\ntwo ""quoted"""\nsolo\rends;')).toEqual({
      status: 'ok',
      data: {
        headers: ['item', 'note'],
        rows: [
          ['a', 'one;\r\ntwo "quoted"'],
          ['solo', ''],
          ['ends', ''],
        ],
        truncated: false,
      },
    });
  });

  it('chooses consistent separators outside quotes and does not reinterpret TSV', () => {
    expect(csv('name;price\n"Smith, Sam";1,50\nLee;2,60')).toMatchObject({
      data: {
        headers: ['name', 'price'],
        rows: [
          ['Smith, Sam', '1,50'],
          ['Lee', '2,60'],
        ],
      },
    });
    expect(csv('a\tb\n1\t2')).toMatchObject({ data: { headers: ['a', 'b'] } });
    expect(csv('a,b\n1;2;3\n4,5')).toMatchObject({ data: { headers: ['a', 'b'] } });
    expect(parseDelimitedText('a,b\nc;d', 'tsv')).toMatchObject({
      data: { headers: ['a,b'], rows: [['c;d']] },
    });
  });

  it('retains trailing empty columns without making up a final record', () => {
    expect(csv('a,b\n1,2,\n\n')).toMatchObject({
      data: {
        headers: ['a', 'b', ''],
        rows: [
          ['1', '2', ''],
          ['', '', ''],
        ],
      },
    });
    expect(csv('')).toMatchObject({ data: { headers: [], rows: [] } });
  });

  it('keeps comma as the separator in a ragged CSV with literal semicolons', () => {
    expect(csv('name,note;tag\npear,fresh;green,\nplum,ripe;purple')).toEqual({
      status: 'ok',
      data: {
        headers: ['name', 'note;tag', ''],
        rows: [
          ['pear', 'fresh;green', ''],
          ['plum', 'ripe;purple', ''],
        ],
        truncated: false,
      },
    });
  });

  it.each([';', '\t'])('infers %j when only the header has unquoted commas', (separator) => {
    const pear = `Pear, green${separator} fresh`;
    const text = [
      ['Item', 'Price, EUR', 'Qty'].join(separator),
      [`"${pear}"`, '10', '2'].join(separator),
      ['Plum', '20', '3'].join(separator),
    ].join('\n');
    expect(csv(text)).toEqual({
      status: 'ok',
      data: {
        headers: ['Item', 'Price, EUR', 'Qty'],
        rows: [
          [pear, '10', '2'],
          ['Plum', '20', '3'],
        ],
        truncated: false,
      },
    });
  });

  it('does not claim a malformed quoted record or an oversized source is a table', () => {
    expect(csv('a,b\n"unterminated')).toEqual({ status: 'invalid' });
    expect(csv('a,b\n"quoted"unexpected')).toEqual({ status: 'invalid' });
    expect(csv('x'.repeat(5_000_001))).toEqual({ status: 'tooLarge' });
  });

  it('stops before reading later malformed records at the row, column, and cell limits', () => {
    const rowLimit = csv(`name\n${'a\n'.repeat(50_000)}"later`);
    expect(rowLimit.status === 'ok' && rowLimit.data.rows.length).toBe(50_000);
    expect(rowLimit).toMatchObject({ data: { truncated: true } });
    const wide = `${'a,'.repeat(199)}z\n`;
    const cellLimit = csv(`${wide.repeat(2500)}"later`);
    expect(cellLimit.status === 'ok' && cellLimit.data.rows.length).toBe(2499);
    expect(cellLimit).toMatchObject({ data: { truncated: true } });
    const columnLimit = csv(`title\n${'a,'.repeat(200)}"later`);
    expect(columnLimit.status === 'ok' && columnLimit.data.headers.length).toBe(200);
    expect(columnLimit).toMatchObject({ data: { truncated: true } });
  });
});
