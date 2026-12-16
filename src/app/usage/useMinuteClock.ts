import { useEffect, useState } from 'react';

const COUNTDOWN_TICK_MS = 60_000;

export const useMinuteClock = (active: boolean, resetKey?: string): number => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    if (!active) return undefined;
    const id = window.setInterval(() => setNow(Date.now()), COUNTDOWN_TICK_MS);
    return () => window.clearInterval(id);
  }, [active, resetKey]);
  return now;
};
