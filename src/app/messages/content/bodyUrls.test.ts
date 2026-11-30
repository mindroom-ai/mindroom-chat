import { afterEach, describe, expect, it, vi } from 'vitest';

const find = vi.hoisted(() => vi.fn());
vi.mock('linkifyjs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('linkifyjs')>();
  find.mockImplementation(actual.find);
  return { ...actual, find };
});

const { getBodyUrls } = await import('./bodyUrls');

afterEach(() => find.mockClear());

describe('getBodyUrls', () => {
  it('lists each http(s) URL once, in order, and skips other links', () => {
    expect(
      getBodyUrls('See https://a.example/x and mail me@example.org, then https://a.example/x again')
    ).toEqual(['https://a.example/x']);
    expect(getBodyUrls('http://b.example then example.org')).toEqual([
      'http://b.example',
      'http://example.org',
    ]);
  });

  it('skips Matrix IDs with punctuated localparts and partial server matches', () => {
    expect(
      getBodyUrls(
        '(@field.notes_2/alt=seed+bird-tag:grove.example.org), @swift:workbench.localhost. ' +
          '!room%41:archive.example.com #team%2Feu:relay.example.net:8448 ' +
          '#team~oncall:relay.example.net #🤖:मंडप.example.org #work[notes]:relay.example.net ' +
          '_@rook:grove.example.org_'
      )
    ).toEqual([]);
  });

  it('skips an ID directly after non-ASCII prose', () => {
    expect(getBodyUrls('请联系@rook:grove.example.org，参见 https://docs.example.org')).toEqual([
      'https://docs.example.org',
    ]);
  });

  it('keeps real links next to IDs and preserves ID-shaped paths and fragments', () => {
    expect(
      getBodyUrls(
        '#_relay_#lobby:grove.example.org,grove.example.org/docs ' +
          'https://grove.example.org/#/@wren:grove.example.org ' +
          'https://notes.example.org/room/!r7:archive.example.com !trails.example.org/docs'
      )
    ).toEqual([
      'http://grove.example.org/docs',
      'https://grove.example.org/#/@wren:grove.example.org',
      'https://notes.example.org/room/!r7:archive.example.com',
      'http://trails.example.org/docs',
    ]);
  });

  it('tokenizes a body once, however often its message renders', () => {
    const body = `A reply that renders on every row update ${Math.random()} https://c.example`;
    const first = getBodyUrls(body);
    expect(getBodyUrls(body)).toBe(first);
    expect(getBodyUrls(body)).toEqual(['https://c.example']);
    expect(find).toHaveBeenCalledTimes(1);
  });
});
