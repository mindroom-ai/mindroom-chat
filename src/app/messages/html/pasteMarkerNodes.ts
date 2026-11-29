import { isTag, type ChildNode } from 'domhandler';
import { parsePasteMarker } from '../../matrix/protocol/pasteAttachmentMarker';
import { extractTextFromChildren } from '../agent-run/toolRefDom';

export const PASTE_MARKER_ATTRIBUTE = 'data-mindroom-paste-marker';

export const getPasteMarkerFromNode = (node: ChildNode) => {
  if (!isTag(node) || node.name !== 'span' || node.attribs[PASTE_MARKER_ATTRIBUTE] !== 'true') {
    return undefined;
  }
  const marker = parsePasteMarker(extractTextFromChildren(node.children));
  return marker &&
    node.attribs['data-mindroom-paste-id'] === marker.id &&
    node.attribs['data-mindroom-paste-chars'] === String(marker.chars) &&
    node.attribs['data-mindroom-paste-file'] === marker.fileName
    ? marker
    : undefined;
};

// Only promote markers in flow content. Inline formatting, code, and reply fallbacks stay chips.
const FLOW_CONTAINERS = new Set(['div', 'li', 'ol', 'ul', 'blockquote']);
export const getBlockPasteMarker = (node: ChildNode) => {
  const marker = getPasteMarkerFromNode(node);
  if (!marker) return undefined;
  let parent = node.parent;
  if (parent && isTag(parent) && parent.name === 'p') parent = parent.parent;
  for (; parent && isTag(parent); parent = parent.parent) {
    if (!FLOW_CONTAINERS.has(parent.name) || 'data-mx-maths' in parent.attribs) return undefined;
  }
  return marker;
};
