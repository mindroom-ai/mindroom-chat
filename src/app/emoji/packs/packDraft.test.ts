import { describe, expect, it } from 'vitest';
import { arePlainValuesEqual } from '../../lib/arePlainValuesEqual';
import {
  addPackImages,
  changePackImage,
  changePackMeta,
  freeShortcode,
  isValidShortcode,
  optionToUsage,
  packMetaFields,
  removePackImages,
  usageToOption,
} from './packDraft';

const pack = {
  pack: { display_name: 'Team', usage: ['emoticon' as const], 'org.example.extra': 1 },
  images: {
    one: { url: 'mxc://x/1', body: 'One' },
    two: { url: 'mxc://x/2', usage: ['sticker' as const], info: { w: 64, h: 64 } },
    three: { url: 'mxc://x/3' },
  },
};

it('compares all pack fields, ignoring key order and omitted optional fields', () => {
  const a = { ...pack, extra: { one: true, two: [1, 2] } };
  expect(arePlainValuesEqual(a, { extra: { two: [1, 2], one: true }, ...pack })).toBe(true);
  expect(arePlainValuesEqual(a, { ...a, pack: { ...pack.pack, avatar_url: undefined } })).toBe(
    true
  );
  expect(arePlainValuesEqual(a, { ...pack, extra: { one: true, two: [2, 1] } })).toBe(false);
  const inherited: unknown = Object.assign(Object.create({ one: true }), { two: [1, 2], x: 0 });
  expect(arePlainValuesEqual(a.extra, inherited)).toBe(false);
  expect(arePlainValuesEqual(inherited, a.extra)).toBe(false);
});

describe('usage options', () => {
  it('reads a usage list as one option and back', () => {
    expect(usageToOption(['emoticon'])).toBe('emoticon');
    expect(usageToOption(['sticker'])).toBe('sticker');
    expect(usageToOption(['emoticon', 'sticker'])).toBe('both');
    expect(usageToOption(undefined)).toBe('both');
    expect(optionToUsage('both')).toEqual(['emoticon', 'sticker']);
  });
});

describe('shortcodes', () => {
  it('accepts anything without whitespace or colons', () => {
    expect(isValidShortcode('party-parrot')).toBe(true);
    expect(isValidShortcode('+1')).toBe(true);
    expect(isValidShortcode('')).toBe(false);
    expect(isValidShortcode('two words')).toBe(false);
    expect(isValidShortcode('a:b')).toBe(false);
  });

  it('finds a free shortcode by adding a number', () => {
    expect(freeShortcode(new Set(['cat']), 'dog')).toBe('dog');
    expect(freeShortcode(new Set(['cat', 'cat-2']), 'cat')).toBe('cat-3');
  });
});

describe('addPackImages', () => {
  it('adds uploads after the existing images without replacing one', () => {
    const next = addPackImages(pack, [
      { shortcode: 'one', image: { url: 'mxc://x/new' } },
      { shortcode: 'four', image: { url: 'mxc://x/4' } },
    ]);
    expect(Object.keys(next.images ?? {})).toEqual(['one', 'two', 'three', 'one-2', 'four']);
    expect(next.images?.one?.url).toBe('mxc://x/1');
    expect(next.pack).toBe(pack.pack);
  });

  it('keeps both uploads with the __proto__ shortcode as own entries in JSON order', () => {
    const first = { url: 'mxc://x/4' };
    const second = { url: 'mxc://x/5' };
    const next = addPackImages(pack, [
      { shortcode: '__proto__', image: first },
      { shortcode: '__proto__', image: second },
    ]);
    const expected = { ...pack.images, ['__proto__']: first, '__proto__-2': second };
    expect(Object.entries(next.images ?? {})).toEqual(Object.entries(expected));
    expect(JSON.stringify(next.images)).toBe(JSON.stringify(expected));
    expect(Object.getPrototypeOf(next.images ?? {})).toBe(Object.prototype);
  });
});

describe('changePackImage', () => {
  it('renames an image in place and keeps its other fields', () => {
    const next = changePackImage(pack, 'two', { shortcode: 'deux', body: 'Two', usage: undefined });
    expect(Object.keys(next?.images ?? {})).toEqual(['one', 'deux', 'three']);
    expect(next?.images?.deux).toEqual({ url: 'mxc://x/2', body: 'Two', info: { w: 64, h: 64 } });
  });

  it('keeps the __proto__ shortcode in JSON when another description changes', () => {
    const images = { ...pack.images, ['__proto__']: pack.images.three };
    const next = changePackImage({ ...pack, images }, 'one', {
      shortcode: 'one',
      body: 'Edited',
      usage: undefined,
    });
    expect(JSON.stringify(next?.images)).toBe(
      JSON.stringify({ ...images, one: { ...images.one, body: 'Edited' } })
    );
    expect(Object.getPrototypeOf(next?.images ?? {})).toBe(Object.prototype);
  });

  it('sets an image of its own usage and drops an empty body', () => {
    const next = changePackImage(pack, 'one', { shortcode: 'one', body: ' ', usage: 'sticker' });
    expect(next?.images?.one).toEqual({ url: 'mxc://x/1', usage: ['sticker'] });
  });

  it('refuses a shortcode another image has', () => {
    expect(
      changePackImage(pack, 'one', { shortcode: 'three', body: '', usage: undefined })
    ).toBeUndefined();
  });
});

describe('removePackImages', () => {
  it('leaves the other images in order', () => {
    const next = removePackImages(pack, new Set(['two']));
    expect(Object.keys(next.images ?? {})).toEqual(['one', 'three']);
  });
});

describe('changePackMeta', () => {
  it('sets name, attribution and avatar and keeps the usage and unknown fields', () => {
    const next = changePackMeta(pack, {
      display_name: ' Launch ',
      attribution: 'By us',
      avatar_url: 'mxc://x/a',
    });
    expect(packMetaFields(next)).toStrictEqual({
      display_name: 'Launch',
      attribution: 'By us',
      avatar_url: 'mxc://x/a',
    });
    expect(next.pack).toEqual({
      display_name: 'Launch',
      usage: ['emoticon'],
      'org.example.extra': 1,
      avatar_url: 'mxc://x/a',
      attribution: 'By us',
    });
    expect(next.images).toBe(pack.images);
  });

  it('removes fields that were cleared', () => {
    const next = changePackMeta(
      { ...pack, pack: { ...pack.pack, attribution: 'By us', avatar_url: 'mxc://x/a' } },
      { display_name: '', attribution: ' ', avatar_url: undefined }
    );
    expect(next.pack).toStrictEqual({ usage: ['emoticon'], 'org.example.extra': 1 });
  });
});
