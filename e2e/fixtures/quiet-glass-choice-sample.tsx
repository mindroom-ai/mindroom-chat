import { useState } from 'react';
import { Box, Button, Switch as LegacySwitch, Text } from 'folds';
import { Checkbox } from '../../src/app/ui/kit/Checkbox';
import { Switch } from '../../src/app/ui/kit/Switch';

export function ChoiceSample({ legacySwitch }: { legacySwitch: boolean }) {
  const [notifications, setNotifications] = useState(false);
  const [status, setStatus] = useState<string>();
  return (
    <form
      style={{ padding: '1rem' }}
      onSubmit={(event) => {
        event.preventDefault();
        setStatus(
          new FormData(event.currentTarget).has('shareTrailMap')
            ? 'Choices saved'
            : 'Trail map consent missing'
        );
      }}
    >
      <Box direction="Column" gap="200" alignItems="Start">
        <Text as="label" size="T300">
          <Checkbox name="shareTrailMap" required /> Share the trail map
        </Text>
        <Box gap="200" alignItems="Center">
          <Text as="label" htmlFor="sample-notifications" size="T300">
            Trail notifications
          </Text>
          {legacySwitch ? (
            <LegacySwitch
              id="sample-notifications"
              value={notifications}
              onChange={setNotifications}
            />
          ) : (
            <Switch id="sample-notifications" checked={notifications} onChange={setNotifications} />
          )}
        </Box>
        <Switch aria-label="Managed notifications" checked={false} disabled />
        <Button type="submit" variant="Primary">
          Save choices
        </Button>
        {status && <Text role="status">{status}</Text>}
      </Box>
    </form>
  );
}
