import { isRecord } from '../../lib/isRecord';

/**
 * The content key of the marker on every event of a composer submission that has an attachment.
 * The MindRoom backend holds such a submission until the event that says `more: false`, so its
 * files and its caption make one agent turn.
 */
export const SUBMISSION_CONTENT_KEY = 'io.mindroom.submission';

export type SubmissionMarker = {
  id: string;
  /** Another part can go out without a manual retry. Independent of the fixed slot plan. */
  more: boolean;
};

export type SubmissionPart = SubmissionMarker & {
  version: 2;
  index: number;
  total: number;
  role: 'attachment' | 'caption';
};
export const readSubmissionPart = (value: unknown): SubmissionPart | undefined => {
  if (!isRecord(value)) return undefined;
  const { version, id, more, index, total, role } = value;
  if (
    version !== 2 ||
    typeof id !== 'string' ||
    !id ||
    typeof more !== 'boolean' ||
    typeof index !== 'number' ||
    !Number.isSafeInteger(index) ||
    typeof total !== 'number' ||
    !Number.isSafeInteger(total) ||
    total < 2 ||
    index < 0 ||
    index >= total ||
    (role !== 'attachment' && !(role === 'caption' && index === total - 1))
  )
    return undefined;
  return { version, id, more, index, total, role };
};
