import { expect, it } from 'vitest';
import { cpuNow } from '../../test/utils/cpuNow';
import { extractVisibleBodyUrls } from './visibleBodyUrls';

it('trims only trailing Matrix URI punctuation in linear time', () => {
  const uri = `matrix:roomid/room:example.org/e/${'!'.repeat(48_000)}target`;
  const start = cpuNow();
  expect(extractVisibleBodyUrls(`${uri}.,;:!?`, undefined, true)).toEqual([uri]);
  expect(cpuNow() - start).toBeLessThan(500);
});

it('keeps images as text boundaries without using image sources as relations', () => {
  const uri = 'matrix:roomid/room:example.org/e/target';
  const html =
    `${uri}<img data-mx-emoticon src="mxc://example.org/wave">suffix` +
    '<img src="https://matrix.to/#/!room:example.org/$image">';
  expect(extractVisibleBodyUrls('', html, true)).toEqual([uri]);
});
