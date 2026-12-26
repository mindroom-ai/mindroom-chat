import { type KeyboardEvent, type MouseEventHandler, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Text } from 'folds';
import { externalOpenProps } from '../lib/nativeShell';
import { ActionDialog } from '../ui/ActionDialog';
import { KitButton } from '../ui/kit/Button';
import { SheetActions } from '../ui/kit/PropertyList';
import { displayAddress } from './linkDestination';

// The dialog renders in a portal, but React passes its events up through the link's ancestors,
// such as a thread card that opens its thread on a click; they stop at the dialog.
const stop = (evt: SyntheticEvent) => evt.stopPropagation();
const stopKey = (evt: KeyboardEvent) => {
  // The modal's focus trap handles Escape at the document and stops it there.
  if (evt.key !== 'Escape') stop(evt);
};

export function ExternalLinkDialog({
  href,
  mismatch = false,
  inApp = false,
  onCopy,
  onOpen,
  onClose,
}: {
  href: string;
  mismatch?: boolean;
  inApp?: boolean;
  onCopy?: () => void;
  onOpen: MouseEventHandler<HTMLButtonElement>;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  return (
    <span onClick={stop} onKeyDown={stopKey} role="presentation">
      <ActionDialog
        label={t(
          inApp && !mismatch
            ? 'featureUi.destinations.openLink'
            : 'mindroomUi.messages.linkCheck.title'
        )}
        onClose={onClose}
        busy={false}
      >
        {mismatch && <Text size="T300">{t('mindroomUi.messages.linkCheck.description')}</Text>}
        <Text
          as="p"
          size="T300"
          dir="ltr"
          style={{ overflowWrap: 'anywhere', fontFamily: 'var(--font-mono)', marginBlock: 0 }}
        >
          {displayAddress(href)}
        </Text>
        <SheetActions layout="stacked">
          <KitButton tone="primary" {...(inApp ? {} : externalOpenProps(href))} onClick={onOpen}>
            {t('mindroomUi.messages.linkCheck.open')}
          </KitButton>
          {onCopy && (
            <KitButton tone="neutral" onClick={onCopy}>
              {t('mindroomUi.messages.messageCopyActions.copyLink')}
            </KitButton>
          )}
          <KitButton tone="neutral" onClick={onClose}>
            {t('threadActions.cancel')}
          </KitButton>
        </SheetActions>
      </ActionDialog>
    </span>
  );
}
