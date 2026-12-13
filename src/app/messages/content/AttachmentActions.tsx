import { AttachmentCopyLinkButton } from '../MessageCopyLinkItem';
import type { AttachmentSource } from './attachmentDownload';
import { FileDownloadButton } from './FileHeader';

/** The icon pair inside attachment trays and cards; a link alone when there are no file bytes. */
export function AttachmentActions(
  props: Omit<AttachmentSource, 'url'> & { filename: string; url?: string }
) {
  const { filename, owner, url } = props;
  return (
    <>
      <AttachmentCopyLinkButton owner={owner} name={filename} />
      {url && <FileDownloadButton {...props} url={url} />}
    </>
  );
}
