import { Fragment, ReactNode, memo, useContext, useMemo, useState } from 'react';
import type { ChildNode } from 'domhandler';
import { type HTMLReactParserOptions, domToReact } from 'html-react-parser';
import { parseHtml } from '../../rich-text/parseHtml';
import { ChronologicalRoom } from '../layout/chronologicalRoom';
import type { Opts as LinkifyOpts } from 'linkifyjs';
import { MessageEmptyContent } from './FallbackContent';
import { sanitizeCustomHtml } from '../../rich-text/sanitize';
import { useBodySanitizeOptions } from './useBodySanitizeOptions';
import { cloneDomNodes, getReplySlot } from '../agent-run/replyDomNodes';
import { FootnoteScopeProvider } from '../../rich-text/Footnote';
import { LinkFaviconContext } from '../../rich-text/MessageLink';
import { InlineMediaContext, type InlineMediaContextValue } from '../html/InlineImage';
import {
  renderTextWithLatex,
  type MessageHtmlParserOptions,
} from '../html/react-custom-html-parser';
import {
  HtmlReactParserOptionsSource,
  resolveHtmlReactParserOptions,
} from '../../rich-text/htmlReactParserOptions';

type CanvasKey = { id: string; generation: number };

const reconcileCanvasKeys = (
  ids: readonly string[],
  previous: readonly CanvasKey[]
): CanvasKey[] => {
  const byId = new Map(previous.map((key, index) => [key.id, { key, index }]));
  let maxOld = -1;
  return ids.map((id) => {
    const old = byId.get(id);
    if (!old) return { id, generation: 0 };
    // React would disconnect this destination to move it. Remount it from the saved draft instead.
    if (old.index < maxOld) return { id, generation: old.key.generation + 1 };
    maxOld = old.index;
    return old.key;
  });
};

/** Group following prose with its Canvas so moving prose cannot displace a retained destination. */
const renderReplyDom = (
  dom: readonly ChildNode[],
  options: HTMLReactParserOptions,
  canvasKeys: readonly CanvasKey[]
): ReactNode => {
  const nodes = cloneDomNodes(dom);
  if (canvasKeys.length === 0) return domToReact(nodes, options);
  const parts: ReactNode[] = [];
  let start = 0;
  let next = 0;
  let canvas: CanvasKey | undefined;
  const pushRun = (end: number) => {
    parts.push(
      <Fragment key={canvas ? `canvas:${canvas.id}:${canvas.generation}` : 'before-canvases'}>
        {canvas && domToReact(nodes.slice(start, start + 1), options)}
        {domToReact(nodes.slice(canvas ? start + 1 : start, end), options)}
      </Fragment>
    );
  };
  for (const [i, node] of nodes.entries()) {
    if (getReplySlot(node)?.kind !== 'canvas') continue;
    pushRun(i);
    canvas = canvasKeys[next++];
    start = i;
  }
  pushRun(nodes.length);
  return parts;
};

interface RenderBodyProps {
  body: string;
  /** Sanitized and rendered instead of `body` when it is a non-empty string. */
  customBody?: string;
  /** Pre-sanitized, pre-parsed DOM nodes (skips sanitization and HTML parsing when provided). */
  parsedDom?: readonly ChildNode[];
  /** Options, or a factory called once per parse for options that keep state while parsing. */
  htmlReactParserOptions: HtmlReactParserOptionsSource;
  highlightRegex?: RegExp;
  linkifyOpts: LinkifyOpts;
  inlineMedia?: InlineMediaContextValue;
  roomMention?: boolean;
  noninteractive?: boolean;
}

/**
 * A message body: the formatted HTML when there is one, otherwise the plain text with links and
 * math. Streaming replies re-render often, so the HTML is sanitized and parsed again only when
 * it, the parser options, or the allowed link schemes change.
 */
export const RenderBody = memo(function RenderBody({
  body,
  customBody,
  parsedDom,
  highlightRegex,
  linkifyOpts,
  htmlReactParserOptions,
  inlineMedia,
  roomMention,
  noninteractive,
}: RenderBodyProps) {
  const sanitizeOptions = useBodySanitizeOptions();

  const highlightRoomMention = useContext(ChronologicalRoom) && roomMention;
  const canvasIds = useMemo(() => {
    const ids: string[] = [];
    for (const node of parsedDom ?? []) {
      const slot = getReplySlot(node);
      if (slot?.kind === 'canvas') ids.push(slot.eventId);
    }
    return ids;
  }, [parsedDom]);
  const [previousKeys, setCanvasKeys] = useState<CanvasKey[]>([]);
  let canvasKeys = previousKeys;
  if (
    canvasIds.length !== previousKeys.length ||
    canvasIds.some((id, i) => id !== previousKeys[i]?.id)
  ) {
    canvasKeys = reconcileCanvasKeys(canvasIds, previousKeys);
    setCanvasKeys(canvasKeys);
  }
  const customContent = useMemo(() => {
    if (parsedDom === undefined && !customBody) return undefined;
    const options = resolveHtmlReactParserOptions(htmlReactParserOptions);
    if (parsedDom !== undefined) {
      return renderReplyDom(parsedDom, options, canvasKeys);
    }
    return parseHtml(sanitizeCustomHtml(customBody!, sanitizeOptions), options);
  }, [parsedDom, customBody, htmlReactParserOptions, sanitizeOptions, canvasKeys]);

  const plainContent = useMemo(() => {
    if (customContent !== undefined || body === '') return undefined;
    const options: MessageHtmlParserOptions = resolveHtmlReactParserOptions(htmlReactParserOptions);
    return renderTextWithLatex(body, {
      linkify: true,
      linkifyOpts,
      matrixReferences: options.matrixReferences,
      highlightRegex,
      roomMention: highlightRoomMention,
      noninteractive,
    });
  }, [
    body,
    customContent,
    highlightRegex,
    linkifyOpts,
    htmlReactParserOptions,
    highlightRoomMention,
    noninteractive,
  ]);

  if (body === '' && customContent === undefined) return <MessageEmptyContent />;
  const content = (
    <InlineMediaContext value={inlineMedia}>{customContent ?? plainContent}</InlineMediaContext>
  );
  return (
    <FootnoteScopeProvider>
      {noninteractive ? (
        <LinkFaviconContext value={undefined}>{content}</LinkFaviconContext>
      ) : (
        content
      )}
    </FootnoteScopeProvider>
  );
});
