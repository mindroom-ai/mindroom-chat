import { createContext } from 'react';
import { sourceKey, type AttachmentSource } from '../content/attachmentDownload';

import type { StructuredTextKind } from '../content/fileTextPreview';

export type DockedAttachmentKind =
  'html' | 'markdown' | 'pdf' | 'text' | 'xlsx' | StructuredTextKind;
export type AttachmentMode = 'rendered' | 'raw';
export type AttachmentDescriptor = Readonly<{
  key: string;
  kind: DockedAttachmentKind;
  name: string;
  langName?: string;
  size?: number;
  source: AttachmentSource;
}>;

export const describeAttachment = (
  source: AttachmentSource,
  kind: DockedAttachmentKind,
  name: string,
  langName?: string,
  size?: number
): AttachmentDescriptor => ({
  key: JSON.stringify([sourceKey(source), kind]),
  source,
  kind,
  name,
  langName,
  size,
});

export const AttachmentDockContext = createContext<
  | {
      dock: (descriptor: AttachmentDescriptor, initialMode?: AttachmentMode) => void;
      roomId: string;
    }
  | undefined
>(undefined);

// The modal's Dock action reads the displayed mode, including the Raw fallback for large files.
export const AttachmentModeContext = createContext<AttachmentMode | undefined>(undefined);
