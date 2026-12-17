/** A call-local label, not a participant ID. */
export const isRemoteSpeakerNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 16;
