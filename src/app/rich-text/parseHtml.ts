import parseHtmlToReact, {
  htmlToDOM as rawHtmlToDOM,
  type DOMNode,
  type HTMLReactParserOptions,
} from 'html-react-parser';

// HTML5 input stream preprocessing normalizes CRLF and lone CR to LF.
// html-dom-parser's browser entry (v5 through v8) replaces `\r` with a placeholder string that is only restored
// in text nodes, which corrupts tags containing `\r` (such as `<a\r\n href=...>`) and multiline
// attributes (such as `data-mx-maths`). Normalize line endings before parsing everywhere.
export const normalizeHtmlLineEndings = (html: string): string => html.replace(/\r\n?/g, '\n');

export const parseHtml = (
  html: string,
  options?: HTMLReactParserOptions
): ReturnType<typeof parseHtmlToReact> => parseHtmlToReact(normalizeHtmlLineEndings(html), options);

export const parseHtmlToDom = (
  html: string,
  options?: Parameters<typeof rawHtmlToDOM>[1]
): DOMNode[] => rawHtmlToDOM(normalizeHtmlLineEndings(html), options);

/** RenderBody uses the plain body when this HTML alternative is absent or empty. */
export const getFormattedMessageBody = (content: Record<string, unknown>): string | undefined =>
  content.format === 'org.matrix.custom.html' &&
  typeof content.formatted_body === 'string' &&
  content.formatted_body.length > 0
    ? content.formatted_body
    : undefined;

/** Reads the inline white-space value without resolving a stylesheet or layout. */
export const inlineWhiteSpace = (style = ''): string =>
  /(?:^|;)\s*white-space\s*:\s*([\w-]+)\s*(?=;|$)/i.exec(style)?.[1]?.toLowerCase() ?? '';
