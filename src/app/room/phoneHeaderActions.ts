import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useResizeObserver } from '../lib/hooks/useResizeObserver';

const NAME_RESERVE = 120;
const DEFAULT_BUTTON_WIDTH = 40;
const MAX_SLOTS = 3;
const PRIORITY = ['subagents', 'schedules', 'members', 'canvas', 'computer', 'pins'];

export function getPhoneHeaderSlots(
  contentWidth: number,
  mandatoryWidth: number,
  slotWidth: number
): number {
  // A hidden or unmeasured header (including jsdom) leaves all optional actions in the menu.
  if (contentWidth <= 0 || slotWidth <= 0) return 0;
  const slots = Math.floor((contentWidth - mandatoryWidth - NAME_RESERVE) / slotWidth);
  return Math.min(MAX_SLOTS, Math.max(0, slots));
}

/** Priority decides who gets a slot, not the order in which the header draws them. */
export function selectPhoneHeaderActions(
  slots: number,
  eligibleIds: readonly string[]
): ReadonlySet<string> {
  return new Set(PRIORITY.filter((id) => eligibleIds.includes(id)).slice(0, slots));
}

const MORE_SELECTOR = '[data-room-more-options]';
const pixels = (value: string) => Number.parseFloat(value) || 0;
let lastMeasuredPhoneSlots: { width: number; key: string; slots: number } | undefined;

export function useRoomHeaderSlots(phone: boolean, passive = false, fixedPluginSlots = 0) {
  const headerRef = useRef<HTMLElement>(null);
  const callGroupRef = useRef<HTMLDivElement>(null);
  const tailRef = useRef<HTMLDivElement>(null);
  const [slots, setSlots] = useState(() => {
    if (!phone) return Infinity;
    return typeof window !== 'undefined' && lastMeasuredPhoneSlots?.width === window.innerWidth
      ? lastMeasuredPhoneSlots.slots
      : 0;
  });
  const measure = useCallback(
    (force = false) => {
      if (passive) return;
      const header = headerRef.current;
      const tail = tailRef.current;
      const more = tail?.querySelector<HTMLElement>(MORE_SELECTOR);
      if (!header || !tail || !more) return;
      const width = window.innerWidth;
      const containerWidth = header.clientWidth;
      // On phones the tail is fixed; its cache also accounts for app zoom and fractional widths.
      const key = phone
        ? `${fixedPluginSlots}:${containerWidth}:${tail.offsetWidth}:${more.offsetWidth}:${callGroupRef.current?.offsetWidth ?? 0}:${window.devicePixelRatio}:${document.documentElement.style.fontSize}`
        : '';
      const cached = lastMeasuredPhoneSlots;
      if (phone && !force && cached?.width === width && cached.key === key) {
        setSlots(cached.slots);
        return;
      }
      const headerStyle = getComputedStyle(header);
      const contentWidth =
        containerWidth -
        pixels(headerStyle.paddingInlineStart) -
        pixels(headerStyle.paddingInlineEnd);
      const gap = pixels(getComputedStyle(tail).columnGap);
      // More, the fixed row plugins and the optional shortcuts all have the same rem-sized box.
      const buttonWidth = more.getBoundingClientRect().width;
      const slotWidth = buttonWidth + gap;
      const callWidth = callGroupRef.current?.getBoundingClientRect().width ?? 0;
      const tailWidth = phone
        ? tail.getBoundingClientRect().width
        : buttonWidth + fixedPluginSlots * slotWidth;
      const mandatoryWidth = tailWidth + (callWidth > 0 ? callWidth + gap : 0);
      // At 100%, the desktop reserve includes the 36 px avatar and its 12 px gap.
      const identityWidth = (NAME_RESERVE / DEFAULT_BUTTON_WIDTH) * buttonWidth;
      const next = phone
        ? getPhoneHeaderSlots(contentWidth, mandatoryWidth, slotWidth)
        : contentWidth > 0 && buttonWidth > 0
          ? Math.max(0, Math.floor((contentWidth - mandatoryWidth - identityWidth) / slotWidth))
          : Infinity;
      if (phone && containerWidth > 0 && slotWidth > 0) {
        lastMeasuredPhoneSlots = { width, key, slots: next };
      }
      setSlots(next);
    },
    [fixedPluginSlots, passive, phone]
  );
  useLayoutEffect(() => {
    measure();
    if (passive) return undefined;
    const onResize = () => measure();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [measure, passive]);
  // The phone tail is fixed; on desktop only observe More, not its optional neighbours.
  // The call group observes zero width too, while the call controls are suspended or unavailable.
  const observedElements = useCallback(
    () =>
      !passive
        ? [
            headerRef.current,
            callGroupRef.current,
            phone ? tailRef.current : tailRef.current?.querySelector<HTMLElement>(MORE_SELECTOR),
          ].filter((element): element is HTMLElement => element != null)
        : [],
    [passive, phone]
  );
  const observedWidths = useRef(new WeakMap<Element, number>());
  useResizeObserver((entries) => {
    // A real resize can cross a slot threshold even within one rounded offsetWidth.
    let changed = false;
    for (const { target, contentRect } of entries) {
      const previous = observedWidths.current.get(target);
      changed ||= previous !== undefined && previous !== contentRect.width;
      observedWidths.current.set(target, contentRect.width);
    }
    measure(changed);
  }, observedElements);
  return { slots: phone ? Math.min(MAX_SLOTS, slots) : slots, headerRef, callGroupRef, tailRef };
}
