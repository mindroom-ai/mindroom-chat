import { isTag, type ChildNode } from 'domhandler';
import type { Settings } from '../preferences/settings';

// Unlike preview cards, inline icons never ask the homeserver about links from encrypted rooms.
export const shouldShowLinkFavicons = (
  {
    mediaAutoLoad = false,
    urlPreview = false,
  }: Partial<Pick<Settings, 'mediaAutoLoad' | 'urlPreview'>>,
  encrypted: boolean
): boolean => !encrypted && mediaAutoLoad === true && urlPreview === true;

export const containsSpoiler = (nodes: ChildNode[]): boolean =>
  nodes.some(
    (node) => isTag(node) && ('data-mx-spoiler' in node.attribs || containsSpoiler(node.children))
  );
