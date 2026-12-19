import type { ComponentPropsWithRef } from 'react';
import classNames from 'classnames';
import * as css from './Choices.css';

export type CheckboxProps = Omit<ComponentPropsWithRef<'input'>, 'type' | 'size' | 'children'> & {
  tone?: 'primary' | 'critical';
  size?: 'sm' | 'md';
};

/** Keep labels, native Space activation, validation and form data on the real checkbox. */
export function Checkbox({ tone = 'primary', size = 'md', className, ...props }: CheckboxProps) {
  return (
    // eslint-disable-next-line no-restricted-syntax -- The native input implements checkbox activation, validation and form values.
    <input
      {...props}
      type="checkbox"
      className={classNames(
        css.Checkbox,
        tone === 'critical' ? css.Critical : css.Primary,
        size === 'sm' && css.CompactCheckbox,
        className
      )}
    />
  );
}
