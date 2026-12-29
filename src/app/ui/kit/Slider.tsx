import type { ComponentPropsWithRef } from 'react';
import classNames from 'classnames';
import { Primary } from './Choices.css';
import * as css from './Slider.css';

type SliderProps = Omit<
  ComponentPropsWithRef<'input'>,
  'type' | 'children' | 'size' | 'min' | 'max' | 'value' | 'defaultValue' | 'onChange'
> & {
  min: number;
  max: number;
  value: number;
  detent?: number;
  onValueChange: (value: number) => void;
};

/** A native range input with the Quiet Glass track, preserving keyboard and form semantics. */
export function Slider({
  min,
  max,
  value,
  detent,
  onValueChange,
  className,
  style,
  ...props
}: SliderProps) {
  const fraction = (point: number) => Math.min(1, Math.max(0, (point - min) / (max - min || 1)));
  const inputStyle = {
    ...style,
    [css.progressProperty]: fraction(value),
    // An absent detent lies outside the track.
    [css.detentProperty]: detent === undefined ? -1 : fraction(detent),
  };
  return (
    // eslint-disable-next-line no-restricted-syntax -- Keep the native range's keyboard, pointer and form behavior.
    <input
      {...props}
      type="range"
      className={classNames(css.Slider, Primary, className)}
      min={min}
      max={max}
      value={value}
      style={inputStyle}
      onChange={(event) => onValueChange(event.currentTarget.valueAsNumber)}
    />
  );
}
