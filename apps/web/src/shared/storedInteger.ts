export interface IntegerStorage {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
}

export interface IntegerRange {
  readonly minimum: number;
  readonly maximum: number;
}

// Writes store a plain decimal integer, so any other value in the record is not one.
const storedIntegerPattern = /^-?\d+$/u;

// A stored record is read whole and accepted only within the range. A partial
// parse would turn "300px" into a number, and clamping would turn a record nobody
// could have written into a plausible one; both hide a corrupt record.
export function readStoredInteger(
  storageKey: string,
  range: IntegerRange,
  fallback: number,
  storage: IntegerStorage | undefined = browserLocalStorage(),
): number {
  let storedText: string | null | undefined;
  try {
    storedText = storage?.getItem(storageKey);
  } catch {
    return fallback;
  }
  const recordText = storedText ?? "";
  const parsedValue = storedIntegerPattern.test(recordText) ? Number(recordText) : Number.NaN;
  return Number.isInteger(parsedValue) && parsedValue >= range.minimum && parsedValue <= range.maximum
    ? parsedValue
    : fallback;
}

export function writeStoredInteger(
  storageKey: string,
  value: number,
  storage: IntegerStorage | undefined = browserLocalStorage(),
): void {
  try {
    storage?.setItem(storageKey, String(value));
  } catch {
    return;
  }
}

function browserLocalStorage(): IntegerStorage | undefined {
  try {
    if (typeof window === "undefined") {
      return undefined;
    }
    return window.localStorage;
  } catch {
    return undefined;
  }
}
