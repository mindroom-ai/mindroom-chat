import classNames from 'classnames';
import { Box, Icon, Icons, Text } from 'folds';
import { DialogCloseButton } from '../ui/DialogChrome';
import { SheetTitleBar } from '../ui/DialogChrome.css';
import { Header } from '../ui/glass/GlassPrimitives';
import { PropertyList, PropertyRow } from '../ui/kit/PropertyList';
import { MacAccessNotice } from './MacAccessPanel';
import { useDesktopT } from './desktopAccessHelpers';
import * as css from './desktopAccess.css';

export function DesktopAccessModalHeader({
  title,
  identity,
  showApprovalSummary,
  verificationCode,
  closeDisabled,
  onClose,
}: {
  title: string;
  identity?: { agentName: string; agentUserId: string; shared?: boolean; requester?: string };
  showApprovalSummary?: boolean;
  verificationCode?: string;
  closeDisabled?: boolean;
  onClose: () => void;
}) {
  const dt = useDesktopT();
  const summary = showApprovalSummary && identity;
  return (
    <Header size="500" className={classNames(SheetTitleBar, summary && css.ApprovalTitleBar)}>
      <Box grow="Yes">
        <Text as="h2" size="H4" data-dialog-title="" className={css.WrapText}>
          {title}
          {identity?.agentName && (
            <span className="visually-hidden">
              {': '}
              <bdi>{identity.agentName}</bdi>
              {identity.requester && ', '}
              {identity.requester && <bdi>{identity.requester}</bdi>}
            </span>
          )}
        </Text>
      </Box>
      <DialogCloseButton
        label={dt('featureUi.desktopAccess.actions.close', 'Close')}
        disabled={closeDisabled}
        onClick={onClose}
      />
      {summary && (
        <div className={css.ApprovalSummary} data-approval-summary="">
          <AgentId id={summary.agentUserId} pinned />
          {(summary.shared || verificationCode) && (
            <Box alignItems="Center" gap="200" wrap="Wrap">
              {summary.shared && (
                <Text as="span" size="T200" className={css.Notice.warning}>
                  <Icon size="100" src={Icons.Warning} aria-hidden />
                  <span data-approval-field="shared-warning">
                    {dt('featureUi.desktopAccess.consent.externalOperator', 'External operator')}
                  </span>
                </Text>
              )}
              {verificationCode && (
                <Text as="span" size="T200" className={css.WrapText}>
                  {dt('featureUi.desktopAccess.sas.label', 'Verification code')}
                  {': '}
                  <code
                    dir="ltr"
                    className={css.ApprovalCode}
                    data-approval-field="verification-code"
                    data-testid="incoming-sas-code"
                  >
                    {verificationCode}
                  </code>
                </Text>
              )}
            </Box>
          )}
        </div>
      )}
    </Header>
  );
}

function AgentId({ id, pinned = false }: { id: string; pinned?: boolean }) {
  return (
    <Text
      as="div"
      size="T200"
      priority={pinned ? undefined : '300'}
      className={pinned ? css.ApprovalId : css.MonospaceText}
      data-testid="desktop-access-agent-id"
      tabIndex={pinned ? 0 : undefined}
    >
      <bdi dir="ltr" data-approval-field={pinned ? 'agent-id' : undefined}>
        {id}
      </bdi>
    </Text>
  );
}

/** Keep the identity details and trust disclosure in the body. Omit an ID already in the header. */
export function MacAccessIdentity({
  agent,
  agentUserId,
  requester,
  agentDeviceId,
  requesterDeviceId,
  installName,
  shared,
}: {
  agent: string;
  agentUserId?: string;
  requester?: string;
  agentDeviceId?: string;
  requesterDeviceId?: string;
  installName?: string;
  shared?: boolean;
}) {
  const dt = useDesktopT();
  return (
    <>
      <PropertyList>
        <PropertyRow label={dt('featureUi.desktopAccess.shellApproval.agentLabel', 'Agent')}>
          <Text size="T300">
            <bdi>{agent}</bdi>
          </Text>
          {agentUserId && <AgentId id={agentUserId} />}
          {agentDeviceId && <DeviceIdentity id={agentDeviceId} />}
          {installName && (
            <Text size="T200" priority="300">
              {dt('featureUi.desktopAccess.ownership.installation', 'Local MindRoom: {{name}}', {
                name: installName,
              })}
            </Text>
          )}
        </PropertyRow>
        {requester && (
          <PropertyRow
            label={dt('featureUi.desktopAccess.shellApproval.requesterLabel', 'Requester')}
          >
            <Text size="T300">
              <bdi>{requester}</bdi>
            </Text>
            {requesterDeviceId && <DeviceIdentity id={requesterDeviceId} />}
          </PropertyRow>
        )}
      </PropertyList>
      {shared && (
        <MacAccessNotice alert={false}>
          {dt(
            'featureUi.desktopAccess.consent.sharedDisclosure',
            'An external operator runs this shared agent. Allow access only if you trust the operator.'
          )}
        </MacAccessNotice>
      )}
    </>
  );
}

function DeviceIdentity({ id }: { id: string }) {
  const dt = useDesktopT();
  return (
    <Text size="T200" priority="300" className={css.WrapText}>
      {dt('featureUi.desktopAccess.incoming.controllerDevice', 'Device: {{device}}', {
        device: id,
      })}
    </Text>
  );
}
