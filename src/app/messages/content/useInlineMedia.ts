import { useMemo } from 'react';
import type { MatrixEvent } from 'matrix-js-sdk';
import { getEventAttachmentOwner } from '../../matrix/protocol/eventAttachments';
import { INLINE_MEDIA_CONTENT_KEY, readInlineMedia } from '../../matrix/protocol/inlineMedia';
import type { InlineMediaContextValue } from '../html/InlineImage';

export function useInlineMedia(
  content: Record<string, unknown>,
  event?: MatrixEvent
): InlineMediaContextValue | undefined {
  const raw = content[INLINE_MEDIA_CONTENT_KEY];
  return useMemo(() => {
    const entries = readInlineMedia(raw);
    return entries ? { entries, owner: getEventAttachmentOwner(event) } : undefined;
  }, [raw, event]);
}
