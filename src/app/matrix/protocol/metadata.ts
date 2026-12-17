const MINDROOM_MESSAGE_METADATA_PREFIXES = ['io.mindroom.', 'com.mindroom.'];

export const INTERACTIVE_QUESTION_KEY = 'io.mindroom.interactive';
export const QUIET_PROGRESS_KEY = 'io.mindroom.quiet_progress';
export const INLINE_MEDIA_CONTENT_KEY = 'io.mindroom.inline_media';

export const isMessageMetadataKey = (key: string): boolean =>
  MINDROOM_MESSAGE_METADATA_PREFIXES.some((prefix) => key.startsWith(prefix));
