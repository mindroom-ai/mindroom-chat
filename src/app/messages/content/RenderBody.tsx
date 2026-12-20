import { Fragment, ReactNode, isValidElement, memo, useContext, useMemo, useState } from 'react';
import { isText, type ChildNode } from 'domhandler';
import { DOMNode, HTMLReactParserOptions, domToReact } from 'html-react-parser';
import { parseHtml } from '../../rich-text/parseHtml';
import { ChronologicalRoom } from '../layout/chronologicalRoom';
import type { Opts as LinkifyOpts } from 'linkifyjs';
import { color } from 'folds';
import { MessageEmptyContent } from './FallbackContent';
import { useClientConfig } from '../../config/useClientConfig';
import { sanitizeCustomHtml } from '../../rich-text/sanitize';
import { useBodySanitizeOptions } from './useBodySanitizeOptions';
import { cloneDomNodes, getReplySlot } from '../agent-run/replyDomNodes';
import { FootnoteScopeProvider } from '../../rich-text/Footnote';
import { LinkFaviconContext } from '../../rich-text/MessageLink';
import { InlineMediaContext, type InlineMediaContextValue } from '../html/InlineImage';
import { renderTextWithLatex } from '../html/react-custom-html-parser';
import {
  HtmlReactParserOptionsSource,
  resolveHtmlReactParserOptions,
} from '../../rich-text/htmlReactParserOptions';
import {
  answerProseStart,
  DecoratedAnswer,
  isPlainAnswerProse,
  type AnswerDecoration,
} from './DecoratedAnswer';

// Read only while highlighting: tests replace folds with partial doubles.
const highlightStyle = () => ({
  backgroundColor: color.Warning.Container,
  color: color.Warning.OnContainer,
  borderRadius: '0.2em',
});

/** Marks every match of `regex` in `text`. */
const highlightText = (regex: RegExp, text: string): ReactNode[] | undefined => {
  const pattern = new RegExp(
    regex.source,
    regex.flags.includes('g') ? regex.flags : `${regex.flags}g`
  );
  const parts: ReactNode[] = [];
  let last = 0;
  let match = pattern.exec(text);
  while (match) {
    if (match[0] === '') {
      pattern.lastIndex += 1;
    } else {
      if (match.index > last) parts.push(text.slice(last, match.index));
      parts.push(
        <span key={match.index} style={highlightStyle()}>
          {match[0]}
        </span>
      );
      last = match.index + match[0].length;
    }
    match = pattern.exec(text);
  }
  if (parts.length === 0) return undefined;
  if (last < text.length) parts.push(text.slice(last));
  return parts;
};

/** Highlights search matches in the HTML's text where the caller's options leave text alone. */
const withHighlight = (
  options: HTMLReactParserOptions,
  regex: RegExp | undefined
): HTMLReactParserOptions => {
  if (!regex) return options;
  return {
    ...options,
    replace: (domNode: DOMNode, index: number) => {
      const replaced = options.replace?.(domNode, index);
      if (replaced) return replaced;
      if (!isText(domNode)) return replaced;
      const parts = highlightText(regex, domNode.data);
      return parts ? <>{parts}</> : replaced;
    },
  };
};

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
  nodes: DOMNode[],
  options: HTMLReactParserOptions,
  canvasKeys: readonly CanvasKey[]
): ReactNode => {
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
  answerDecoration?: AnswerDecoration;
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
 * it, the parser options, the search highlight, or the allowed link schemes change.
 */
export const RenderBody = memo(function RenderBody({
  body,
  customBody,
  parsedDom,
  answerDecoration,
  highlightRegex,
  linkifyOpts,
  htmlReactParserOptions,
  inlineMedia,
  roomMention,
  noninteractive,
}: RenderBodyProps) {
  const clientConfig = useClientConfig();
  // Site icons come from a third party, so links show them only where the deployment allows it.
  const linkFavicons = clientConfig.messageRendering?.linkFavicons === true;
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
  const decorate = answerDecoration !== undefined;
  const [customContent, answerProse, wholeProse] = useMemo((): [ReactNode, ReactNode, boolean?] => {
    if (parsedDom === undefined && !customBody) return [undefined, null];
    const options = withHighlight(
      resolveHtmlReactParserOptions(htmlReactParserOptions),
      highlightRegex
    );
    if (parsedDom === undefined)
      return [parseHtml(sanitizeCustomHtml(customBody!, sanitizeOptions), options), null];

    const nodes = cloneDomNodes(parsedDom);
    const start = decorate ? answerProseStart(nodes, linkifyOpts) : nodes.length;
    if (start === nodes.length) return [renderReplyDom(nodes, options, canvasKeys), null];

    // Parse in place so native nodes retain their parser keys and Canvas fragment positions.
    const tail = new Set<DOMNode>(nodes.slice(start));
    const prose: ReactNode[] = [];
    const native = renderReplyDom(
      nodes,
      {
        ...options,
        transform: (reactNode, domNode, index) => {
          const rendered = options.transform
            ? options.transform(reactNode, domNode, index)
            : typeof reactNode === 'string' || isValidElement(reactNode)
              ? reactNode
              : null;
          if (!tail.has(domNode)) return rendered;
          prose.push(rendered ?? null);
          return null;
        },
      },
      canvasKeys
    );
    // The parser leaves a single child unkeyed; keep it scalar rather than making a list.
    const children = prose.length > 1 ? prose : (prose[0] ?? null);
    return [native, children, start === 0 && prose.some((part) => part != null)];
  }, [
    parsedDom,
    customBody,
    highlightRegex,
    htmlReactParserOptions,
    sanitizeOptions,
    canvasKeys,
    decorate,
    linkifyOpts,
  ]);

  const [plainContent, plainProse] = useMemo((): [ReactNode, ReactNode] => {
    if (customContent !== undefined || body === '') return [undefined, null];
    const plain = renderTextWithLatex(body, {
      linkify: true,
      linkifyOpts,
      highlightRegex,
      roomMention: highlightRoomMention,
      noninteractive,
    });
    return decorate && !highlightRoomMention && isPlainAnswerProse(body, linkifyOpts)
      ? [null, plain]
      : [plain, null];
  }, [
    body,
    customContent,
    decorate,
    highlightRegex,
    linkifyOpts,
    highlightRoomMention,
    noninteractive,
  ]);

  if (body === '' && customContent === undefined) return <MessageEmptyContent />;
  const content = customContent ?? plainContent;
  const canReplaceWholeAnswer =
    answerDecoration?.canReplaceWholeAnswer !== false && (wholeProse || plainProse != null);
  return (
    <FootnoteScopeProvider>
      <LinkFaviconContext value={linkFavicons}>
        <InlineMediaContext value={inlineMedia}>
          {content}
          {answerDecoration && (
            <DecoratedAnswer {...answerDecoration} canReplaceWholeAnswer={canReplaceWholeAnswer}>
              {answerProse ?? plainProse}
            </DecoratedAnswer>
          )}
        </InlineMediaContext>
      </LinkFaviconContext>
    </FootnoteScopeProvider>
  );
});
