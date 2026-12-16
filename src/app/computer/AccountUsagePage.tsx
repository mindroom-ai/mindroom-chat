import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { PersonalCodexSection } from '../usage/PersonalCodexSection';
import { UsagePage } from '../usage/UsagePage';
import { usePersonalCodexAvailability } from './PersonalCodexAvailability';
import { usePersonalCodexUsage } from './usePersonalCodexUsage';

export function AccountUsagePage() {
  const mx = useMatrixClient();
  const { t } = useTranslation();
  const { servers, pending, retry } = usePersonalCodexAvailability();
  const [choice, setChoice] = useState<{ client: typeof mx; key: string }>();
  // Select the authenticated origin or Matrix user, not its current room-bound target.
  const selected = choice?.client === mx ? choice.key : servers[0]?.label;
  const server = servers.find(({ label }) => label === selected);
  const usage = usePersonalCodexUsage(server);
  useEffect(() => {
    if (choice?.client !== mx && selected) setChoice({ client: mx, key: selected });
  }, [choice, mx, selected]);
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
            select={(key) => setChoice({ client: mx, key })}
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
