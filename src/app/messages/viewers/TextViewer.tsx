import { useEffect, useMemo, useState, type MouseEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import classNames from 'classnames';
import { Box, Icon, Icons, Text, as } from 'folds';
import { DialogCloseButton } from '../../ui/DialogChrome';
import { Header, IconButton } from '../../ui/glass/GlassPrimitives';
import { PageScroll, type PageScrollViewportProps } from '../../ui/page/PageScroll';
import { copyTextPromiseToClipboard, copyToClipboard } from '../../lib/dom';
import { ownDirectionLine, revealDirectionControls } from '../../ui/directional';
import { MAX_TEXT_HIGHLIGHT_LENGTH } from '../../rich-text/code/codeHighlightLimits';
import { PrismCode } from '../../rich-text/code/ReactPrism';
import { EmbeddedViewer } from './AttachmentViewer.css';
import { CopyMiniIcon } from './CopyMiniIcon';
import * as css from './TextViewer.css';

/** How long the copy button shows its check mark. */
const COPIED_FEEDBACK_MS = 2000;

export { MAX_TEXT_HIGHLIGHT_LENGTH };

const PLAIN_LANGUAGES = new Set(['', 'text', 'plaintext']);

/** The title (file name), the content, and its language (a `language-<langName>` class on the `pre`). */
type TextSource = { name: string; langName: string; text?: string };

type TextViewerProps = TextSource & {
  requestClose: () => void;
  readText?: () => Promise<string>;
  embedded?: boolean;
  headerActions?: ReactNode;
  embeddedControls?: ReactNode;
  subheader?: ReactNode;
  body?: ReactNode;
  /** Disable the outer scrollbar for a body that supplies its own, such as an iframe. */
  scrollable?: boolean;
  contentClassName?: string;
  viewportClassName?: string;
  viewportProps?: PageScrollViewportProps;
};

/**
 * Full-height read-only view of a text source, with copy and close actions. The name
 * and the text show their bidirectional controls as code points (`<U+202E>`), so both read in the
 * order they hold; Copy All copies the text as it is.
 */
export const TextViewer = as<'div', TextViewerProps>(
  (
    {
      className,
      langName,
      name,
      requestClose,
      text,
      readText,
      embedded,
      headerActions,
      embeddedControls,
      subheader,
      body,
      scrollable = true,
      contentClassName,
      viewportClassName,
      viewportProps,
      ...props
    },
    ref
  ) => {
    const { t } = useTranslation();
    const [copied, setCopied] = useState(false);
    const copyLabel = t('sharedUi.textViewer.copyAll');
    const closeLabel = t('sharedUi.textViewer.close');
    const shownName = revealDirectionControls(name);
    const showSource = body === undefined;
    const revealedText = useMemo(
      () => (showSource ? revealDirectionControls(text ?? '') : ''),
      [showSource, text]
    );
    const safeLangName = typeof langName === 'string' ? langName.trim() : '';
    const shouldHighlight =
      !PLAIN_LANGUAGES.has(safeLangName.toLowerCase()) &&
      revealedText.length <= MAX_TEXT_HIGHLIGHT_LENGTH;

    // The check mark clears itself a moment after a successful copy.
    useEffect(() => {
      if (!copied) return undefined;
      const reset = setTimeout(setCopied, COPIED_FEEDBACK_MS, false);
      return () => clearTimeout(reset);
    }, [copied]);

    const copyAll = (event: MouseEvent<HTMLButtonElement>) => {
      const copy =
        text !== undefined
          ? copyToClipboard(text)
          : readText && copyTextPromiseToClipboard(readText(), event.currentTarget);
      void copy?.then(setCopied, () => undefined);
    };
    const rootClassName = classNames(css.TextViewer, embedded && EmbeddedViewer, className);
    const content =
      body !== undefined ? (
        body
      ) : (
        <pre className={classNames(css.TextViewerPre, safeLangName && `language-${safeLangName}`)}>
          {shouldHighlight ? (
            <PrismCode code={revealedText} language={safeLangName} />
          ) : (
            <code>{revealedText}</code>
          )}
        </pre>
      );

    return (
      <Box direction="Column" className={rootClassName} {...props} ref={ref}>
        <Header
          size="400"
          appearance="inherit"
          className={classNames(
            css.TextHeader,
            embeddedControls ? css.EmbeddedControlsHeader : undefined
          )}
        >
          {!embedded && (
            <Text className={css.Title} title={shownName} truncate size="H4" {...ownDirectionLine}>
              {shownName}
            </Text>
          )}
          <div className={css.HeaderActions}>
            {(text !== undefined || readText) && (
              <IconButton
                type="button"
                size="300"
                aria-label={copyLabel}
                title={copyLabel}
                variant={copied ? 'Success' : 'SurfaceVariant'}
                onClick={copyAll}
              >
                {copied ? (
                  <Icon src={Icons.Check} size="200" />
                ) : (
                  <CopyMiniIcon width="1rem" height="1rem" />
                )}
              </IconButton>
            )}
            {headerActions}
            {!embedded && (
              <DialogCloseButton
                className={css.CloseButton}
                label={closeLabel}
                title={closeLabel}
                onClick={requestClose}
              />
            )}
          </div>
          {embeddedControls}
        </Header>
        {subheader}
        {scrollable ? (
          <PageScroll
            className={classNames(css.TextViewerContent, contentClassName)}
            viewportClassName={viewportClassName}
            viewportProps={viewportProps}
          >
            {content}
          </PageScroll>
        ) : (
          <div
            className={classNames(css.TextViewerFixedContent, contentClassName, viewportClassName)}
            {...viewportProps}
          >
            {content}
          </div>
        )}
      </Box>
    );
  }
);
