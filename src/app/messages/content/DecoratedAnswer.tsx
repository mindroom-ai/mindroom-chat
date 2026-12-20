import type { ReactNode } from 'react';
import { isText, type ChildNode } from 'domhandler';
import { find as findLinks, type Opts as LinkifyOpts } from 'linkifyjs';
import { revealDirectionControls } from '../../ui/directional';
import { reportBoundaryError } from '../../bug-reports/error-reporting/errorReporting';
import { isPluginEnabled, usePluginClientConfig } from '../../plugins/pluginConfig';
import { PluginSlotBoundary } from '../../plugins/PluginSlotBoundary';
import { registeredPlugins } from '../../plugins/registry';
import type { MessageDecorationProps } from '../../plugins/messageDecoration';
import { getReplySlot } from '../agent-run/replyDomNodes';
import { isDomElementNode } from '../agent-run/toolRefDom';
import { MINDROOM_TOOL_REF_ICON } from '../html/blocks';

const PROSE = new Set(
  'p br strong em b i s del u ul ol li blockquote h1 h2 h3 h4 h5 h6'.split(' ')
);

export type AnswerDecoration = Omit<MessageDecorationProps, 'children'>;

const isProse = (node: ChildNode, linkifyOpts: LinkifyOpts): boolean =>
  isText(node)
    ? !node.data.includes(MINDROOM_TOOL_REF_ICON) &&
      // The native renderer linkifies text nodes as well as rendering explicit anchors.
      findLinks(revealDirectionControls(node.data), linkifyOpts).length === 0
    : isDomElementNode(node) &&
      PROSE.has(node.name) &&
      !getReplySlot(node) &&
      Object.keys(node.attribs).length === 0 &&
      node.children.every((child) => isProse(child, linkifyOpts));

/** Only give plugins a trailing run of prose, never the native work, links, cards or controls. */
export function DecoratedAnswer({
  nodes,
  linkifyOpts,
  renderBody,
  ...props
}: AnswerDecoration & {
  nodes: readonly ChildNode[] | undefined;
  linkifyOpts: LinkifyOpts;
  renderBody: (nodes: readonly ChildNode[] | undefined) => ReactNode;
}) {
  const config = usePluginClientConfig();
  const slots = registeredPlugins.flatMap(({ id, tag, messageDecoration }) =>
    isPluginEnabled(config, id)
      ? (messageDecoration ?? []).map((Component, index) => ({ Component, tag, index }))
      : []
  );
  if (slots.length === 0) return renderBody(nodes);

  let cut = nodes?.length ?? 0;
  while (cut > 0 && isProse(nodes![cut - 1]!, linkifyOpts)) cut -= 1;
  const prose = nodes && cut < nodes.length ? renderBody(nodes.slice(cut)) : null;
  const decorated = slots.reduceRight<ReactNode>(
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
    prose
  );
  return (
    <>
      {(!nodes || cut > 0) && renderBody(nodes?.slice(0, cut))}
      {decorated}
    </>
  );
}
