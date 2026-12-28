import { createContext } from 'react';
import { sourceKey, type AttachmentSource } from '../content/attachmentDownload';

import type {
  AttachmentDescriptor,
  AttachmentMode,
  DockedAttachmentKind,
} from '../../navigation/attachmentTabs';

export type {
  AttachmentDescriptor,
  AttachmentMode,
  DockedAttachmentKind,
} from '../../navigation/attachmentTabs';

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
