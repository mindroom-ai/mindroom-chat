import { useContext, type ReactNode } from 'react';
import { isText, type ChildNode } from 'domhandler';
import { find as findLinks, type Opts as LinkifyOpts } from 'linkifyjs';
import { revealDirectionControls } from '../../ui/directional';
import { reportBoundaryError } from '../../bug-reports/error-reporting/errorReporting';
import { usePanePaused } from '../../lib/hooks/usePaneCollapsed';
import { ParkedConversationContext } from '../../navigation/conversationCover';
import { isPluginEnabled, usePluginClientConfig } from '../../plugins/pluginConfig';
import { PluginSlotBoundary } from '../../plugins/PluginSlotBoundary';
import { registeredPlugins } from '../../plugins/registry';
import type { MessageDecorationProps } from '../../plugins/messageDecoration';
import { getReplySlot, topLevelParts } from '../agent-run/replyDomNodes';
import { isDomElementNode } from '../agent-run/toolRefDom';
import { MINDROOM_TOOL_REF_ICON } from '../html/blocks';

const PROSE = new Set(
  'p br strong em b i s del u ul ol li blockquote h1 h2 h3 h4 h5 h6'.split(' ')
);

export type AnswerDecoration = Omit<MessageDecorationProps, 'children'>;

export const isPlainAnswerProse = (text: string, linkifyOpts: LinkifyOpts): boolean =>
  !text.includes(MINDROOM_TOOL_REF_ICON) &&
  // The native renderer linkifies text nodes as well as rendering explicit anchors.
  findLinks(revealDirectionControls(text), linkifyOpts).length === 0;

const isProse = (node: ChildNode, linkifyOpts: LinkifyOpts): boolean =>
  isText(node)
    ? isPlainAnswerProse(node.data, linkifyOpts)
    : isDomElementNode(node) &&
      PROSE.has(node.name) &&
      !getReplySlot(node) &&
      Object.keys(node.attribs).length === 0 &&
      node.children.every((child) => isProse(child, linkifyOpts));

/** Finds a suffix of complete prose blocks without taking half of an inline sentence. */
export function answerProseStart(nodes: readonly ChildNode[], linkifyOpts: LinkifyOpts): number {
  let start = nodes.length;
  const parts = topLevelParts(nodes);
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const part = parts[i]!;
    if (!nodes.slice(part.start, part.end).every((node) => isProse(node, linkifyOpts))) break;
    start = part.start;
  }
  return start;
}

/** A leaf around the prose only; native controls never become children of a plugin. */
export function DecoratedAnswer({
  children,
  ...props
}: AnswerDecoration & { children: ReactNode }) {
  const config = usePluginClientConfig();
  const parked = useContext(ParkedConversationContext);
  const paused = usePanePaused();
  if (parked || paused) return children;
  const slots = registeredPlugins.flatMap(({ id, tag, messageDecoration }) =>
    isPluginEnabled(config, id)
      ? (messageDecoration ?? []).map((Component, index) => ({ Component, tag, index }))
      : []
  );
  return slots.reduceRight<ReactNode>(
    (children, { Component, tag, index }) => (
      <PluginSlotBoundary
        key={`${props.event.roomId}:${props.event.eventId}:${tag}:${index}`}
        tag={tag}
        fallback={children}
        reportFailure={reportBoundaryError}
      >
        <Component {...props}>{children}</Component>
      </PluginSlotBoundary>
    ),
    children
  );
}
