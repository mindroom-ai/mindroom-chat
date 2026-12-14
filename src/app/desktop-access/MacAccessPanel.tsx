import classNames from 'classnames';
import { useRef, type ReactNode } from 'react';
import { Box, Icon, Icons, Spinner, Text } from 'folds';
import { SheetScrollArea } from '../ui/DialogChrome';
import { SheetFooter } from '../ui/DialogChrome.css';
import { KitButton, type KitButtonProps } from '../ui/kit/Button';
import { SectionLabel, SheetActions } from '../ui/kit/PropertyList';
import { useRevealFocusedEditorOnResize } from '../ui/useRevealFocusedEditorOnResize';
import { useDesktopT, type DesktopT } from './desktopAccessHelpers';
import * as css from './desktopAccess.css';

/** Keep the actions in the same scroll flow as the content that explains them. */
export function MacAccessPanel({
  children,
  footer,
  feedback,
  header,
  inlineActions = false,
}: {
  children: ReactNode;
  footer: ReactNode;
  feedback?: ReactNode;
  header?: ReactNode;
  inlineActions?: boolean;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  useRevealFocusedEditorOnResize(scrollRef);
  return (
    <SheetScrollArea scrollRef={scrollRef}>
      {header}
      <div className={classNames(css.PanelContent, header ? css.ManageContent : undefined)}>
        {children}
      </div>
      <Box as="footer" className={SheetFooter} direction="Column" gap="200">
        {inlineActions && feedback}
        <SheetActions layout={inlineActions ? 'inline' : 'stacked'}>
          {!inlineActions && feedback}
          {footer}
        </SheetActions>
      </Box>
    </SheetScrollArea>
  );
}

export function MacAccessButton({
  pending,
  className,
  ...props
}: KitButtonProps & { pending?: boolean }) {
  return (
    <KitButton
      before={pending ? <Spinner size="100" /> : undefined}
      {...props}
      className={classNames(css.WrapAction, className)}
    />
  );
}

export function VerificationCode({ code, testId }: { code: string; testId: string }) {
  const dt = useDesktopT();
  return (
    <Box direction="Column" gap="100" alignItems="Center">
      <SectionLabel>{dt('featureUi.desktopAccess.sas.label', 'Verification code')}</SectionLabel>
      <code className={css.VerificationDigits} dir="ltr" data-testid={testId}>
        {code}
      </code>
    </Box>
  );
}

export function MacAccessNotice({
  children,
  tone = 'warning',
  alert = true,
}: {
  children: ReactNode;
  tone?: 'warning' | 'success' | 'critical';
  alert?: boolean;
}) {
  return (
    <div className={css.Notice[tone]} role={alert ? 'alert' : undefined}>
      <Icon size="100" src={tone === 'success' ? Icons.Check : Icons.Warning} aria-hidden />
      <Text size="T300">{children}</Text>
    </div>
  );
}

export function MacAccessProgress({ children }: { children: ReactNode }) {
  return (
    children && (
      <Box alignItems="Center" gap="200" role="status">
        <Spinner size="100" />
        <Text size="T200" priority="300">
          {children}
        </Text>
      </Box>
    )
  );
}

export const waitingForPermissions = (dt: DesktopT, shellReady: boolean) =>
  shellReady
    ? dt(
        'featureUi.desktopAccess.banner.shellReadyWaitingPermissions',
        'Shell ready - Waiting for macOS screen & input permissions'
      )
    : dt(
        'featureUi.desktopAccess.banner.waitingPermissions',
        'Waiting for macOS screen & input permissions'
      );
