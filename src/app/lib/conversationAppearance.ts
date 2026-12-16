export type ConversationAppearance = 'system' | 'light' | 'dark';

export const isConversationAppearance = (value: unknown): value is ConversationAppearance =>
  value === 'system' || value === 'light' || value === 'dark';
