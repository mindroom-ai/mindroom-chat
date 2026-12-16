import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { PersonalCodexSection } from '../usage/PersonalCodexSection';
import { UsagePage } from '../usage/UsagePage';
import { usePersonalCodexAvailability } from './PersonalCodexAvailability';
import { usePersonalCodexUsage } from './usePersonalCodexUsage';

export function AccountUsagePage() {
  const { t } = useTranslation();
  const { servers, pending, retry, selectedLabel, select } = usePersonalCodexAvailability();
  // Select the authenticated origin or Matrix user, not its current room-bound target.
  const selected = selectedLabel ?? servers[0]?.label;
  const server = servers.find(({ label }) => label === selected);
  const usage = usePersonalCodexUsage(server);
  useEffect(() => {
    if (!selectedLabel && selected) select(selected);
  }, [selectedLabel, select, selected]);
  return (
    <UsagePage
      personalLoading={pending}
      retryPersonal={retry}
      renderPersonal={(retryOrganization) =>
        servers.length || selected ? (
          <PersonalCodexSection
            {...usage}
            refresh={() => {
              retryOrganization();
              retry?.();
              if (server) usage.refresh();
            }}
            selected={selected}
            select={select}
            options={servers.map(({ label, targetKey }) => ({
              value: label,
              label:
                targetKey === label
                  ? label
                  : t('mindroomUi.personalCodex.matrixServer', { agent: label }),
            }))}
          />
        ) : undefined
      }
    />
  );
}
