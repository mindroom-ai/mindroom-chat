import { CSSProperties, RefObject, useEffect, useState } from 'react';
import classNames from 'classnames';
import { Icon, Icons } from 'folds';
import { IconButton } from './glass/GlassPrimitives';
import * as css from './ScrollTopContainer.css';

type ScrollTopContainerProps = {
  /** The scrolling element to watch. */
  scrollRef: RefObject<HTMLElement | null>;
  /** Shown once the content is scrolled down by more than this many pixels. */
  threshold?: number;
  className?: string;
  style?: CSSProperties;
  label: string;
};

/**
 * Shows a floating "scroll to top" button over the scrolling
 * content, while that content is scrolled away from its start.
 */
export function ScrollTopContainer({
  scrollRef,
  threshold = 200,
  className,
  style,
  label,
}: ScrollTopContainerProps) {
  const [scrolledAway, setScrolledAway] = useState(false);

  useEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll) return undefined;
    const update = () => setScrolledAway(scroll.scrollTop > threshold);
    update();
    scroll.addEventListener('scroll', update, { passive: true });
    return () => scroll.removeEventListener('scroll', update);
  }, [scrollRef, threshold]);

  if (!scrolledAway) return null;
  return (
    <div className={classNames(css.ScrollTopContainer, className)} style={style}>
      <IconButton
        size="300"
        radii="Pill"
        variant="Surface"
        fill="Soft"
        outlined
        aria-label={label}
        onClick={() => scrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' })}
      >
        <Icon size="200" src={Icons.ChevronTop} />
      </IconButton>
    </div>
  );
}
