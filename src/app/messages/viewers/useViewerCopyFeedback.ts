import { useCallback, useEffect, useRef, useState } from 'react';
import { copyToClipboard } from '../../lib/dom';

const COPIED_ITEM_MS = 1500;

export const useCopyFeedback = (resetKey: string) => {
  const [copied, setCopied] = useState<{ key: string; id: string } | null>(null);
  const keyRef = useRef(resetKey);
  keyRef.current = resetKey;
  const tokenRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    tokenRef.current += 1;
    if (timerRef.current) clearTimeout(timerRef.current);
    setCopied((prev) => (prev?.key === resetKey ? prev : null));
    return () => {
      tokenRef.current += 1;
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [resetKey]);

  const copy = useCallback((id: string, text: string, el: Element, ms = COPIED_ITEM_MS) => {
    const key = keyRef.current;
    const token = (tokenRef.current += 1);
    void copyToClipboard(text, el).then(
      (ok) => {
        if (!ok || tokenRef.current !== token || keyRef.current !== key) return;
        setCopied({ key, id });
        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => setCopied(null), ms);
      },
      () => undefined
    );
  }, []);

  return { copiedId: copied?.key === resetKey ? copied.id : null, copy };
};
