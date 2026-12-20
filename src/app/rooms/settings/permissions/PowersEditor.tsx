import { KitButton } from '../../../ui/kit/Button';
import { Chip, IconButton } from '../../../ui/glass/GlassPrimitives';
import { FieldCompanionButton, SquareButton } from '../../../ui/kit/Button.css';
import { FieldCompanion } from '../../../ui/kit/Fields.css';
import { TextField } from '../../../ui/kit/TextField';
import { FormEventHandler, useId, useMemo, useState } from 'react';
import { Box, Icon, Icons, Spinner, Text, config } from 'folds';
import { useTranslation } from 'react-i18next';
import { Page, PageContent, PageHeader } from '../../../ui/page/Page';
import { PageScroll } from '../../../ui/page/PageScroll';
import { SequenceCard } from '../../../ui/SequenceCard';
import { SettingTile } from '../../../ui/SettingTile';
import { useMatrixClient } from '../../../matrix/hooks/useMatrixClient';
import { useRoom } from '../../../matrix/hooks/useRoom';
import { useStateEvent } from '../../../matrix/hooks/useStateEvent';
import type { IPowerLevels } from '../../../matrix/hooks/usePowerLevels';
import {
  readPowerLevelTags,
  type PowerLevelTag,
  type PowerLevelTags,
} from '../../../members/usePowerLevelTags';
import { StateEvent } from '../../../matrix/types/room';
import { SequenceCardStyle } from '../styles.css';

interface PowersEditorProps {
  requestClose: () => void;
  /** The room's current `m.room.power_levels` content; its user levels mark tags in use. */
  powerLevels: IPowerLevels;
}

/** An edit the user made: a new or changed tag, or `null` for a removed one. */
type TagEdits = Map<number, PowerLevelTag | null>;

const DEFAULT_TAG_KEYS = {
  100: 'sharedUi.powerLevels.admin',
  50: 'sharedUi.powerLevels.moderator',
  0: 'sharedUi.powerLevels.member',
} as const;

const applyEdits = (base: PowerLevelTags, edits: TagEdits): PowerLevelTags => {
  const next: PowerLevelTags = { ...base };
  edits.forEach((tag, level) => {
    if (tag) next[level] = tag;
    else delete next[level];
  });
  return next;
};

/**
 * Names for power levels in this room. Defaults show in the app language but
 * are never written; saving applies only the user's edits on top of the
 * room's latest stored tags, so concurrent changes by others survive.
 */
export function PowersEditor({ requestClose, powerLevels }: PowersEditorProps) {
  const { t } = useTranslation();
  const powerId = useId();
  const nameId = useId();
  const client = useMatrixClient();
  const room = useRoom();
  const storedTags = readPowerLevelTags(
    useStateEvent(room, StateEvent.PowerLevelTags)?.getContent()
  );
  const [edits, setEdits] = useState<TagEdits>(() => new Map());
  const [creating, setCreating] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);

  const shownTags = useMemo(() => {
    const defaults: PowerLevelTags = {};
    (Object.keys(DEFAULT_TAG_KEYS) as unknown as Array<keyof typeof DEFAULT_TAG_KEYS>).forEach(
      (level) => {
        defaults[Number(level)] = { name: t(DEFAULT_TAG_KEYS[level]) };
      }
    );
    const tags = applyEdits({ ...defaults, ...storedTags }, edits);
    return Object.entries(tags)
      .map(([level, tag]) => [Number(level), tag] as const)
      .sort(([a], [b]) => b - a);
  }, [t, storedTags, edits]);

  const usedLevels = useMemo(() => {
    const levels = new Set<number>();
    Object.values(powerLevels.users ?? {}).forEach((level) => levels.add(level));
    return levels;
  }, [powerLevels.users]);

  const setEdit = (level: number, tag: PowerLevelTag | null) =>
    setEdits((current) => new Map(current).set(level, tag));

  const handleCreate: FormEventHandler<HTMLFormElement> = (event) => {
    event.preventDefault();
    const target = event.target as HTMLFormElement & {
      powerInput: HTMLInputElement;
      nameInput: HTMLInputElement;
    };
    const level = Number(target.powerInput.value);
    const name = target.nameInput.value.trim();
    if (!Number.isInteger(level) || !name) return;
    setEdit(level, { name, color: undefined, icon: undefined });
    setCreating(false);
  };

  const handleApply = async () => {
    setSaving(true);
    setSaveFailed(false);
    try {
      await client.sendStateEvent(
        room.roomId,
        StateEvent.PowerLevelTags as never,
        applyEdits(storedTags, edits) as never
      );
      setEdits(new Map());
    } catch {
      setSaveFailed(true);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Page>
      <PageScroll
        header={
          <PageHeader outlined={false} balance>
            <Box grow="Yes" gap="200" alignItems="Center" style={{ minWidth: 0 }}>
              <IconButton
                size="300"
                radii="300"
                onClick={requestClose}
                style={{ flexShrink: 0 }}
                aria-label={t('mindroomUi.threads.mindroomRoomViewHeader.back')}
              >
                <Icon src={Icons.ArrowLeft} data-directional />
              </IconButton>
              <Text size="H3" truncate>
                {t('featureUi.commonSettings.permissions.powersEditor.powerLevels')}
              </Text>
            </Box>
          </PageHeader>
        }
      >
        <PageContent>
          <Box direction="Column" gap="700">
            <Box direction="Column" gap="100">
              <SequenceCard
                className={SequenceCardStyle}
                variant="SurfaceVariant"
                direction="Column"
                gap="400"
              >
                <SettingTile
                  title={t('featureUi.commonSettings.permissions.powersEditor.newPowerLevel')}
                  description={t(
                    'featureUi.commonSettings.permissions.powersEditor.createANewPowerLevel'
                  )}
                  after={
                    !creating && (
                      <KitButton onClick={() => setCreating(true)}>
                        <Text as="span" size="B300">
                          {t('featureUi.commonSettings.permissions.powersEditor.create')}
                        </Text>
                      </KitButton>
                    )
                  }
                />
                {creating && (
                  <Box as="form" onSubmit={handleCreate} gap="200" alignItems="End" wrap="Wrap">
                    <Box
                      grow="Yes"
                      gap="200"
                      alignItems="End"
                      style={{ flexBasis: '11rem', minInlineSize: 0 }}
                    >
                      <Box direction="Column" gap="100" style={{ flex: '0 0 max(44px, 4.5rem)' }}>
                        <Text as="label" htmlFor={powerId} size="L400">
                          {t('featureUi.commonSettings.permissions.powersEditor.power')}
                        </Text>
                        <TextField
                          id={powerId}
                          className={FieldCompanion}
                          name="powerInput"
                          type="number"
                          size="sm"
                          required
                        />
                      </Box>
                      <Box grow="Yes" direction="Column" gap="100" style={{ minInlineSize: 0 }}>
                        <Text as="label" htmlFor={nameId} size="L400">
                          {t('featureUi.commonSettings.permissions.powersEditor.name')}
                        </Text>
                        <TextField
                          id={nameId}
                          className={FieldCompanion}
                          name="nameInput"
                          size="sm"
                          required
                        />
                      </Box>
                    </Box>
                    <Box gap="200" alignItems="Center">
                      <KitButton
                        className={FieldCompanionButton}
                        fill="Solid"
                        type="submit"
                        tone="success"
                      >
                        <Text as="span" size="B300">
                          {t('featureUi.commonSettings.permissions.powersEditor.save')}
                        </Text>
                      </KitButton>
                      <KitButton
                        className={`${FieldCompanionButton} ${SquareButton}`}
                        fill="None"
                        onClick={() => setCreating(false)}
                        aria-label={t('featureUi.commonSettings.permissions.powersEditor.cancel')}
                      >
                        <Icon src={Icons.Cross} />
                      </KitButton>
                    </Box>
                  </Box>
                )}
                {shownTags.map(([level, tag]) => (
                  <SettingTile
                    key={level}
                    title={tag.name}
                    description={String(level)}
                    after={
                      <Box gap="200" alignItems="Center">
                        <Chip
                          variant="Critical"
                          radii="Pill"
                          disabled={usedLevels.has(level)}
                          aria-label={t('featureUi.commonSettings.permissions.powersEditor.remove')}
                          title={
                            usedLevels.has(level)
                              ? t(
                                  'featureUi.commonSettings.permissions.powersEditor.youHaveToRemoveItsUseBefore'
                                )
                              : undefined
                          }
                          onClick={() => setEdit(level, null)}
                          before={<Icon size="50" src={Icons.Delete} />}
                        />
                      </Box>
                    }
                  />
                ))}
              </SequenceCard>
            </Box>
            <Box gap="200" alignItems="Center">
              <KitButton
                size="lg"
                fill="Solid"
                tone="success"
                disabled={edits.size === 0 || saving}
                onClick={() => void handleApply()}
                before={saving ? <Spinner size="100" variant="Success" fill="Solid" /> : undefined}
              >
                <Text as="span" size="B300">
                  {t('featureUi.commonSettings.permissions.powersEditor.applyChanges')}
                </Text>
              </KitButton>
              {saveFailed && (
                <Text size="T200" style={{ paddingInline: config.space.S200 }}>
                  {t(
                    'featureUi.commonSettings.permissions.powersEditor.failedToApplyChangesPleaseTryAgain'
                  )}
                </Text>
              )}
            </Box>
          </Box>
        </PageContent>
      </PageScroll>
    </Page>
  );
}
