import { useTranslation } from 'react-i18next';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { Icon, Icons, Text } from 'folds';
import { KitButton } from '../ui/kit/Button';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { ToolApprovalData } from '../matrix/protocol/toolApproval';
import { downloadSidecarBlob } from '../event-store/cache/sidecarDownload';
import { useRevealOnOpen } from '../ui/disclosureReveal';
import { ApprovalArgumentFields } from './ApprovalArgumentFields';
import { approvalPreviewArguments, approvalPreviewCaptions } from './approvalLabels';
import { InlineAction } from '../ui/kit/InlineAction';
import * as css from './ApprovalArgumentFields.css';

const PREVIEW_FIELDS = 3;

export function ApprovalArguments({
  approval,
  actions,
}: {
  approval: ToolApprovalData;
  actions?: ReactNode;
}) {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const [open, setOpen] = useState(false);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const armReveal = useRevealOnOpen(open, toggleRef, containerRef);
  const [loaded, setLoaded] = useState<{ sourceKey: string; value: Record<string, unknown> }>();
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  const sourceKey = JSON.stringify(approval.argumentSource);
  const complete =
    approval.fullArguments ?? (loaded?.sourceKey === sourceKey ? loaded.value : undefined);
  useEffect(() => {
    let active = true;
    // Parsing replaces objects on every room update; attachment identity stays fixed.
    const source = JSON.parse(sourceKey) as ToolApprovalData['argumentSource'];
    if (!open || complete || !source) return undefined;
    setError(false);
    void downloadSidecarBlob(mx, source)
      .then(async (blob) => {
        const value: unknown = JSON.parse(await blob.text());
        if (!value || typeof value !== 'object' || Array.isArray(value))
          throw new Error('Invalid argument attachment');
        if (active) setLoaded({ sourceKey, value: value as Record<string, unknown> });
      })
      .catch(() => {
        if (active) setError(true);
      });
    return () => {
      active = false;
    };
  }, [mx, open, complete, sourceKey, retry]);
  const shown = complete ?? approval.arguments;
  if (
    approval.status === 'pending' &&
    approval.toolName === 'edit_egress_service' &&
    approval.explicitConfirmation &&
    !approval.argumentsTruncated &&
    !approval.argumentSource
  )
    return (
      <div className={css.Arguments} data-approval-arguments="">
        <div className={css.Expanded}>
          <ApprovalArgumentFields value={shown} wideCode literal />
        </div>
        {actions}
      </div>
    );
  const total = Object.keys(shown).length;
  if (total === 0 && approval.argumentsTruncated && !approval.argumentSource)
    return (
      <div className={css.Arguments} data-approval-arguments="">
        <p>{t('mindroomUi.messages.approvalArguments.tooLargeToPreview')}</p>
        {actions}
      </div>
    );
  return (
    <div ref={containerRef} className={css.Arguments} data-approval-arguments="">
      {!open && (
        <ApprovalArgumentFields
          value={approvalPreviewArguments(approval)}
          limit={PREVIEW_FIELDS}
          wideCode
          captions={approvalPreviewCaptions([approval], t)}
        />
      )}
      <KitButton
        ref={toggleRef}
        type="button"
        className={css.Toggle}
        data-message-disclosure-toggle=""
        aria-expanded={open}
        onClick={() => {
          if (!open) armReveal();
          setOpen((value) => !value);
        }}
        before={<Icon size="50" src={open ? Icons.ChevronTop : Icons.ChevronBottom} />}
      >
        <Text as="span" size="B300">
          {open
            ? t('mindroomUi.messages.approvalArguments.hideArguments')
            : t('mindroomUi.messages.approvalArguments.showAllArguments')}
        </Text>
        {!open && total > 0 && !approval.argumentsTruncated && (
          <>
            {/* Separate the accessible label and count without adding a flex item. */}{' '}
            <Text as="span" size="B300" className={css.Count}>
              {total}
            </Text>
          </>
        )}
      </KitButton>
      {open && (
        <div className={css.Expanded}>
          {approval.argumentsTruncated && !complete && (
            <p>
              {error
                ? t('mindroomUi.messages.approvalArguments.loadFailed')
                : approval.argumentSource
                  ? t('mindroomUi.messages.approvalArguments.loadingCompleteArguments')
                  : t('mindroomUi.messages.approvalArguments.onlyATruncatedPreviewIsAvailable')}
              {error && (
                <>
                  {' '}
                  <InlineAction
                    className={css.Retry}
                    onClick={() => setRetry((value) => value + 1)}
                  >
                    {t('mindroomUi.messages.approvalArguments.retry')}
                  </InlineAction>
                </>
              )}
            </p>
          )}
          <ApprovalArgumentFields
            value={shown}
            wideCode
            literal={approval.toolName === 'contacts_write'}
          />
          <small>{t('mindroomUi.messages.approvalArguments.sensitiveValuesMayBeRedacted')}</small>
        </div>
      )}
      {actions}
    </div>
  );
}
