import { KitButton } from '../ui/kit/Button';
import { FieldCompanionButton } from '../ui/kit/Button.css';
import { FieldCompanion } from '../ui/kit/Fields.css';
import { TextField } from '../ui/kit/TextField';
import { useTranslation } from 'react-i18next';
import { useEffect, useId, useRef, useState } from 'react';
import { Text } from 'folds';
import { useReportUnsavedAnswer } from '../navigation/unsavedMessageAnswers';
import {
  ApprovalControlProps,
  getApprovalCapabilities,
  isApprovalPending,
} from './approvalActions';
import { ApprovalDurations } from './ApprovalSection';
import * as css from './ThreadApprovals.css';

export function ApprovalDecisionControls({
  record,
  userId,
  action,
  submit,
  now,
  canSend = true,
  showDurations = false,
  offersDurations = false,
  index,
}: ApprovalControlProps & { showDurations?: boolean; offersDurations?: boolean; index?: number }) {
  const { t } = useTranslation();
  const broadWarningId = useId();
  const [denying, setDenying] = useState(false);
  const [reason, setReason] = useState('');
  const reasonInput = useRef<HTMLInputElement>(null);
  const denyTrigger = useRef<HTMLButtonElement>(null);
  const restoreDenyFocus = useRef(false);
  const eligibility = getApprovalCapabilities(record, userId, undefined, now);
  const capabilities = getApprovalCapabilities(record, userId, action, now);
  const pending = isApprovalPending(record, action, now);
  const submitted = action?.status === 'submitted';
  const showReason = eligibility.deny && !submitted && denying;
  // Indexed controls belong to the review dialog, not the inline card.
  useReportUnsavedAnswer(index === undefined && pending && showReason && !!reason.trim());
  const disabled = !canSend || !capabilities.deny;
  const durations = canSend && showDurations ? eligibility.durations : [];
  const scheduledScopes = canSend ? eligibility.scheduledScopes : [];
  const schedule = record.approval.schedule;
  useEffect(() => {
    if (!eligibility.deny) {
      setDenying(false);
      setReason('');
      return;
    }
    if (denying) reasonInput.current?.focus();
    else if (restoreDenyFocus.current) {
      restoreDenyFocus.current = false;
      denyTrigger.current?.focus();
    }
  }, [eligibility.deny, denying]);
  if (!pending) return null;
  return (
    <>
      {!record.approval.approvable && (
        <p>
          {record.approval.argumentsTruncated
            ? t('mindroomUi.messages.approvalDecisionControls.tooLargeToApprove')
            : t('mindroomUi.messages.approvalDecisionControls.thisRequestCannotBeApprovedHere')}
        </p>
      )}
      {submitted && (
        <p role="status">
          {t('mindroomUi.messages.approvalDecisionControls.submittedWaitingForRoomUpdate')}
        </p>
      )}
      {eligibility.deny && !submitted && !denying && (
        <>
          <div className={css.Actions}>
            <KitButton
              ref={denyTrigger}
              tone="critical"
              disabled={disabled}
              onClick={() => {
                if (!disabled) {
                  setReason('');
                  setDenying(true);
                }
              }}
            >
              <Text as="span" size="B300">
                {t('mindroomUi.messages.approvalDecisionControls.deny')}
              </Text>
            </KitButton>
            {eligibility.approve && (
              <KitButton
                tone="primary"
                fill="Soft"
                disabled={disabled}
                onClick={() => {
                  if (!canSend) return;
                  void submit(
                    record,
                    scheduledScopes.length > 0
                      ? { status: 'approved', scheduledScope: 'exact_arguments' }
                      : { status: 'approved' }
                  );
                }}
              >
                <Text as="span" size="B300">
                  {scheduledScopes.length > 0
                    ? t('mindroomUi.messages.approvalDecisionControls.approveExactCall')
                    : durations.length > 0 || offersDurations
                      ? t('mindroomUi.messages.approvalDecisionControls.approveOnce')
                      : t('mindroomUi.messages.approvalDecisionControls.approve')}
                </Text>
              </KitButton>
            )}
          </div>
          {scheduledScopes.includes('any_arguments') && (
            <div className={css.BroadApproval}>
              <Text id={broadWarningId} size="T200" className={css.BroadWarning}>
                {t('mindroomUi.messages.approvalDecisionControls.anyArgumentsWarning', {
                  tool: record.approval.toolName,
                  minutes: (schedule?.windowSeconds ?? 0) / 60,
                })}
              </Text>
              <KitButton
                tone="warning"
                fill="Solid"
                className={css.BroadAction}
                aria-describedby={broadWarningId}
                disabled={disabled}
                onClick={() => {
                  if (canSend)
                    void submit(record, { status: 'approved', scheduledScope: 'any_arguments' });
                }}
              >
                <Text as="span" size="B300">
                  {t('mindroomUi.messages.approvalDecisionControls.approveAnyArguments')}
                </Text>
              </KitButton>
            </div>
          )}
          <ApprovalDurations
            durations={durations}
            disabled={disabled}
            onPick={(duration) => {
              if (canSend) void submit(record, { status: 'approved', duration });
            }}
            accessibleLabel={(duration) =>
              t('mindroomUi.messages.approvalDecisionControls.autoApproveMinutes', {
                count: duration / 60,
              })
            }
          />
        </>
      )}
      {showReason && (
        <form
          className={css.DenyRow}
          onSubmit={(event) => {
            event.preventDefault();
            if (canSend) void submit(record, { status: 'denied', reason });
          }}
        >
          <div className={css.DenyField}>
            <TextField
              className={FieldCompanion}
              size="sm"
              ref={reasonInput}
              aria-label={
                index === undefined
                  ? t('mindroomUi.messages.approvalDecisionControls.denyReasonOptional')
                  : t('mindroomUi.messages.approvalDecisionControls.denyCallReasonOptional', {
                      number: index + 1,
                    })
              }
              placeholder={t('mindroomUi.messages.approvalDecisionControls.denialReasonOptional')}
              value={reason}
              onChange={(event) => setReason(event.currentTarget.value)}
            />
          </div>
          <div className={css.Actions}>
            <KitButton
              className={FieldCompanionButton}
              type="button"
              disabled={disabled}
              onClick={() => {
                if (disabled) return;
                restoreDenyFocus.current = true;
                setDenying(false);
                setReason('');
              }}
            >
              <Text as="span" size="B300">
                {t('mindroomUi.messages.approvalDecisionControls.cancel')}
              </Text>
            </KitButton>
            <KitButton
              className={FieldCompanionButton}
              type="submit"
              tone="critical"
              disabled={disabled}
            >
              <Text as="span" size="B300">
                {index === undefined
                  ? t('mindroomUi.messages.approvalDecisionControls.confirmDeny')
                  : t('mindroomUi.messages.approvalDecisionControls.confirmDeny2')}
              </Text>
            </KitButton>
          </div>
        </form>
      )}
      {action?.error && <p role="alert">{action.error}</p>}
    </>
  );
}
