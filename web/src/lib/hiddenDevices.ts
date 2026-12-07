import { useCallback, useState } from 'react';

const KEY = 'vesper.hiddenDevices';

function read(): string[] {
  try {
    const v = JSON.parse(window.localStorage.getItem(KEY) ?? '[]') as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/** iPhones the user chose to hide in Vesper. This only affects this browser; the device stays registered with Apple. */
export function useHiddenDevices() {
  const [hidden, setHidden] = useState<string[]>(read);
  const toggle = useCallback((udid: string) => {
    const key = udid.toLowerCase();
    setHidden((cur) => {
      const next = cur.includes(key) ? cur.filter((x) => x !== key) : [...cur, key];
      window.localStorage.setItem(KEY, JSON.stringify(next));
      return next;
    });
  }, []);
  const isHidden = useCallback((udid: string) => hidden.includes(udid.toLowerCase()), [hidden]);
  const restoreAll = useCallback(() => {
    window.localStorage.setItem(KEY, '[]');
    setHidden([]);
  }, []);
  return { isHidden, toggle, count: hidden.length, restoreAll };
}
