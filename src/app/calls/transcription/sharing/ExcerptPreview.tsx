import { cloneElement, isValidElement, type AnchorHTMLAttributes, type MouseEvent } from 'react';
import { Text } from 'folds';
import { parseHtml } from '../../../rich-text/parseHtml';
import { needsLongTextSidecar, type ExcerptContent } from './formatExcerpt';
import { shareStrings as s } from './strings';
import * as css from './CallTranscriptShareDialog.css';

const preventNavigation = (event: MouseEvent<HTMLAnchorElement>) => event.preventDefault();

export function ExcerptPreview({ content }: { content: ExcerptContent }) {
  return (
    <>
      <div className={css.Preview} data-call-excerpt-preview="">
        {parseHtml(content.formatted_body, {
          transform: (node) => {
            if (!isValidElement<AnchorHTMLAttributes<HTMLAnchorElement>>(node)) {
              return typeof node === 'string' ? node : null;
            }
            return node.type === 'a'
              ? cloneElement(node, { onClick: preventNavigation, onAuxClick: preventNavigation })
              : node;
          },
        })}
      </div>
      {needsLongTextSidecar(content) && (
        <Text as="p" size="T200">
          {s.sidecar}
        </Text>
      )}
    </>
  );
}
