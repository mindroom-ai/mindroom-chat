import { isTag, isText, type ChildNode, type Element } from 'domhandler';
import { getReplySlot, type ReplySlot } from './replyDomNodes';
import { withoutLeadingToolBlocks } from './toolRefDom';

/** Traverse rendered prose, leaving slot labels and text boundaries to each reader. */
export function walkMessageProse<T>(
  nodes: readonly ChildNode[],
  agentReply: boolean,
  initial: T,
  visitor: {
    text: (text: string, context: T) => void;
    slot?: (slot: ReplySlot) => void;
    element: (element: Element, context: T, children: (context: T) => void) => void;
  }
) {
  const walk = (children: readonly ChildNode[], toolBlocks: boolean, context: T) => {
    for (const node of children) {
      if (isText(node)) visitor.text(node.data, context);
      if (!isTag(node)) continue;
      const slot = getReplySlot(node);
      if (slot) visitor.slot?.(slot);
      else
        visitor.element(node, context, (next) =>
          walk(
            toolBlocks ? withoutLeadingToolBlocks(node) : node.children,
            // Other custom blocks render their interior with the base parser.
            toolBlocks && (node.name === 'div' || node.name === 'details'),
            next
          )
        );
    }
  };
  walk(nodes, agentReply, initial);
}
