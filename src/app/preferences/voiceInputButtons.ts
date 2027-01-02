/** Which recording launch buttons to show in the composer. Shortcuts are unaffected. */
export const VOICE_INPUT_BUTTON_CHOICES = ['both', 'voice', 'dictation', 'neither'] as const;
export type VoiceInputButtons = (typeof VOICE_INPUT_BUTTON_CHOICES)[number];

export const isVoiceInputButtons = (value: unknown): value is VoiceInputButtons =>
  VOICE_INPUT_BUTTON_CHOICES.includes(value as VoiceInputButtons);
