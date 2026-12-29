// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { getDefaultStore } from 'jotai';
import { afterEach, expect, it } from 'vitest';
import { settingsAtom } from '../preferences/settings';
import { applyGlassBlur, useGlassBlur } from './useGlassBlur';

const store = getDefaultStore();
const setBlur = (glassBlur: number) =>
  store.set(settingsAtom, { ...store.get(settingsAtom), glassBlur });
const inlineScale = (doc: Document) =>
  doc.documentElement.style.getPropertyValue('--glass-blur-scale');

afterEach(() => {
  cleanup();
  setBlur(100);
  localStorage.clear();
});

it('applies a sanitized scale to the supplied document without affecting the current one', () => {
  const doc = document.implementation.createHTMLDocument();
  applyGlassBlur(doc, 126.6);
  expect(inlineScale(doc)).toBe('1.27');
  expect(inlineScale(document)).toBe('');
  applyGlassBlur(doc, NaN);
  expect(inlineScale(doc)).toBe('');
});

it('tracks the device setting including zero, removes the default inline style, and cleans up', () => {
  setBlur(150);
  const { unmount } = renderHook(useGlassBlur);
  expect(inlineScale(document)).toBe('1.5');
  act(() => setBlur(0));
  expect(inlineScale(document)).toBe('0');
  act(() => setBlur(100));
  expect(inlineScale(document)).toBe('');
  act(() => setBlur(200));
  expect(inlineScale(document)).toBe('2');
  unmount();
  expect(inlineScale(document)).toBe('');
});
