import { Switch } from '../../ui/kit/Switch';
import { useState } from 'react';
import type { ParseKeys } from 'i18next';
import { useAtom } from 'jotai';
import { useTranslation } from 'react-i18next';
import type { ImagePack } from '../../emoji/custom/ImagePack';
import { ImagePackView } from '../../emoji/packs/ImagePackView';
import { isMacOS } from '../../lib/user-agent';
import { isNativeIOS } from '../../native/nativeSso';
import {
  MEDIA_COMPRESSION_PRESETS,
  type MediaCompressionPreset,
} from '../../preferences/mediaCompression';
import { settingsAtom } from '../../preferences/settings';
import { useSetting } from '../../preferences/useSetting';
import {
  VOICE_INPUT_BUTTON_CHOICES,
  type VoiceInputButtons,
} from '../../preferences/voiceInputButtons';
import { SettingTile } from '../../ui/SettingTile';
import { ChoiceButton } from '../../ui/settings/ChoiceButton';
import { SettingsPageFrame, type SettingsPageProps } from '../../ui/settings/SettingsPageFrame';
import { SettingsSection } from '../../ui/settings/SettingsSection';
import { SettingSwitchTile } from '../../ui/settings/SettingSwitchTile';
import { GlobalPacks } from '../../emoji/settings/GlobalPacks';
import { ServerPack } from '../../emoji/settings/ServerPack';
import { UserPack } from '../../emoji/settings/UserPack';
import { threadLayoutAtom } from '../../room/threadLayout';
import { formatShortcut } from '../../shortcuts/shortcuts';
import './Chats.css';

const MEDIA_COMPRESSION_LABEL_KEYS = {
  off: 'featureUi.settings.mediaCompression.off',
  balanced: 'featureUi.settings.mediaCompression.balanced',
  small: 'featureUi.settings.mediaCompression.small',
} as const satisfies Record<MediaCompressionPreset, ParseKeys>;

/** Client-side quality preset for compressing attached images and videos before upload. */
function MediaCompressionTile() {
  const { t } = useTranslation();
  const [preset, setPreset] = useSetting(settingsAtom, 'mediaCompression');
  const label = t('featureUi.settings.mediaCompression.title');

  return (
    <SettingTile
      focusId="mediaCompression"
      title={label}
      description={t('featureUi.settings.mediaCompression.description')}
      after={
        <ChoiceButton
          label={label}
          value={preset}
          choices={MEDIA_COMPRESSION_PRESETS.map((value) => ({
            value,
            label: t(MEDIA_COMPRESSION_LABEL_KEYS[value]),
          }))}
          onChoose={setPreset}
        />
      }
    />
  );
}

const VOICE_INPUT_LABEL_KEYS = {
  both: 'featureUi.settings.voiceInputButtons.both',
  voice: 'featureUi.settings.voiceInputButtons.voice',
  dictation: 'featureUi.settings.voiceInputButtons.dictation',
  neither: 'featureUi.settings.voiceInputButtons.neither',
} as const satisfies Record<VoiceInputButtons, ParseKeys>;

function VoiceInputButtonsTile() {
  const { t } = useTranslation();
  const [buttons, setButtons] = useSetting(settingsAtom, 'voiceInputButtons');
  const label = t('featureUi.settings.voiceInputButtons.title');

  return (
    <SettingTile
      focusId="voiceInputButtons"
      title={label}
      description={t('featureUi.settings.voiceInputButtons.description')}
      after={
        <ChoiceButton
          label={label}
          value={buttons}
          choices={VOICE_INPUT_BUTTON_CHOICES.map((value) => ({
            value,
            label: t(VOICE_INPUT_LABEL_KEYS[value]),
          }))}
          onChoose={setButtons}
        />
      }
    />
  );
}

function IosMicrophonePriorityTile() {
  const { t } = useTranslation();
  const [priority, setPriority] = useSetting(settingsAtom, 'iosMicrophonePriority');
  const title = t('featureUi.settings.iosMicrophonePriority.title');

  return (
    <SettingTile
      focusId="iosMicrophonePriority"
      title={title}
      description={t('featureUi.settings.iosMicrophonePriority.description')}
      after={
        <Switch
          aria-label={title}
          checked={priority === 'builtIn'}
          onChange={(on: boolean) => setPriority(on ? 'builtIn' : 'system')}
        />
      }
    />
  );
}

function ThreadLayoutTile() {
  const { t } = useTranslation();
  const [layout, setLayout] = useAtom(threadLayoutAtom);
  const title = t('featureUi.settings.threadLayout.title');

  return (
    <SettingTile
      focusId="threadLayout"
      title={title}
      description={t('featureUi.settings.threadLayout.description')}
      after={
        <Switch
          aria-label={title}
          checked={layout === 'beside'}
          onChange={(on: boolean) => setLayout(on ? 'beside' : 'full')}
        />
      }
    />
  );
}

/** The composer's keys, what the timeline shows, and the emoji and sticker packs. */
export function Chats({ requestClose }: SettingsPageProps) {
  const { t } = useTranslation();
  // A pack opens in place of the page; its header leads back here.
  const [view, setView] = useState<{ pack: ImagePack; createIfMissing?: true }>();
  const viewPack = (pack: ImagePack, createIfMissing?: true) => setView({ pack, createIfMissing });
  const sendKey = isMacOS() ? 'Cmd' : 'Ctrl';

  if (view) {
    return (
      <ImagePackView
        address={view.pack.address}
        createIfMissing={view.createIfMissing}
        requestClose={() => setView(undefined)}
      />
    );
  }

  return (
    <SettingsPageFrame title={t('nav.chats')} requestClose={requestClose}>
      <SettingsSection title={t('settings.general.editor.sectionTitle')}>
        <SettingSwitchTile
          focusId="enterForNewline"
          setting="enterForNewline"
          title={t('settings.general.editor.enterForNewline')}
          description={t('settings.general.editor.enterForNewlineDescription', { sendKey })}
        />
        <VoiceInputButtonsTile />
        <SettingSwitchTile
          focusId="voiceHoldShortcut"
          setting="voiceHoldShortcut"
          title={t('shortcuts.voiceKey.label', { voiceKey: formatShortcut('voiceRecord') })}
          description={t('shortcuts.voiceKey.description')}
        />
        {isNativeIOS() && <IosMicrophonePriorityTile />}
        <SettingSwitchTile
          focusId="markdown"
          setting="isMarkdown"
          title={t('settings.general.editor.markdownFormatting')}
        />
        <MediaCompressionTile />
        <SettingSwitchTile
          focusId="autoZipLargeFiles"
          setting="autoZipLargeFiles"
          title={t('featureUi.settings.autoZipLargeFiles.title')}
          description={t('featureUi.settings.autoZipLargeFiles.description')}
        />
      </SettingsSection>
      <SettingsSection title={t('settings.general.messages.sectionTitle')}>
        <SettingSwitchTile
          focusId="hideMembershipEvents"
          setting="hideMembershipEvents"
          title={t('settings.general.messages.hideMembershipChange')}
        />
        <SettingSwitchTile
          focusId="hideNickAvatarEvents"
          setting="hideNickAvatarEvents"
          title={t('settings.general.messages.hideProfileChange')}
        />
        <SettingSwitchTile
          focusId="mediaAutoLoad"
          setting="mediaAutoLoad"
          inverted
          title={t('settings.general.messages.disableMediaAutoLoad')}
        />
        <SettingSwitchTile
          focusId="urlPreview"
          setting="urlPreview"
          title={t('settings.general.messages.urlPreview')}
        />
        <ThreadLayoutTile />
      </SettingsSection>
      <UserPack onViewPack={viewPack} />
      <GlobalPacks onViewPack={viewPack} />
      <ServerPack onViewPack={viewPack} />
    </SettingsPageFrame>
  );
}
