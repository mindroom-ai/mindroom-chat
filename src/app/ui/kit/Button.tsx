import { type ComponentProps, type Ref } from 'react';
import { Button, type ContainerColor } from 'folds';
import classNames from 'classnames';
import { TouchControl } from './Fields.css';

const variants = {
  neutral: 'SurfaceVariant',
  primary: 'Primary',
  critical: 'Critical',
} satisfies Record<string, ContainerColor>;

export type KitButtonProps = Omit<
  ComponentProps<typeof Button>,
  'variant' | 'size' | 'radii' | 'as'
> & {
  ref?: Ref<HTMLButtonElement>;
  tone?: keyof typeof variants;
  size?: 'sm' | 'md';
};

export function KitButton({
  tone = 'neutral',
  size = 'md',
  className,
  type = 'button',
  ...props
}: KitButtonProps) {
  return (
    <Button
      {...props}
      type={type}
      variant={variants[tone]}
      size={size === 'sm' ? '300' : '400'}
      radii="300"
      className={classNames(TouchControl, className)}
    />
  );
}
