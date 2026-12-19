import type { ChildNode } from 'domhandler';
import type { AiRunErrorInfo } from '../../matrix/protocol/aiRun';
import type { InteractiveQuestion } from '../../matrix/protocol/interactiveQuestion';
import { isText } from 'domhandler';
import { parseMatrixToRoomEvent } from '../../matrix/matrix-to';
import { cloneDomNodes, createReplySlotNode, isBlank } from './replyDomNodes';
import { isDomElementNode } from './toolRefDom';
import { collapseRestartMarkersDom, stripTrailingRunErrorDom } from './runErrorHtml';
import { placeQuestionCardInDom } from '../question/questionBlockSplit';

export * from './replyDomNodes';

export type PreparedAgentReplyDom = {
  nodes: ChildNode[];
  bodyEmpty: boolean;
  hasSlots: boolean;
  questionPlaced: boolean;
  canvasPlaced: boolean;
};

/** Runs all DOM-level reply transforms without mutating `canonicalDom`. */
export const prepareAgentReplyDom = (args: {
  canonicalDom: readonly ChildNode[];
  runErrorEnabled: boolean;
  runError?: AiRunErrorInfo;
  question?: InteractiveQuestion;
  canvases?: { roomId: string; ids: ReadonlyMap<string, unknown> };
}): PreparedAgentReplyDom => {
  let nodes: readonly ChildNode[] = args.canonicalDom;
  let hasSlots = false;

  if (args.runErrorEnabled) {
    if (args.runError) {
      const stripped = stripTrailingRunErrorDom(nodes, args.runError);
      nodes = stripped.nodes;
      if (stripped.stripped && nodes.every(isBlank)) {
        return {
          nodes: [],
          bodyEmpty: true,
          hasSlots: false,
          questionPlaced: false,
          canvasPlaced: false,
        };
      }
    }
    const collapsed = collapseRestartMarkersDom(nodes);
    nodes = collapsed.nodes;
    hasSlots = collapsed.hasRestartSeam;
  }

  const placed = args.question ? placeQuestionCardInDom(nodes, args.question) : undefined;
  const questionPlaced = placed !== undefined;
  if (placed) {
    nodes = placed;
    hasSlots = true;
  }

  const used = new Set<string>();
  if (args.canvases) {
    const { roomId, ids } = args.canvases;
    nodes = nodes.map((node) => {
      if (!isDomElementNode(node) || node.name !== 'p') return node;
      const children = node.children.filter((child) => !isBlank(child));
      const link = children[0];
      if (
        children.length !== 1 ||
        !link ||
        !isDomElementNode(link) ||
        link.name !== 'a' ||
        !link.attribs.href ||
        !link.children.every(isText)
      )
        return node;
      const target = parseMatrixToRoomEvent(link.attribs.href);
      if (
        target?.roomIdOrAlias !== roomId ||
        !ids.has(target.eventId) ||
        used.has(target.eventId)
      ) {
        return node;
      }
      used.add(target.eventId);
      const label = link.children.map((child) => child.data).join('');
      return createReplySlotNode({ kind: 'canvas', eventId: target.eventId, label }, node);
    });
  }
  return {
    nodes: cloneDomNodes(nodes),
    bodyEmpty: false,
    hasSlots: hasSlots || used.size > 0,
    questionPlaced,
    canvasPlaced: used.size > 0,
  };
};
