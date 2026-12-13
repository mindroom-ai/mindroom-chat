export const isRelatedAttachmentKey = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.includes('.') &&
  !/\s/.test(value) &&
  !value.startsWith('m.') &&
  !['io.mindroom.submission', '__proto__', 'prototype', 'constructor'].includes(value);
