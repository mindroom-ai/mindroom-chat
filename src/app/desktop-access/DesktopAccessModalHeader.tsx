import { Box, Text } from 'folds';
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
  closeDisabled,
  onClose,
}: {
  title: string;
  identity?: { agentName: string; requester?: string };
  closeDisabled?: boolean;
  onClose: () => void;
}) {
  const dt = useDesktopT();
  return (
    <Header size="500" className={SheetTitleBar}>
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
    </Header>
  );
}

/** Keep complete identities in the scrollable content, not in the dialog's fixed title bar. */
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
  agentUserId: string;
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
          <Text
            as="div"
            size="T200"
            priority="300"
            className={css.MonospaceText}
            data-testid="desktop-access-agent-id"
          >
            <bdi dir="ltr">{agentUserId}</bdi>
          </Text>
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
