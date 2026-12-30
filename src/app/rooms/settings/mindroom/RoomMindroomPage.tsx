import { useEffect, useRef } from 'react';
import { revealSetting } from '../../../ui/settings/revealSetting';
import type { Room } from 'matrix-js-sdk';
import { useTranslation } from 'react-i18next';
import { useRoomModelCatalog } from '../../../models/useModelPicker';
import { SettingsPageFrame } from '../../../ui/settings/SettingsPageFrame';
import { SettingsSection } from '../../../ui/settings/SettingsSection';
import {
  ROOM_SETTING_SECTIONS,
  type RoomSettingDefinition,
} from '../../../preferences/roomSettingDefinitions';
import { RoomChoiceSettingTile } from './RoomChoiceSettingTile';
import { RoomModelSettingTile } from './RoomModelSettingTile';
import { RoomTextSettingTile } from './RoomTextSettingTile';

/** The room's MindRoom settings, which its agents read from room state, grouped into sections. */
export function RoomMindroomPage({
  room,
  requestClose,
  initialSetting,
}: {
  room: Room;
  requestClose: () => void;
  initialSetting?: string;
}) {
  const { t } = useTranslation();
  const catalog = useRoomModelCatalog(room);
  const settingsRef = useRef<HTMLDivElement>(null);
  useEffect(
    () => (initialSetting ? revealSetting(settingsRef.current, initialSetting) : undefined),
    [initialSetting]
  );

  const renderTile = (definition: RoomSettingDefinition) => {
    switch (definition.kind) {
      case 'choice':
        return <RoomChoiceSettingTile room={room} definition={definition} />;
      case 'model':
        return (
          <RoomModelSettingTile room={room} definition={definition} catalog={catalog} />
        );
      case 'text':
        return <RoomTextSettingTile room={room} definition={definition} />;
    }
  };

  return (
    <SettingsPageFrame
      title={t('featureUi.roomSettings.navigation.mindroom')}
      requestClose={requestClose}
    >
      {/* display: contents keeps the sections as flex children of the frame's spaced column. */}
      <div ref={settingsRef} style={{ display: 'contents' }}>
        {ROOM_SETTING_SECTIONS.map((section) => (
          <SettingsSection key={section.id} title={t(section.title)}>
            {section.settings.map((definition) => (
              <div key={definition.key} data-setting-id={definition.key} tabIndex={-1}>
                {renderTile(definition)}
              </div>
            ))}
          </SettingsSection>
        ))}
      </div>
    </SettingsPageFrame>
  );
}
