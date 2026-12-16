import type { TFunction } from 'i18next';
import { getDisclosedPreviewSource } from '../../rich-text/visibleBodyUrls';
import { getLocalizedThreadMessagePreviewText } from '../threads/threadMessagePreview';

/** Linked-thread titles, excerpts and tooltips are passive views of the checked content. */
export const getLocalizedLinkedThreadPreviewText = (
  content: Record<string, unknown>,
  t?: TFunction
) => getLocalizedThreadMessagePreviewText(content, t, getDisclosedPreviewSource);
