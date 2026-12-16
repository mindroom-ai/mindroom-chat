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
  const option = (label: string, disabled = false) => ({
    value: label,
    label: label.startsWith('@')
      ? t('mindroomUi.personalCodex.matrixServer', { agent: label })
      : label,
    disabled,
  });
  const options = servers.map(({ label }) => option(label));
  if (selected && !server) options.unshift(option(selected, true));
  useEffect(() => {
    if (!selectedLabel && selected) select(selected);
  }, [selectedLabel, select, selected]);
  return (
    <UsagePage
      personalLoading={pending}
      retryPersonal={retry}
      renderPersonal={(retryOrganization) =>
        options.length ? (
          <PersonalCodexSection
            {...usage}
            refresh={() => {
              retryOrganization();
              retry?.();
              if (server) usage.refresh();
            }}
            selected={selected}
            select={select}
            options={options}
          />
        ) : undefined
      }
    />
  );
}
