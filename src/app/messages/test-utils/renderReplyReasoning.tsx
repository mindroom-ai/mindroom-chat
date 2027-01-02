import type { HTMLReactParserOptions } from 'html-react-parser';
import type { ReactNode } from 'react';
import { sanitizeCustomHtml } from '../../rich-text/sanitize';
import { ReplyReasoning } from '../agent-run/Reasoning';
import { parseRenderedHtml } from '../agent-run/replyDomNodes';

export const renderReplyReasoning = (
  content: Record<string, unknown>,
  body: ReactNode,
  htmlReactParserOptions: HTMLReactParserOptions = {},
  html?: string
) => (
  <ReplyReasoning
    content={content}
    html={html}
    parsedDom={
      html ? parseRenderedHtml(sanitizeCustomHtml(html), htmlReactParserOptions) : undefined
    }
    htmlReactParserOptions={htmlReactParserOptions}
  >
    {(wrapBody) => wrapBody(body)}
  </ReplyReasoning>
);
