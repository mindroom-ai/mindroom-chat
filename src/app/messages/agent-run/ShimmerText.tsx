import { useRef, type ReactNode } from 'react';
import classNames from 'classnames';
import { usePauseAnimationWhenHidden } from '../../lib/hooks/usePauseWhenHidden';
import * as css from './ShimmerText.css';

/**
 * Text that glistens as the thinking placeholder's label does: a gradient under a masked sweep of
 * counter-moving copy, still under reduced motion and forced colours. Hidden by default for
 * callers with a separate accessible label; otherwise only the base text is announced.
 */
export function ShimmerText({
  children,
  className,
  ariaHidden = true,
}: {
  children: ReactNode;
  className?: string;
  ariaHidden?: boolean;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  usePauseAnimationWhenHidden(ref);
  return (
    <span
      ref={ref}
      className={classNames(css.Text, className)}
      aria-hidden={ariaHidden ? 'true' : undefined}
    >
      <span className={css.TextBase}>{children}</span>
      <span className={css.TextSweep} aria-hidden={ariaHidden ? undefined : true}>
        <span className={css.TextCounter}>
          <span className={css.TextHighlight}>{children}</span>
        </span>
      </span>
    </span>
  );
}
