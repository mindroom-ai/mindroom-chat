import { useContext, useEffect, useState } from 'react';
import { AttachmentByteLimitError } from '../../event-store/cache/attachmentRepository';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { revokeBlobUrl } from '../../lib/hooks/useBlobUrlCleanup';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
import { AttachmentCopyLinkButton, hasAttachmentLink } from '../MessageCopyLinkItem';
import { FileDownloadButton } from './FileHeader';
import { ImageOverlay } from './ImageOverlay';
import { ImageSlidesContext, type ImageSlide } from './imageSlides';
import { HeicDecodeError, loadImageOriginal } from './imageOriginal';

type ImageGalleryProps = {
  /** The picture the viewer opens on. */
  slide: ImageSlide;
  requestClose: () => void;
};

/** A slide's loaded original, for the slide `key` names. */
type Original = { key: string; src?: string; downloadBlob?: Blob; failed?: 'preview' | 'limit' };

/** What a slide's original is loaded from: its event's revision and its file. */
const slideKey = ({ eventId, owner, url, encInfo }: ImageSlide): string =>
  [eventId, owner?.revisionTs ?? '', owner?.revisionId ?? '', url, encInfo?.iv ?? ''].join('|');

/**
 * One open image viewer, paging through the conversation's pictures (`ImageSlidesContext`) from
 * the one clicked; outside a conversation, or when that picture is not among its pictures, it
 * shows that one alone. It reads them when it opens and on each step, not on each timeline
 * update, so its counter can lag until the next step. It loads the shown picture's original and
 * lets go of the one before; a failed load or decode offers Retry in place. A step that finds the
 * shown picture gone from the conversation (redacted) closes the viewer.
 */
export function ImageGallery({ slide: origin, requestClose }: ImageGalleryProps) {
  const mx = useMatrixClient();
  const getSlides = useContext(ImageSlidesContext);
  const [currentId, setCurrentId] = useState(origin.eventId);
  const [attempt, setAttempt] = useState(0);
  const [original, setOriginal] = useState<Original>();

  // Joined when the opening picture was among the conversation's: from then on the viewer pages
  // the conversation's pictures, whichever of them remain.
  const [view, setView] = useState(() => {
    const listed = getSlides?.() ?? [];
    const joined = listed.some((slide) => slide.eventId === origin.eventId);
    return { joined, slides: joined ? listed : [origin] };
  });
  const { slides } = view;
  const index = slides.findIndex((slide) => slide.eventId === currentId);
  const current = slides[index];

  const requestCloseRef = useLatestRef(requestClose);
  const gone = !current;
  useEffect(() => {
    if (gone) requestCloseRef.current();
  }, [gone, requestCloseRef]);

  const key = current ? slideKey(current) : '';
  const currentRef = useLatestRef(current);
  useEffect(() => {
    const target = currentRef.current;
    if (!target) return undefined;
    const controller = new AbortController();
    let live = true;
    let objectUrl: string | undefined;
    loadImageOriginal(mx, { ...target, signal: controller.signal }).then(
      ({ src, downloadBlob }) => {
        if (!live) {
          revokeBlobUrl(src);
          return;
        }
        objectUrl = src;
        setOriginal({ key, src, downloadBlob });
      },
      (error: unknown) => {
        if (!live) return;
        const downloadBlob = error instanceof HeicDecodeError ? error.originalBlob : undefined;
        setOriginal({
          key,
          downloadBlob,
          failed: error instanceof AttachmentByteLimitError ? 'limit' : 'preview',
        });
      }
    );
    return () => {
      live = false;
      controller.abort();
      if (objectUrl) revokeBlobUrl(objectUrl);
      // Coming back to this picture loads it again rather than show the revoked URL.
      setOriginal(undefined);
    };
  }, [mx, key, attempt, currentRef]);

  if (!current) return null;
  const shown = original?.key === key ? original : undefined;

  const step = (delta: -1 | 1) => {
    if (!view.joined) return;
    const fresh = getSlides?.() ?? [];
    setView({ joined: true, slides: fresh });
    const at = fresh.findIndex((slide) => slide.eventId === currentId);
    // A shown picture that is gone closes the viewer (the effect above); at an end nothing moves.
    const next = at < 0 ? undefined : fresh[at + delta];
    if (next) setCurrentId(next.eventId);
  };
  const retry = () => setAttempt((count) => count + 1);
  const failDecode = () =>
    setOriginal({ key, downloadBlob: shown?.downloadBlob, failed: 'preview' });
  // Over-budget previews have no blob. Only an explicit Download fetches the uncapped original.
  const downloadFile = shown?.failed === 'limit';
  const { body, owner, url, mimeType, encInfo } = current;
  const copyLink = hasAttachmentLink(owner);

  return (
    <ImageOverlay
      openWhileLoading
      src={shown?.src}
      downloadBlob={shown?.downloadBlob}
      allowDownload={!downloadFile}
      alt={body}
      headerActions={
        (copyLink || downloadFile) && (
          <>
            {copyLink && <AttachmentCopyLinkButton owner={owner} name={body} />}
            {downloadFile && (
              <FileDownloadButton
                key={key}
                filename={body}
                url={url}
                mimeType={mimeType}
                encInfo={encInfo}
                owner={owner}
              />
            )}
          </>
        )
      }
      requestClose={requestClose}
      onRetry={shown?.failed ? retry : undefined}
      onImageError={failDecode}
      position={{ index, count: slides.length }}
      onStep={step}
    />
  );
}
