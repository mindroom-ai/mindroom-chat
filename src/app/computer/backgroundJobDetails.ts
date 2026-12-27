import { isRecord } from '../lib/isRecord';

const STATUSES = [
  'running',
  'awaiting_approval',
  'cancel_requested',
  'completed',
  'failed',
  'cancelled',
  'denied',
  'interrupted',
] as const;

export type BackgroundJobDetails = {
  status: (typeof STATUSES)[number];
  preview?: string;
  truncated: boolean;
};

export const parseBackgroundJobDetails = (
  value: unknown,
  jobId: string
): BackgroundJobDetails | undefined => {
  if (!isRecord(value) || value.job_id !== jobId || typeof value.tool !== 'string')
    return undefined;
  const { truncated, result_preview: preview } = value;
  const status = STATUSES.find((item) => item === value.status);
  if (!status || typeof truncated !== 'boolean') return undefined;
  const inFlight =
    status === 'running' || status === 'awaiting_approval' || status === 'cancel_requested';
  if (preview != null && (typeof preview !== 'string' || inFlight)) return undefined;
  return { status, preview: preview ?? undefined, truncated };
};
