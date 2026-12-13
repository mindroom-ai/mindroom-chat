import { useTranslation } from 'react-i18next';
import { useRef, type ReactNode } from 'react';
import { Button, Icon, Icons, Text } from 'folds';
import { Chip } from '../../ui/glass/GlassPrimitives';
import { usePanelFrame } from '../../ui/panels/panelFrameContext';
import { RoomDialogFrame, RoomDialogOverlay } from '../../ui/RoomDialogOverlay';
import type { Crumb } from './useRoomFiles';
import * as css from './RoomFiles.css';

export function FileTabs<T extends string>({
  id,
  label,
  choices,
  getLabel,
  value,
  setValue,
}: {
  id: string;
  label: string;
  choices: readonly T[];
  getLabel: (choice: T) => string;
  value: T;
  setValue: (value: T) => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  return (
    <div ref={list} role="tablist" aria-label={label} className={css.row}>
      {choices.map((choice, index) => (
        <Chip
          type="button"
          key={choice}
          id={`${id}-${index}`}
          role="tab"
          aria-selected={value === choice}
          aria-controls={`${id}-panel`}
          tabIndex={value === choice ? 0 : -1}
          variant={value === choice ? 'Primary' : 'Secondary'}
          onClick={() => setValue(choice)}
          onKeyDown={(event) => {
            const delta = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
            const rtl = getComputedStyle(event.currentTarget).direction === 'rtl';
            const next =
              event.key === 'Home'
                ? 0
                : event.key === 'End'
                  ? choices.length - 1
                  : delta
                    ? (index + delta * (rtl ? -1 : 1) + choices.length) % choices.length
                    : -1;
            const nextChoice = choices[next];
            if (nextChoice === undefined) return;
            event.preventDefault();
            setValue(nextChoice);
            list.current?.querySelectorAll('button')[next]?.focus();
          }}
        >
          <Text size="B300">{getLabel(choice)}</Text>
        </Chip>
      ))}
    </div>
  );
}

export function Breadcrumbs({
  crumbs,
  goTo,
}: {
  crumbs: readonly Crumb[];
  goTo: (depth: number) => void;
}) {
  const { t } = useTranslation();
  return (
    <nav className={css.row} aria-label={t('featureUi.roomFiles.breadcrumb')}>
      <Chip
        type="button"
        aria-current={crumbs.length ? undefined : 'location'}
        onClick={() => goTo(0)}
      >
        {t('featureUi.roomFiles.root')}
      </Chip>
      {crumbs.map((crumb, index) => (
        <span className={css.row} key={crumb.entry_id}>
          <Icon src={Icons.ChevronRight} size="100" data-directional />
          <Chip
            type="button"
            aria-current={index + 1 === crumbs.length ? 'location' : undefined}
            onClick={() => goTo(index + 1)}
          >
            {crumb.name}
          </Chip>
        </span>
      ))}
    </nav>
  );
}

export function RetryAlert({ message, onRetry }: { message: string; onRetry: () => void }) {
  const { t } = useTranslation();
  return (
    <div className={css.row}>
      <Text role="alert" size="T300">
        {message}
      </Text>
      <Chip type="button" onClick={onRetry}>
        {t('featureUi.roomFiles.retry')}
      </Chip>
    </div>
  );
}

export function PageMore({
  busy,
  error,
  next,
  more,
}: {
  busy: boolean;
  error?: unknown;
  next: string | null;
  more: () => void;
}) {
  const { t } = useTranslation();
  if (busy)
    return (
      <Text role="status" size="T300">
        {t('featureUi.roomFiles.loadingItems')}
      </Text>
    );
  if (error) return <RetryAlert message={t('featureUi.roomFiles.loadError')} onRetry={more} />;
  return next !== null ? (
    <Chip type="button" onClick={more}>
      {t('featureUi.roomFiles.more')}
    </Chip>
  ) : null;
}

export function FileDialog({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  // The frame hides the panel, not its portaled dialogs. Keep the caller's pending recovery.
  if (usePanelFrame()?.layout === 'folded') return null;
  return (
    <RoomDialogOverlay onClose={onClose}>
      <RoomDialogFrame
        icon={Icons.File}
        title={title}
        closeLabel={t('featureUi.roomFiles.closeDialog')}
        onClose={onClose}
      >
        {children}
      </RoomDialogFrame>
    </RoomDialogOverlay>
  );
}

export function ConfirmButtons({
  label,
  disabled,
  onClose,
  destructive,
}: {
  label: string;
  disabled?: boolean;
  onClose: () => void;
  destructive?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div className={css.row}>
      <Button type="button" variant="Secondary" fill="None" onClick={onClose}>
        {t('featureUi.roomFiles.cancel')}
      </Button>
      <Button type="submit" variant={destructive ? 'Critical' : 'Primary'} disabled={disabled}>
        {label}
      </Button>
    </div>
  );
}
