import { expect, it } from 'vitest';
import { quota } from './fixtures.test.shared';
import { classifyPreview } from './previewClassifier';

it.each([
  ['readme.MARKDOWN', 'application/octet-stream', 16, 'markdown'],
  ['notes.htm', 'text/plain', 16, 'html'],
  ['settings.yaml', 'text/x-yaml', 16, 'text'],
  ['records.json', 'application/json; charset=utf-8', 16, 'text'],
  ['readme.md', 'text/markdown', 501, 'binary'],
  ['photo.png', 'image/png', 999, 'image'],
  ['photo.png', 'image/png', 1001, 'binary'],
  ['fake.png', 'image/svg+xml', 10, 'binary'],
  ['vector.svg', 'application/octet-stream', 10, 'binary'],
  ['paper.pdf', '', 550, 'pdf'],
  ['clip.webm', 'video/webm', 700, 'video'],
  ['song.ogg', 'audio/ogg', 700, 'audio'],
  ['data.bin', 'application/octet-stream', 2, 'binary'],
] as const)('classifies %s %s %i', (name, mime_type, size_bytes, expected) => {
  expect(classifyPreview(name, { mime_type, size_bytes }, quota).kind).toBe(expected);
});
