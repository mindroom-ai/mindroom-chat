import type { ComponentPropsWithRef } from 'react';
import classNames from 'classnames';
import { Icon, Icons } from 'folds';
import { Critical, Primary } from './Choices.css';
import * as css from './Switch.css';

export type SwitchProps = Omit<
  ComponentPropsWithRef<'button'>,
  'aria-checked' | 'children' | 'onChange' | 'onClick' | 'role' | 'type' | 'value'
> & {
  checked: boolean;
  tone?: 'primary' | 'critical';
  onChange?: (checked: boolean) => void;
};

const track = (checked: boolean, tone: SwitchProps['tone'] = 'primary') => (
  <span
    className={classNames(css.SwitchTrack, tone === 'critical' ? Critical : Primary)}
    data-checked={checked}
    aria-hidden="true"
  >
    <span className={css.SwitchThumb} aria-hidden="true">
      {checked && <Icon src={Icons.Check} size="100" className={css.SwitchTick} />}
    </span>
  </span>
);

/** The passive indicator for a menu row that owns its own activation and checked state. */
export function SwitchMark({ checked }: { checked: boolean }) {
  return track(checked);
}

export function Switch({ checked, tone = 'primary', onChange, className, ...props }: SwitchProps) {
  return (
    // eslint-disable-next-line mindroom/no-raw-button -- The switch root owns checkbox-like activation and the in-flow target around its track.
    <button
      {...props}
      type="button"
      role="switch"
      aria-checked={checked}
      className={classNames(css.SwitchControl, className)}
      onClick={() => {
        if (props.disabled || props['aria-disabled'] === true || props['aria-disabled'] === 'true')
          return;
        onChange?.(!checked);
      }}
    >
      {track(checked, tone)}
    </button>
  );
}
