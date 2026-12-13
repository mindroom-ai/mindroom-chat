import { AttachmentCopyLinkButton } from '../MessageCopyLinkItem';
import type { AttachmentSource } from './attachmentDownload';
import { FileDownloadButton } from './FileHeader';

/** The icon pair inside attachment trays and cards; a link alone when there are no file bytes. */
export function AttachmentActions({
  filename,
  owner,
  url,
  mimeType,
  encInfo,
}: Omit<AttachmentSource, 'url'> & { filename: string; url?: string }) {
  return (
    <>
      <AttachmentCopyLinkButton owner={owner} name={filename} />
      {url && (
        <FileDownloadButton
          filename={filename}
          owner={owner}
          url={url}
          mimeType={mimeType}
          encInfo={encInfo}
        />
      )}
    </>
  );
}
