import { useEffect, useRef, useState, type ImgHTMLAttributes, type ReactNode } from 'react';
import type { AvatarMediaClient } from './avatarMedia';
import { useAvatarImage } from './useAvatarImage';

type AuthenticatedImageProps = ImgHTMLAttributes<HTMLImageElement> & {
  /** Explicit Matrix client for callers rendered outside `MatrixClientProvider`. */
  client?: AvatarMediaClient;
  /** Shown when the image cannot load (or while loading if `showFallbackWhileLoading`). */
  fallback?: ReactNode;
  /** Render `fallback` during the initial fetch too, e.g. to keep an anchor labelled. */
  showFallbackWhileLoading?: boolean;
};

/**
 * An `<img>` whose `src` resolves through `useAvatarImage`, so homeserver media fetches with
 * `Authorization: Bearer` in the renderer when no service worker adds the header.
 */
export function AuthenticatedImage({
  src,
  client,
  alt = '',
  fallback = null,
  showFallbackWhileLoading = false,
  onError,
  className,
  style,
  loading: requestedLoading,
  ...props
}: AuthenticatedImageProps) {
  const sentinelRef = useRef<HTMLSpanElement>(null);
  const [inView, setInView] = useState(false);
  // Native lazy loading cannot defer a renderer fetch, which starts before the <img> exists.
  const deferred =
    !!src && requestedLoading === 'lazy' && !inView && typeof IntersectionObserver === 'function';
  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!deferred || !sentinel) return undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some(({ isIntersecting }) => isIntersecting)) return;
        setInView(true);
        observer.disconnect();
      },
      { rootMargin: '200px' }
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [deferred]);
  const { imageSrc, loading, onImageError } = useAvatarImage(deferred ? undefined : src, client);

  if (deferred) {
    return (
      <span
        ref={sentinelRef}
        className={className}
        style={{ display: 'inline-block', ...style }}
        aria-hidden={showFallbackWhileLoading ? undefined : true}
      >
        {showFallbackWhileLoading ? fallback : null}
      </span>
    );
  }
  if (!imageSrc) return !loading || showFallbackWhileLoading ? fallback : null;
  return (
    <img
      {...props}
      className={className}
      style={style}
      loading={requestedLoading}
      src={imageSrc}
      alt={alt}
      onError={(event) => {
        onImageError();
        onError?.(event);
      }}
    />
  );
}
