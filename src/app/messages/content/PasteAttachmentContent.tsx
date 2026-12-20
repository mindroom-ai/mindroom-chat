import { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { Box, Text } from 'folds';
import classNames from 'classnames';
import type { EventAttachmentOwner } from '../../matrix/protocol/eventAttachments';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { DownloadFile, OpenButton } from './FileContent';
import type { AttachmentSource } from './attachmentDownload';
import { getFileLanguageName } from './fileTextPreview';
import { inlineTextAttachmentKey, useInlineTextAttachment } from './useInlineTextAttachment';
import { AttachmentCopyLink, hasAttachmentLink } from '../MessageCopyLinkItem';
import { bytesToSize } from '../../lib/common';
import { FALLBACK_MIMETYPE } from '../../lib/mimeTypes';
import * as css from './PasteAttachmentContent.css';
import type { PasteAttachmentFile } from '../../matrix/protocol/pasteAttachmentMarker';
import { useAppLanguageCode } from '../../i18n/useAppLanguageCode';
import { useGlassHighlight } from '../../ui/glass/liquid/useLiquidGlass';

type PasteAttachmentContentProps = {
  owner?: EventAttachmentOwner;
  attachment: PasteAttachmentFile;
  outlined?: boolean;
};

const getPasteAttachmentDetail = (
  { chars, size }: Pick<PasteAttachmentFile, 'chars' | 'size'>,
  t: TFunction,
  locale: string
): string | undefined => {
  if (typeof chars === 'number') {
    return t('mindroomUi.messages.mindroomPasteAttachmentContent.characterCount', {
      count: chars,
      formattedCount: chars.toLocaleString(locale),
    });
  }
  if (typeof size === 'number') {
    return bytesToSize(size);
  }
  return undefined;
};

function OpenPasteFile({
  client,
  name,
  size,
  ...source
}: AttachmentSource & { client: ReturnType<typeof useMatrixClient>; name: string; size?: number }) {
  const { t } = useTranslation();
  const opener = useRef<HTMLButtonElement>(null);
  const media = useInlineTextAttachment({
    client,
    ...source,
    size,
    autoPreview: false,
    // Pasted text is UTF-8, even when it contains NULs.
    decodeText: (bytes) => new TextDecoder().decode(bytes),
  });
  return (
    <>
      {media.renderViewer(name, getFileLanguageName(name, source.mimeType))}
      <OpenButton
        body={name}
        status={media.request ? 'loading' : media.failed ? 'error' : 'idle'}
        defaultText={t('mindroomUi.messages.mindroomPasteAttachmentContent.open')}
        errorButtonText={t('mindroomUi.messages.mindroomPasteAttachmentContent.retry')}
        buttonSize="md"
        buttonRef={opener}
        onOpen={() => media.open('full', opener)}
      />
    </>
  );
}

export function PasteAttachmentContent({
  owner,
  attachment,
  outlined,
}: PasteAttachmentContentProps) {
  const glassRef = useGlassHighlight<HTMLDivElement>();
  const { t } = useTranslation();
  const language = useAppLanguageCode();
  const client = useMatrixClient();
  const { encryptedFile, fileName, mimeType = FALLBACK_MIMETYPE, mxcUri, size } = attachment;
  const detail = getPasteAttachmentDetail(attachment, t, language);
  const fileInfo = {
    mimetype: mimeType,
    ...(typeof size === 'number' ? { size } : {}),
  };

  return (
    <Box ref={glassRef} className={classNames(css.Card, outlined && css.Outlined)}>
      <Box className={css.Header}>
        <Text className={css.Title} size="T300">
          {t('mindroomUi.messages.mindroomPasteAttachmentContent.pastedText')}
        </Text>
        {detail && (
          <Text className={css.Meta} size="B300" truncate>
            {detail}
          </Text>
        )}
      </Box>
      <Box className={css.Details}>
        <Text className={css.FileName} title={fileName} size="B300" truncate>
          {fileName}
        </Text>
        <Box className={css.Actions} data-file-actions="">
          <OpenPasteFile
            key={inlineTextAttachmentKey(client, mxcUri, mimeType, encryptedFile)}
            client={client}
            owner={owner}
            name={fileName}
            mimeType={mimeType}
            url={mxcUri}
            encInfo={encryptedFile}
            size={size}
          />
          {hasAttachmentLink(owner) && <AttachmentCopyLink owner={owner} name={fileName} />}
          <DownloadFile
            owner={owner}
            body={fileName}
            mimeType={mimeType}
            url={mxcUri}
            encInfo={encryptedFile}
            info={fileInfo}
            buttonText={t('mindroomUi.messages.mindroomPasteAttachmentContent.download')}
            errorButtonText={t('mindroomUi.messages.mindroomPasteAttachmentContent.retry')}
            buttonSize="md"
          />
        </Box>
      </Box>
    </Box>
  );
}
