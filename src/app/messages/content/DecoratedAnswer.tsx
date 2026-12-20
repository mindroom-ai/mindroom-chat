import { useContext, type ComponentType, type ReactNode } from 'react';
import { isText, type ChildNode } from 'domhandler';
import { find as findLinks, type Opts as LinkifyOpts } from 'linkifyjs';
import { revealDirectionControls } from '../../ui/directional';
import { reportBoundaryError } from '../../bug-reports/error-reporting/errorReporting';
import { usePanePaused } from '../../lib/hooks/usePaneCollapsed';
import { ParkedConversationContext } from '../../navigation/conversationCover';
import { isPluginEnabled, usePluginClientConfig } from '../../plugins/pluginConfig';
import { PluginSlotBoundary } from '../../plugins/PluginSlotBoundary';
import { hasTaskListMarker } from '../../rich-text/TaskList';
import { registeredPlugins } from '../../plugins/registry';
import type { MessageDecorationProps } from '../../plugins/messageDecoration';
import { getReplySlot, topLevelParts } from '../agent-run/replyDomNodes';
import { isDomElementNode } from '../agent-run/toolRefDom';
import { useRevisionProof, type EncryptedRevision } from './useRevisionProof';
import { MINDROOM_TOOL_REF_ICON } from '../html/blocks';

const PROSE = new Set(
  'p br strong em b i s del u ul ol li blockquote h1 h2 h3 h4 h5 h6'.split(' ')
);

export type AnswerDecoration = Pick<MessageDecorationProps, 'event' | 'conversation'> & {
  encryptedRevision?: EncryptedRevision;
  canReplaceWholeAnswer?: false;
};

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
      !(
        node.name === 'li' &&
        node.parent &&
        isDomElementNode(node.parent) &&
        node.parent.name === 'ul' &&
        hasTaskListMarker(node.children)
      ) &&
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
  encryptedRevision,
  ...props
}: MessageDecorationProps & Pick<AnswerDecoration, 'encryptedRevision'>) {
  const config = usePluginClientConfig();
  const parked = useContext(ParkedConversationContext);
  const paused = usePanePaused();
  if (parked || paused) return children;
  const slots = registeredPlugins.flatMap(({ id, tag, messageDecoration }) =>
    isPluginEnabled(config, id)
      ? (messageDecoration ?? []).map((Component, index) => ({ Component, tag, index }))
      : []
  );
  if (!slots.length) return children;
  if (encryptedRevision)
    return (
      <EncryptedAnswer {...props} revision={encryptedRevision} slots={slots}>
        {children}
      </EncryptedAnswer>
    );
  return renderSlots({ ...props, children }, slots);
}

type Slots = { Component: ComponentType<MessageDecorationProps>; tag: string; index: number }[];

function EncryptedAnswer({
  event,
  revision,
  slots,
  children,
  ...props
}: MessageDecorationProps & {
  revision: EncryptedRevision;
  slots: Slots;
}) {
  const revisionProof = useRevisionProof(event, revision, props.conversation.threadId);
  return revisionProof
    ? renderSlots({ ...props, event: { ...event, revisionProof }, children }, slots)
    : children;
}

function renderSlots({ children, ...props }: MessageDecorationProps, slots: Slots) {
  return slots.reduceRight<ReactNode>(
    (children, { Component, tag, index }) => (
      <PluginSlotBoundary
        key={`${props.event.roomId}:${props.event.eventId}:${tag}:${index}`}
        tag={tag}
        resetKeys={[props.event.effectiveEventId]}
        fallback={children}
        reportFailure={reportBoundaryError}
      >
        <Component {...props}>{children}</Component>
      </PluginSlotBoundary>
    ),
    children
  );
}
