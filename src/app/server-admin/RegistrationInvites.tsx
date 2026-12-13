import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Badge, Box, Button, Icon, IconButton, Icons, Spinner, Text, color } from 'folds';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { describeError } from '../lib/describeError';
import { useAlive } from '../lib/hooks/useAlive';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { mDirectAtom } from '../matrix/state/mDirectList';
import { ActionDialog } from '../ui/ActionDialog';
import { ErrorDetail } from '../ui/ErrorDetail';
import { SettingTile } from '../ui/SettingTile';
import { KitButton } from '../ui/kit/Button';
import { SheetActions } from '../ui/kit/PropertyList';
import { SettingsCard } from '../ui/settings/SettingsCard';
import { CopyInvitation } from './CopyInvitation';
import { InviteDialog } from './InviteDialog';
import {
  deleteInvite,
  describeRoom,
  invitableRooms,
  listInvites,
  roomLabel,
  ssoProviderNames,
  type RegistrationInvite,
} from './invites';

type ConfirmDeleteProps = {
  email: string;
  onClose: () => void;
  /** Called after the invite is gone. */
  onDone: () => void;
};

/** Asks before an invite is deleted, naming its address; it stays open with the error when the server refuses. */
function ConfirmDelete({ email, onClose, onDone }: ConfirmDeleteProps) {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const alive = useAlive();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const label = t('serverAccounts.invites.delete');

  const run = () => {
    setBusy(true);
    setError(undefined);
    deleteInvite(mx, email).then(
      () => alive() && onDone(),
      (reason: unknown) => {
        if (!alive()) return;
        setError(reason ?? new Error('unknown'));
        setBusy(false);
      }
    );
  };

  return (
    <ActionDialog
      label={label}
      onClose={onClose}
      busy={busy}
      initialFocus={() => cancelRef.current ?? false}
    >
      <Text size="T300">{t('serverAccounts.invites.confirmDelete', { email })}</Text>
      {error !== undefined && (
        <Text role="alert" size="T200" style={{ color: color.Critical.Main }}>
          {describeError(t, error)}
          <ErrorDetail error={error} />
        </Text>
      )}
      <SheetActions layout="stacked">
        <KitButton
          tone="critical"
          fill="Solid"
          disabled={busy}
          data-confirm-delete=""
          onClick={run}
        >
          {label}
        </KitButton>
        <KitButton ref={cancelRef} tone="neutral" disabled={busy} onClick={onClose}>
          {t('threadActions.cancel')}
        </KitButton>
      </SheetActions>
    </ActionDialog>
  );
}

/**
 * The homeserver's registration invites, on the Server accounts page of a server that has them:
 * the pending ones, each with its rooms, its invitation to copy and a way to delete it, and the
 * form that adds more.
 */
export function RegistrationInvites() {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const alive = useAlive();
  const [invites, setInvites] = useState<RegistrationInvite[]>();
  const [externalForbidden, setExternalForbidden] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState<unknown>();
  const [providers, setProviders] = useState<string[]>([]);
  const [adding, setAdding] = useState(false);
  const [deleting, setDeleting] = useState<string>();
  const directs = useAtomValue(mDirectAtom);
  // The rooms the form offers: a room is told from another of them by its address.
  const offered = useMemo(() => invitableRooms(mx, directs), [mx, directs]);
  const pending = useMemo(() => new Set(invites?.map(({ email }) => email)), [invites]);

  // A room this client knows by its name, with its address to hover; any other as the invite has it.
  const roomName = (room: string) => {
    const known = mx.getRoom(room);
    if (!known) return room;
    const described = describeRoom(known);
    return (
      // A room ID is long and has no place to break of its own.
      <span title={described.address} style={{ overflowWrap: 'anywhere' }}>
        {roomLabel(described, offered)}
      </span>
    );
  };

  const latestLoad = useRef(0);
  const load = useCallback(() => {
    latestLoad.current += 1;
    const request = latestLoad.current;
    // Only the latest load counts: an earlier one may answer last, with older invites.
    const current = () => alive() && request === latestLoad.current;
    setError(undefined);
    listInvites(mx).then(
      (loaded) => {
        if (!current()) return;
        setInvites(loaded.invites);
        setExternalForbidden(new Set(loaded.externalForbiddenRooms));
      },
      (reason: unknown) => current() && setError(reason ?? new Error('unknown'))
    );
  }, [mx, alive]);
  useEffect(load, [load]);

  useEffect(() => {
    void ssoProviderNames(mx).then((names) => alive() && setProviders(names));
  }, [mx, alive]);

  return (
    <Box direction="Column" gap="100">
      <Text size="L400" data-settings-heading="">
        {t('serverAccounts.invites.title')}
      </Text>
      <SettingsCard>
        <SettingTile
          description={`${t('serverAccounts.invites.description')} ${t(
            'serverAccounts.invites.sendYourself'
          )}`}
          after={
            <Button
              type="button"
              size="300"
              variant="Primary"
              radii="300"
              // An invite replaces the one its address has: the form says so once it knows them.
              disabled={invites === undefined}
              data-invite-add=""
              onClick={() => setAdding(true)}
            >
              <Text size="B300">{t('serverAccounts.invites.add')}</Text>
            </Button>
          }
        />
        {error !== undefined && (
          <SettingTile
            after={
              <Button size="300" variant="Secondary" fill="Soft" radii="300" onClick={load}>
                <Text size="B300">{t('sharedUi.roomCard.retry')}</Text>
              </Button>
            }
          >
            <Text size="T200" role="alert" style={{ color: color.Critical.Main }}>
              {t('serverAccounts.invites.loadFailed')} {describeError(t, error)}
            </Text>
          </SettingTile>
        )}
        {!invites && error === undefined && <Spinner size="200" />}
        {invites?.length === 0 && <SettingTile description={t('serverAccounts.invites.none')} />}
        {invites?.map(({ email, rooms, external }) => (
          <SettingTile
            key={email}
            title={<bdi>{email}</bdi>}
            description={
              rooms.length > 0 &&
              rooms.map((room, index) => (
                <Fragment key={room}>
                  {index > 0 && ' · '}
                  {roomName(room)}
                </Fragment>
              ))
            }
            after={
              <IconButton
                type="button"
                size="300"
                variant="Critical"
                fill="Soft"
                radii="300"
                // One of these stands beside every address, so its name says which.
                aria-label={`${t('serverAccounts.invites.delete')}: ${email}`}
                data-invite-delete={email}
                onClick={() => setDeleting(email)}
              >
                <Icon size="100" src={Icons.Delete} />
              </IconButton>
            }
          >
            {/* Below the address rather than beside it, where a phone has no room for them. */}
            <Box alignItems="Center" gap="200" wrap="Wrap">
              {external && (
                <Badge variant="Warning" fill="Soft" radii="Pill" size="500">
                  <Text as="span" size="L400">
                    {t('serverAccounts.filters.external')}
                  </Text>
                </Badge>
              )}
              <CopyInvitation email={email} providers={providers} />
            </Box>
          </SettingTile>
        ))}
      </SettingsCard>
      {adding && (
        <InviteDialog
          providers={providers}
          pending={pending}
          externalForbidden={externalForbidden}
          onClose={() => setAdding(false)}
          onInvited={load}
        />
      )}
      {deleting !== undefined && (
        <ConfirmDelete
          email={deleting}
          onClose={() => setDeleting(undefined)}
          onDone={() => {
            setDeleting(undefined);
            load();
          }}
        />
      )}
    </Box>
  );
}
