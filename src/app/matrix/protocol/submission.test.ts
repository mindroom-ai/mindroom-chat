import { MatrixEvent } from 'matrix-js-sdk';
import { expect, it } from 'vitest';
import { readSubmissionMarker, SUBMISSION_CONTENT_KEY } from './submission';

it('keeps the original submission marker when a replacement omits it', () => {
  const marker = { id: 'send', more: false };
  const event = new MatrixEvent({ content: { [SUBMISSION_CONTENT_KEY]: marker } });
  event.makeReplaced(new MatrixEvent({ content: { 'm.new_content': { body: 'Edited' } } }));
  expect(readSubmissionMarker(event)).toEqual(marker);
});

it.each([undefined, null, [], 'send', { id: '', more: true }, { id: 'send', more: 1 }])(
  'ignores invalid marker %j',
  (marker) => {
    expect(
      readSubmissionMarker(new MatrixEvent({ content: { [SUBMISSION_CONTENT_KEY]: marker } }))
    ).toBeUndefined();
  }
);
