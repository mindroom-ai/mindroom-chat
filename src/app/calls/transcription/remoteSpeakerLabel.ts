import type { TFunction } from 'i18next';

export const remoteSpeakerLabel = (t: TFunction, remoteSpeaker: number | undefined): string =>
  remoteSpeaker === undefined
    ? t('featureUi.calls.external.others')
    : t('featureUi.calls.external.remoteSpeaker', { number: remoteSpeaker });
