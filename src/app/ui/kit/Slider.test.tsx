// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Slider } from './Slider';

afterEach(cleanup);

it('keeps native range semantics, keyboard focus and numeric changes on the input', () => {
  const onChange = vi.fn();
  render(
    <Slider min={0} max={200} step={5} value={100} aria-label="Blur" onValueChange={onChange} />
  );
  const slider = screen.getByRole<HTMLInputElement>('slider', { name: 'Blur' });
  expect([slider.type, slider.min, slider.max, slider.step]).toEqual(['range', '0', '200', '5']);
  slider.focus();
  expect(document.activeElement).toBe(slider);
  fireEvent.change(slider, { target: { value: '0' } });
  expect(onChange).toHaveBeenCalledWith(0);
});
