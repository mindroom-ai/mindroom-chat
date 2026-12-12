import type { MatrixEvent } from 'matrix-js-sdk';
import { isRecord } from '../../lib/isRecord';

/**
 * The content key of the marker on every event of a composer submission that has an attachment.
 * The MindRoom backend holds such a submission until the event that says `more: false`, so its
 * files and its caption make one agent turn.
 */
export const SUBMISSION_CONTENT_KEY = 'io.mindroom.submission';

export type SubmissionMarker = { id: string; more: boolean };

export const readSubmissionMarker = (
  event: Pick<MatrixEvent, 'getOriginalContent'>
): SubmissionMarker | undefined => {
  const marker: unknown = event.getOriginalContent?.()[SUBMISSION_CONTENT_KEY];
  if (
    !isRecord(marker) ||
    typeof marker.id !== 'string' ||
    !marker.id ||
    typeof marker.more !== 'boolean'
  ) {
    return undefined;
  }
  return { id: marker.id, more: marker.more };
};
