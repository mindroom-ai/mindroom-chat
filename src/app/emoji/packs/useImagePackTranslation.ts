import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import base from '../../i18n/imagePackContent.en.json';
import additions from '../../i18n/imagePackContent.additions.en.json';

const english = { ...base, ...additions };

// The English group ships with the editor. Other languages still use the app's regular catalogs.
export const imagePackText = (t: TFunction, key: keyof typeof english): string =>
  t(`sharedUi.imagePackContent.${key}`, { defaultValue: english[key] });

export function useImagePackTranslation() {
  const { t } = useTranslation();
  return { t, packText: (key: keyof typeof english) => imagePackText(t, key) };
}
