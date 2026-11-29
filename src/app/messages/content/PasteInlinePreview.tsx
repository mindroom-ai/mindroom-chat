import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon, Icons, Spinner, Text } from 'folds';
import classNames from 'classnames';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { getEventAttachmentOwner } from '../../matrix/protocol/eventAttachments';
import { CodeBlockView } from '../../rich-text/code/CodeBlockView';
import * as code from '../../rich-text/CustomHtml.css';
import { useAppLanguageCode } from '../../i18n/useAppLanguageCode';
import type { PasteAttachmentMatch } from '../pasteAttachments';
import { TextViewer } from '../viewers/TextViewer';
import { FileDownloadButton } from './FileHeader';
import { ViewerOverlay } from './FileContent';
import { inlineTextAttachmentKey, useInlineTextAttachment } from './useInlineTextAttachment';
import * as file from './FileRow.css';
import * as css from './PasteInlinePreview.css';

type Props = { match: PasteAttachmentMatch; chars: number; autoPreview: boolean };

export function PasteInlinePreview(props: Props) {
  const client = useMatrixClient();
  const { mxcUri, mimeType, encryptedFile } = props.match.attachment;
  return (
    <PastePreview
      key={inlineTextAttachmentKey(client, mxcUri, mimeType, encryptedFile)}
      client={client}
      {...props}
    />
  );
}

function PastePreview({
  client,
  match,
  chars,
  autoPreview,
}: Props & { client: ReturnType<typeof useMatrixClient> }) {
  const { t } = useTranslation();
  const locale = useAppLanguageCode();
  const { mxcUri: url, mimeType, size, fileName, encryptedFile: encInfo } = match.attachment;
  const owner = getEventAttachmentOwner(match.event);
  const { text, request, tooLarge, loaded, failed, viewerText, setRequested, setViewerText } =
    useInlineTextAttachment({ client, url, mimeType, size, encInfo, owner, autoPreview });
  const fullView = tooLarge || loaded === 'oversize';
  const closeViewer = () => setViewerText(undefined);
  const format = (count: number) => count.toLocaleString(locale);
  const title = t('mindroomUi.messages.mindroomHtmlBlocks.pastedText');
  const label = (name: 'lineCount' | 'showAllLines', count: number) =>
    t(`mindroomUi.messages.pasteInline.${name}`, { count, formattedCount: format(count) });
  const frame = (actions: ReactNode, body?: ReactNode, lineCount?: number) => (
    <div
      className={classNames(file.FileCard, code.MarginSpaced, css.Preview)}
      data-paste-preview=""
    >
      <div className={code.CodeBlockHeader}>
        <div className={css.Label}>
          <Icon size="100" src={Icons.File} />
          <div className={css.Description}>
            <Text size="T300" as="span">
              {title}
            </Text>
            <Text size="T200" as="span" className={css.Meta}>
              {t('mindroomUi.messages.pasteInline.chars', { formattedCount: format(chars) })}
              {lineCount !== undefined && ` · ${label('lineCount', lineCount)}`}
            </Text>
          </div>
        </div>
        <div className={code.CodeBlockActions} data-code-block-actions="">
          {actions}
        </div>
      </div>
      {body}
    </div>
  );
  const download = (
    <FileDownloadButton
      filename={fileName}
      url={url}
      mimeType={mimeType}
      encInfo={encInfo}
      owner={owner}
    />
  );
  if (text !== undefined && !fullView) {
    return (
      <CodeBlockView
        source={text}
        plainText
        copyLabel={t('mindroomUi.messages.pasteInline.copy')}
        collapsedLines={5}
        longLinesThreshold={5}
        expandedMaxHeight="18.75rem"
        renderLayout={({
          copyAction,
          sourceBody,
          expanded,
          long,
          lineCount,
          toggleExpanded,
          expandButtonRef,
        }) =>
          frame(
            <>
              {copyAction}
              {download}
              {long && (
                <button
                  type="button"
                  className={code.CodeBlockAction}
                  ref={expandButtonRef}
                  aria-label={t(expanded ? 'messageCodeBlock.collapse' : 'messageCodeBlock.expand')}
                  aria-expanded={expanded}
                  onClick={toggleExpanded}
                >
                  <Icon size="100" src={expanded ? Icons.ChevronTop : Icons.ChevronBottom} />
                </button>
              )}
            </>,
            <>
              {sourceBody}
              {long && (
                <button
                  type="button"
                  className={classNames(code.CodeBlockAction, css.Footer)}
                  aria-expanded={expanded}
                  onClick={toggleExpanded}
                >
                  {expanded
                    ? t('mindroomUi.messages.pasteInline.showLess')
                    : label('showAllLines', lineCount)}
                </button>
              )}
            </>,
            lineCount
          )
        }
      />
    );
  }
  return (
    <>
      {frame(
        download,
        request ? (
          <div className={file.FilePreviewLoading} aria-busy="true">
            <Spinner size="100" variant="Secondary" />
          </div>
        ) : loaded !== 'binary' ? (
          <button
            type="button"
            className={classNames(code.CodeBlockAction, css.Footer)}
            onClick={() => {
              if (text !== undefined) setViewerText(text);
              else setRequested(fullView ? 'full' : 'preview');
            }}
          >
            {failed
              ? t('mindroomUi.messages.mindroomPasteAttachmentContent.retry')
              : t(
                  fullView
                    ? 'mindroomUi.messages.mindroomPasteAttachmentContent.open'
                    : 'mindroomUi.messages.pasteInline.loadPreview'
                )}
          </button>
        ) : undefined
      )}
      {viewerText !== undefined && (
        <ViewerOverlay label={fileName} onClose={closeViewer}>
          <TextViewer
            name={fileName}
            langName="text"
            text={viewerText}
            requestClose={closeViewer}
          />
        </ViewerOverlay>
      )}
    </>
  );
}
