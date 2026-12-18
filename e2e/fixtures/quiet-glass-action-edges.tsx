import { Button, Text } from 'folds';
import { ScreenSizeProvider, useScreenSize } from '../../src/app/lib/hooks/useScreenSize';
import { usePageZoom } from '../../src/app/theme/usePageZoom';
import { SequenceCard } from '../../src/app/ui/SequenceCard';
import { SettingTile } from '../../src/app/ui/SettingTile';
import { KitButton } from '../../src/app/ui/kit/Button';
import { SettingsPageFrame } from '../../src/app/ui/settings/SettingsPageFrame';
import '../../src/app/ui/settings/frame.css';

const recordTouchAction = (name: string, isTrusted: boolean) => {
  const { dataset } = document.documentElement;
  dataset.touchAction = `${dataset.touchAction ?? ''}${name}:${String(isTrusted)};`;
};

export function SettingsActionEdges() {
  const size = useScreenSize();
  usePageZoom();
  return (
    <ScreenSizeProvider value={size}>
      <SettingsPageFrame title="Archived rooms" requestClose={() => undefined}>
        <SequenceCard direction="Column" gap="400">
          {['Alder', 'Birch', 'Cedar'].map((name) => (
            <SettingTile
              key={name}
              title={name}
              after={
                <Button
                  size="300"
                  variant="Secondary"
                  fill="Soft"
                  radii="300"
                  aria-label={`Restore ${name}`}
                  onClick={(event) => recordTouchAction(name, event.isTrusted)}
                >
                  <Text size="B300">Restore</Text>
                </Button>
              }
            />
          ))}
          {/* Match the lone small KitButton in GlobalPacks. */}
          <SettingTile
            title="Select Pack"
            after={
              <KitButton
                size="sm"
                onClick={(event) => recordTouchAction('Select', event.isTrusted)}
              >
                Select
              </KitButton>
            }
          />
        </SequenceCard>
      </SettingsPageFrame>
    </ScreenSizeProvider>
  );
}
