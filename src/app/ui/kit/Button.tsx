import type { ComponentPropsWithRef, ReactNode } from 'react';
import classNames from 'classnames';
import * as css from './Button.css';

export type KitButtonProps = Omit<ComponentPropsWithRef<'button'>, 'color'> & {
  tone?: 'neutral' | 'primary' | 'critical';
  size?: 'sm' | 'md';
  fill?: 'Solid' | 'Soft' | 'None';
  before?: ReactNode;
  after?: ReactNode;
};

export function KitButton({
  tone = 'neutral',
  size = 'md',
  fill = tone === 'primary' ? 'Solid' : 'Soft',
  type = 'button',
  className,
  before,
  after,
  children,
  ...props
}: KitButtonProps) {
  return (
    <button
      {...props}
      type={type}
      className={classNames(css.Button({ tone, size, fill }), className)}
    >
      {before}
      {children}
      {after}
    </button>
  );
}
