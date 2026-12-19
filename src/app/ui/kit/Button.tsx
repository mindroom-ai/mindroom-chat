import type { ComponentPropsWithRef, ReactNode } from 'react';
import type { RecipeVariants } from '@vanilla-extract/recipes';
import classNames from 'classnames';
import { Button as kitButton, ButtonFace } from './Button.css';

export type KitButtonProps = Omit<ComponentPropsWithRef<'button'>, 'color'> &
  RecipeVariants<typeof kitButton> & { before?: ReactNode; after?: ReactNode };

export function KitButton({
  tone = 'neutral',
  size = 'md',
  pill = false,
  fullWidth = false,
  fill = tone === 'primary' ? 'Solid' : 'Soft',
  type = 'button',
  className,
  before,
  after,
  children,
  ...props
}: KitButtonProps) {
  return (
    // eslint-disable-next-line mindroom/no-raw-button -- The shared Button root provides native form and ref semantics behind the painted face.
    <button
      {...props}
      type={type}
      className={classNames(kitButton({ tone, size, fill, pill, fullWidth }), className)}
    >
      <span className={ButtonFace}>
        {before}
        {children}
        {after}
      </span>
    </button>
  );
}
