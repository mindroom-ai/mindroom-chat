import { createContext } from 'react';
import { sourceKey, type AttachmentSource } from '../content/attachmentDownload';

export type DockedAttachmentKind = 'html' | 'markdown' | 'pdf' | 'text';
export type AttachmentMode = 'rendered' | 'raw';
export type AttachmentDescriptor = Readonly<{
  key: string;
  kind: DockedAttachmentKind;
  name: string;
  langName?: string;
  source: AttachmentSource;
}>;

export const describeAttachment = (
  source: AttachmentSource,
  kind: DockedAttachmentKind,
  name: string,
  langName?: string
): AttachmentDescriptor => ({
  key: JSON.stringify([sourceKey(source), kind]),
  source,
  kind,
  name,
  langName,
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
