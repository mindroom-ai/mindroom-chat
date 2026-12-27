import React, { type JSX } from 'react';
import classNames from 'classnames';
import {
  type DOMNode,
  HTMLReactParserOptions,
  attributesToProps,
  domToReact,
} from 'html-react-parser';
import { ChildNode } from 'domhandler';
import Linkify from 'linkify-react';
import { Opts as LinkifyOpts } from 'linkifyjs';
import { renderLatexToHtml, tokenizeTextWithLatex, unescapeLatexDelimiters } from './math';
import * as css from './matrixMath.css';

type StyledText = (string | JSX.Element)[];
type StyledTextRenderer = (text: string, highlightRegex?: RegExp) => StyledText;

const formatRawLatex = (latex: string, displayMode: boolean): string =>
  displayMode ? `$$${latex}$$` : `$${latex}$`;

const MatrixMathHtml = ({
  latex,
  displayMode,
  className,
  fallback,
  as = 'span',
}: {
  latex: string;
  displayMode: boolean;
  className: string;
  fallback?: React.ReactNode;
  as?: 'span' | 'div';
}) => {
  const renderedHtml = renderLatexToHtml(latex, displayMode);
  const Tag = as;

  if (renderedHtml === latex) {
    return <Tag className={className}>{fallback ?? formatRawLatex(latex, displayMode)}</Tag>;
  }

  return <Tag className={className} dangerouslySetInnerHTML={{ __html: renderedHtml }} />;
};

export const renderMatrixMathHtmlElement = (
  name: string,
  attribs: Record<string, string>,
  children: ChildNode[],
  opts: HTMLReactParserOptions
): React.ReactElement | undefined => {
  if ((name !== 'span' && name !== 'div') || typeof attribs['data-mx-maths'] !== 'string') {
    return undefined;
  }

  const props = attributesToProps(attribs);
  const latex = attribs['data-mx-maths'];
  const fallback = children.length > 0 ? domToReact(children as DOMNode[], opts) : undefined;

  return (
    <MatrixMathHtml
      as={name === 'div' ? 'div' : 'span'}
      latex={latex}
      displayMode={name === 'div'}
      fallback={fallback}
      className={classNames(name === 'div' ? css.MathBlock : css.MathInline, props.className)}
    />
  );
};

export const renderTextWithMatrixMath = (
  text: string,
  params: {
    linkify?: boolean;
    linkifyOpts?: LinkifyOpts;
    highlightRegex?: RegExp;
    keyPrefix?: string;
    renderStyledText: StyledTextRenderer;
    renderProse?: (
      source: string,
      start: number,
      end: number,
      renderText: (text: string) => StyledText
    ) => StyledText;
  }
): React.ReactNode => {
  const linkifyOpts =
    params.renderProse && params.linkify !== false
      ? { ...params.linkifyOpts, ignoreTags: [...(params.linkifyOpts?.ignoreTags ?? []), 'a'] }
      : params.linkifyOpts;
  const segments = tokenizeTextWithLatex(text, linkifyOpts);
  const renderProseText = (part: string) =>
    params.renderStyledText(unescapeLatexDelimiters(part), params.highlightRegex);
  const renderProse = (start: number, end: number) =>
    params.renderProse?.(text, start, end, renderProseText) ??
    renderProseText(text.slice(start, end));
  const hasEscapedDelimiters = segments.some(
    (segment) =>
      segment.type === 'text' && unescapeLatexDelimiters(segment.content) !== segment.content
  );
  const hasMath = segments.some((segment) => segment.type === 'math');
  const hasOnlyPlainText = segments.every((segment) => segment.type === 'text');

  if (hasOnlyPlainText && !hasEscapedDelimiters && !hasMath) {
    const jsx = renderProse(0, text.length);
    if (params.linkify === false) return jsx;
    return <Linkify options={linkifyOpts}>{jsx}</Linkify>;
  }

  let offset = 0;
  return segments
    .map((segment, index) => {
      const key = `${params.keyPrefix ?? 'latex'}-${index}`;
      const start = offset;
      offset += segment.type === 'math' ? segment.sourceLength : segment.content.length;

      if (segment.type === 'math') {
        return (
          <MatrixMathHtml
            key={key}
            as="span"
            latex={segment.content}
            displayMode={segment.displayMode}
            className={segment.displayMode ? css.MathBlock : css.MathInline}
          />
        );
      }

      if (segment.content === '') return null;

      const jsx =
        segment.type === 'text'
          ? renderProse(start, offset)
          : params.renderStyledText(segment.content, params.highlightRegex);
      if (params.linkify === false || segment.type === 'verbatim') {
        return <React.Fragment key={key}>{jsx}</React.Fragment>;
      }

      return (
        <Linkify key={key} options={linkifyOpts}>
          {jsx}
        </Linkify>
      );
    })
    .filter((node) => node !== null);
};
