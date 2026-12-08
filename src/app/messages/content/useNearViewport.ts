import { type RefObject, useEffect, useState } from 'react';

/** Once the attachment approaches its scroll viewport, allow it to load. */
export function useNearViewport(ref: RefObject<HTMLElement | null>, enabled: boolean) {
  const [near, setNear] = useState(() => typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    const element = ref.current;
    if (!enabled || near || !element) return undefined;
    let root = element.parentElement;
    while (root && !/^(auto|scroll|overlay)$/.test(getComputedStyle(root).overflowY)) {
      root = root.parentElement;
    }
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return;
        observer.disconnect();
        setNear(true);
      },
      { root, rootMargin: '1200px 0px' }
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [enabled, near, ref]);
  return near;
}
