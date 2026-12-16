import { type ComponentPropsWithRef, type ReactNode } from 'react';
import classNames from 'classnames';
import { Box, Icon, Icons, ProgressBar, Text, percent } from 'folds';
import { FileArtwork, FileName, fileIdentity } from '../../ui/FileIdentity';
import { FileDivider } from '../../ui/FileIdentity.css';
import { KitButton } from '../../ui/kit/Button';
import * as css from './UploadCard.css';

type UploadCardProps = {
  name: string;
  mimeType: string;
  previewUrl?: string;
  after?: ReactNode;
  /** Error or other detail below the file row. */
  bottom?: ReactNode;
  children: ReactNode;
};

/** A row on the upload board or in a pending send. The pane owns the glass. */
export function UploadCard({
  name,
  mimeType,
  previewUrl,
  after,
  bottom,
  children,
}: UploadCardProps) {
  return (
    <div className={classNames(css.UploadCard, FileDivider, previewUrl && css.WithPreview)}>
      <div className={css.Row}>
        {previewUrl ? (
          <img className={css.UploadCardPreview} src={previewUrl} alt="" />
        ) : (
          <FileArtwork kind={fileIdentity(name, mimeType).kind} />
        )}
        <div className={css.Details}>
          <FileName name={name} />
          {children}
        </div>
        {after}
      </div>
      {bottom && <div className={css.Extra}>{bottom}</div>}
    </div>
  );
}

/** The compact progress line for upload and compression. */
export function UploadCardProgress({
  value,
  total,
  label,
  children,
}: {
  value: number;
  total: number;
  label: string;
  children?: ReactNode;
}) {
  // A zero-byte file would otherwise divide by zero.
  const max = Math.max(total, 1);
  return (
    <div className={css.ProgressLine}>
      <ProgressBar
        variant="Secondary"
        size="300"
        className={css.Meter}
        min={0}
        max={max}
        value={value}
        aria-label={label}
      />
      <Text as="span" size="T200">{`${Math.round(percent(0, max, value))}%`}</Text>
      {children && (
        <Text as="span" size="T200" priority="300">
          {children}
        </Text>
      )}
    </div>
  );
}

/** An upload error line under the file row. */
export function UploadCardError({
  children,
  className,
  ref,
  ...props
}: ComponentPropsWithRef<'div'>) {
  return (
    <Box className={classNames(css.UploadCardError, className)} role="alert" {...props} ref={ref}>
      <Icon size="50" src={Icons.Warning} />
      <Text as="span" size="T200">
        {children}
      </Text>
    </Box>
  );
}

export function UploadCardCancel({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <KitButton fill="None" className={css.Remove} aria-label={label} onClick={onClick}>
      <Icon src={Icons.Cross} size="50" aria-hidden />
    </KitButton>
  );
}
