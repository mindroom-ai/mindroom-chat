import type { EncryptedAttachmentInfo } from 'browser-encrypt-attachment';
import type { EventAttachmentOwner } from '../matrix/protocol/eventAttachments';

export type AttachmentSource = Readonly<{
  owner?: EventAttachmentOwner;
  url: string;
  mimeType: string;
  encInfo?: EncryptedAttachmentInfo;
}>;

export type StructuredTextKind = 'csv' | 'tsv' | 'json' | 'jsonl';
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

export type DockedTab = { id: number; descriptor: AttachmentDescriptor; mode?: AttachmentMode };
export type AttachmentTabsState = {
  tabs: DockedTab[];
  poppedOut: DockedTab | undefined;
};

const keyOf = (tab: DockedTab) => tab.descriptor.key;
// State is in LRU order (active last); keep the tab strip in insertion order.
export const displayOrder = (tabs: DockedTab[]) => [...tabs].sort((a, b) => a.id - b.id);
export const activate = (tabs: DockedTab[], tab: DockedTab) => [
  ...tabs.filter((item) => keyOf(item) !== keyOf(tab)),
  tab,
];

export function removeTabs(
  state: AttachmentTabsState,
  remove: (tab: DockedTab) => boolean
): AttachmentTabsState {
  const active = state.tabs.at(-1);
  const tabs = state.tabs.filter((tab) => !remove(tab));
  if (!active || tabs.length === state.tabs.length) return state;
  if (tabs.at(-1) === active) return { ...state, tabs };
  const ordered = displayOrder(tabs);
  const adjacent = ordered.find((tab) => tab.id > active.id) ?? ordered.at(-1);
  return {
    ...state,
    tabs: adjacent ? activate(tabs, adjacent) : tabs,
  };
}
