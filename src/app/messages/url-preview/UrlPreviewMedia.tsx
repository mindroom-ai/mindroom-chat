import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon, IconButton, Icons, Spinner, Text } from 'folds';
import { useAvatarImage } from '../../avatars/useAvatarImage';
import { downloadCachedAttachment } from '../../event-store/cache/attachmentRepository';
import { getBlobSafeMimeType } from '../../lib/mimeTypes';
import { mxcUrlToHttp } from '../../matrix/mediaUrl';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useMediaAuthentication } from '../../matrix/hooks/useMediaAuthentication';
import { revealDirectionControls } from '../../ui/directional';
import { ImageOverlay } from '../content/ImageOverlay';
import type { PreviewMedia } from './normalizePreview';
import { external } from './UrlPreview';
import * as css from './UrlPreviewCard.css';

const sizes = { hero: [960, 540], tile: [640, 480], square: [256, 256], avatar: [96, 96] } as const;
type Size = keyof typeof sizes;

export function usePreviewPicture(mxc: string | undefined, size: Size) {
  const mx = useMatrixClient();
  const authenticated = useMediaAuthentication();
  const [width, height] = sizes[size];
  return useAvatarImage(
    mxc
      ? (mxcUrlToHttp(
          mx,
          mxc,
          authenticated,
          width,
          height,
          size === 'avatar' ? 'crop' : 'scale',
          false
        ) ?? undefined)
      : undefined
  );
}

export function PreviewPicture({
  mxc,
  size,
  alt = '',
}: {
  mxc?: string;
  size: Size;
  alt?: string;
}) {
  const { imageSrc, onImageError } = usePreviewPicture(mxc, size);
  return imageSrc ? (
    <img
      className={css.Picture}
      src={imageSrc}
      alt={revealDirectionControls(alt)}
      onError={onImageError}
    />
  ) : null;
}

function FullImage({ mxc, alt, close }: { mxc: string; alt: string; close: () => void }) {
  const mx = useMatrixClient();
  const authenticated = useMediaAuthentication();
  const { imageSrc, downloadBlob, loading } = useAvatarImage(
    mxcUrlToHttp(mx, mxc, authenticated) ?? undefined
  );
  return (
    <ImageOverlay
      src={imageSrc}
      downloadBlob={downloadBlob}
      alt={alt}
      requestClose={close}
      openWhileLoading={loading}
    />
  );
}

export function PreviewImage({
  mxc,
  alt,
  size,
  className,
  ratio,
}: {
  mxc: string;
  alt?: string;
  size: Size;
  className: string;
  ratio?: number;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const label = alt || t('sharedUi.urlPreview.openImage');
  return (
    <div className={className} style={{ aspectRatio: ratio }}>
      <button
        type="button"
        className={css.Zoom}
        aria-label={revealDirectionControls(label)}
        onClick={() => setOpen(true)}
      >
        <PreviewPicture mxc={mxc} size={size} alt={label} />
      </button>
      {open && <FullImage mxc={mxc} alt={label} close={() => setOpen(false)} />}
    </div>
  );
}

type Player = { embed: string } | { mxc: string; mimeType?: string };
const isEmbed = (player: Player): player is { embed: string } => 'embed' in player;

/** Mount only after a click. The attachment repository authenticates and aborts the download. */
function MxcPlayer({
  mxc,
  mimeType,
  title,
  retry,
}: {
  mxc: string;
  mimeType?: string;
  title: string;
  retry: () => void;
}) {
  const mx = useMatrixClient();
  const [src, setSrc] = useState<string>();
  useEffect(() => {
    let objectUrl: string | undefined;
    const load = new AbortController();
    void downloadCachedAttachment(mx, { mxcUri: mxc, mimeType }, { signal: load.signal })
      .then((blob) => {
        if (load.signal.aborted) return;
        objectUrl = URL.createObjectURL(new Blob([blob], { type: getBlobSafeMimeType(blob.type) }));
        setSrc(objectUrl);
      })
      .catch(() => {
        if (!load.signal.aborted) retry();
      });
    return () => {
      load.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [mx, mxc, mimeType, retry]);
  return src ? (
    // Preview metadata has no captions field. The linked page may provide captions.
    // eslint-disable-next-line jsx-a11y/media-has-caption
    <video
      className={css.Player}
      src={src}
      title={title}
      controls
      autoPlay
      playsInline
      onError={retry}
    />
  ) : (
    <Spinner className={css.PlayControl} variant="Secondary" size="400" />
  );
}

export function PreviewPlayer({
  player,
  poster,
  title,
  className,
  small,
}: {
  player: Player;
  poster?: string;
  title: string;
  className: string;
  small?: boolean;
}) {
  const { t } = useTranslation();
  const [status, setStatus] = useState<'ready' | 'playing' | 'error'>('ready');
  const play = status === 'playing';
  const caption = revealDirectionControls(title);
  // Keep the callback stable while the shared attachment download is in flight.
  const [retry] = useState(() => () => setStatus('error'));
  return (
    <div className={className}>
      {play && isEmbed(player) ? (
        <iframe
          className={css.Player}
          src={player.embed}
          title={caption}
          allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
          allowFullScreen
          referrerPolicy="strict-origin-when-cross-origin"
        />
      ) : (
        <>
          <PreviewPicture mxc={poster} size={small ? 'tile' : 'hero'} />
          {play && !isEmbed(player) ? (
            <MxcPlayer {...player} title={caption} retry={retry} />
          ) : (
            <IconButton
              className={css.PlayControl}
              variant="Secondary"
              outlined
              size={small ? '400' : '500'}
              radii="Pill"
              aria-label={t(
                status === 'error' ? 'sharedUi.videoContent.retry' : 'sharedUi.urlPreview.play'
              )}
              onClick={() => setStatus('playing')}
            >
              <Icon size="300" src={Icons.Play} filled />
            </IconButton>
          )}
          {isEmbed(player) && (
            <Text size="B300" className={css.PlayBadge}>
              YouTube
            </Text>
          )}
        </>
      )}
    </div>
  );
}

export function CompactYouTube({ url, poster }: { url: string; poster?: string }) {
  const { t } = useTranslation();
  return (
    <a
      href={url}
      {...external}
      className={css.Square}
      aria-label={t('sharedUi.urlPreview.openYouTube')}
    >
      <PreviewPicture mxc={poster} size="square" />
      <Icon className={css.PlayBadge} size="200" src={Icons.Play} filled />
    </a>
  );
}

export function PostMedia({ media, title }: { media: PreviewMedia[]; title: string }) {
  const tiles = media.map(({ kind, url, thumbnail, width, height, alt, mimeType }, index) => {
    const single = media.length === 1;
    const className = single
      ? `${css.Media} ${css.Single}`
      : `${css.Tile} ${media.length === 3 && index === 0 ? css.TallTile : ''}`;
    return kind === 'image' ? (
      <PreviewImage
        key={url + index}
        mxc={url}
        alt={alt}
        size={single ? 'hero' : 'tile'}
        className={className}
        ratio={single && width && height ? Math.min(2.4, Math.max(1, width / height)) : undefined}
      />
    ) : (
      <PreviewPlayer
        key={url + index}
        player={{ mxc: url, mimeType }}
        poster={thumbnail}
        title={alt || title}
        className={className}
        small={!single}
      />
    );
  });
  const count = media.length;
  return count === 2 || count === 3 || count === 4 ? (
    <div className={css.Grid({ count })}>{tiles}</div>
  ) : (
    tiles
  );
}
