import { expect, it } from 'vitest';
import { getImageDownloadName } from './imageDownloadName';

it.each([
  ['Sample', 'image/webp; example=value', 'Sample.webp'],
  ['Sample.PNG ', 'image/png', 'Sample.PNG'],
  ['Sample.JPG', 'image/jpeg', 'Sample.JPG'],
  ['Sample.jpeg', 'image/jpeg', 'Sample.jpeg'],
  ['Sample.JPE', 'image/jpeg', 'Sample.JPE'],
  ['Burst', 'image/heic-sequence', 'Burst.heics'],
  ['Burst', 'image/heif-sequence', 'Burst.heifs'],
  ['Burst.HEICS', 'image/heic-sequence', 'Burst.HEICS'],
  ['Burst.HEIFS', 'image/heif-sequence', 'Burst.HEIFS'],
  ['Sample', 'image/svg+xml', 'Sample'],
  ['Sample', 'text/html', 'Sample'],
  ['Sample/path/', 'image/x-unknown', 'Sample/path/'],
  ['Sample', 'application/octet-stream', 'Sample'],
  ['Screenshot of https://example.org/docs/', 'image/png', 'image.png'],
  ['Preview of A\\B\\', 'image/png', 'image.png'],
  ['folder/Sample.svg', 'image/png', 'image.png'],
  ['. . .', 'image/png', 'image.png'],
  ['', 'image/png', 'image.png'],
])('suggests a filename for %j with %s', (label, mimeType, expected) => {
  expect(getImageDownloadName(label, mimeType)).toBe(expected);
});

it('counts UTF-8 bytes including the suffix against the 255-byte limit', () => {
  const fits = 'a'.repeat(251);
  expect(getImageDownloadName(fits, 'image/png')).toBe(`${fits}.png`);
  expect(getImageDownloadName('a'.repeat(253), 'image/png')).toBe('image.png');
  expect(getImageDownloadName('é'.repeat(126), 'image/png')).toBe('image.png');
  expect(getImageDownloadName(`${'a'.repeat(252)}.png`, 'image/png')).toBe('image.png');
});
