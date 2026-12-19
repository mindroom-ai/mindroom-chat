import type { Ref } from 'react';
import { Text } from 'folds';
import { KitButton } from '../ui/kit/Button';
import * as css from './roomSchedules.css';

const CONFIRM_BTN = {
  size: 'sm',
  className: css.CancelBarButton,
} as const;

/** Inline destructive confirmation bar shared by scheduled task and room trigger rows. */
export function ConfirmBar({
  id,
  prompt,
  error,
  keepLabel,
  confirmLabel,
  busy = false,
  onKeep,
  onConfirm,
  keepRef,
  ref,
}: {
  id: string;
  prompt: string;
  error?: string;
  keepLabel: string;
  confirmLabel: string;
  busy?: boolean;
  onKeep: () => void;
  onConfirm: () => void;
  keepRef?: Ref<HTMLButtonElement>;
  ref?: Ref<HTMLDivElement>;
}) {
  const promptId = `${id}-q`;
  const disabled = busy || undefined;
  return (
    <div ref={ref} id={id} role="group" aria-labelledby={promptId} className={css.CancelBar}>
      <Text id={promptId} size="T200">
        {prompt}
      </Text>
      {error && (
        <Text size="T200" role="alert" className={css.CancelError}>
          {error}
        </Text>
      )}
      <div className={css.CancelBarActions}>
        <KitButton
          ref={keepRef}
          {...CONFIRM_BTN}
          aria-describedby={promptId}
          aria-disabled={disabled}
          onClick={onKeep}
        >
          {keepLabel}
        </KitButton>
        <KitButton
          {...CONFIRM_BTN}
          tone="critical"
          fill="Solid"
          aria-disabled={disabled}
          onClick={onConfirm}
        >
          {confirmLabel}
        </KitButton>
      </div>
    </div>
  );
}
