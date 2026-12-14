import { IconCheck, IconCircle } from '@tabler/icons-react';
import { documentIsRightToLeft } from '../ui/directional';
import { MacAccessButton } from './MacAccessPanel';
import * as css from './desktopAccess.css';

/** Mutually exclusive choices, with one tab stop and wrapping labels. */
export function MacAccessChoices<V extends string>({
  label,
  value,
  options,
  disabled,
  onChange,
}: {
  label: string;
  value: V;
  options: readonly { value: V; label: string }[];
  disabled?: boolean;
  onChange: (value: V) => void;
}) {
  return (
    <div className={css.OptionGrid} role="radiogroup" aria-label={label}>
      {options.map((option, index) => {
        const selected = option.value === value;
        const Marker = selected ? IconCheck : IconCircle;
        return (
          <MacAccessButton
            key={option.value}
            role="radio"
            aria-checked={selected}
            tabIndex={selected ? 0 : -1}
            fill={selected ? 'Soft' : 'None'}
            tone={selected ? 'primary' : 'neutral'}
            className={css.Choice}
            before={<Marker size={14} aria-hidden />}
            disabled={disabled}
            onClick={() => onChange(option.value)}
            onKeyDown={(event) => {
              const rtl = documentIsRightToLeft();
              const { key, currentTarget } = event;
              const next = key === 'ArrowDown' || key === (rtl ? 'ArrowLeft' : 'ArrowRight');
              const previous = key === 'ArrowUp' || key === (rtl ? 'ArrowRight' : 'ArrowLeft');
              if (!next && !previous) return;
              event.preventDefault();
              const target =
                currentTarget.parentElement?.children[
                  (index + (next ? 1 : options.length - 1)) % options.length
                ];
              if (target instanceof HTMLButtonElement) {
                target.focus();
                target.click();
              }
            }}
          >
            {option.label}
          </MacAccessButton>
        );
      })}
    </div>
  );
}
