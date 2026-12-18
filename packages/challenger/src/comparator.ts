/** Pin collation and break ties between distinct but canonically equivalent strings. */
export function compareCanonicalText(a: string, b: string): number {
  return a.localeCompare(b, 'en') || (a < b ? -1 : Number(a > b));
}

export function compareValues(expected: unknown, actual: unknown): { equal: boolean; reason?: string } {
  // Check Date instances
  if (expected instanceof Date && actual instanceof Date) {
    const expTime = expected.getTime();
    const actTime = actual.getTime();
    const expInvalid = Number.isNaN(expTime);
    const actInvalid = Number.isNaN(actTime);
    if (expInvalid && actInvalid) {
      return { equal: true };
    }
    if (expInvalid !== actInvalid || expTime !== actTime) {
      const expStr = expInvalid ? 'Invalid Date' : expected.toISOString();
      const actStr = actInvalid ? 'Invalid Date' : actual.toISOString();
      return {
        equal: false,
        reason: `Date timestamp mismatch: expected ${expStr} (${expTime}), got ${actStr} (${actTime})`,
      };
    }
    return { equal: true };
  }
  if (expected instanceof Date || actual instanceof Date) {
    return {
      equal: false,
      reason: `Type mismatch: expected ${Object.prototype.toString.call(expected)}, got ${Object.prototype.toString.call(actual)}`,
    };
  }

  // Check Error instances
  if (expected instanceof Error && actual instanceof Error) {
    if (expected.constructor !== actual.constructor || expected.message !== actual.message) {
      return {
        equal: false,
        reason: `Error mismatch: expected ${expected.constructor.name}: "${expected.message}", got ${actual.constructor.name}: "${actual.message}"`,
      };
    }
    return { equal: true };
  }
  if (expected instanceof Error || actual instanceof Error) {
    return {
      equal: false,
      reason: `Type mismatch: expected ${Object.prototype.toString.call(expected)}, got ${Object.prototype.toString.call(actual)}`,
    };
  }

  // Check Object.is for primitives and reference equality
  if (Object.is(expected, actual)) {
    return { equal: true };
  }

  // Check types or null vs undefined
  if (expected === null || actual === null || typeof expected !== 'object' || typeof actual !== 'object') {
    return {
      equal: false,
      reason: `Value mismatch: expected ${String(expected)}, got ${String(actual)}`,
    };
  }

  // Arrays
  const expIsArray = Array.isArray(expected);
  const actIsArray = Array.isArray(actual);
  if (expIsArray !== actIsArray) {
    return {
      equal: false,
      reason: `Type mismatch: expected array ${expIsArray}, got array ${actIsArray}`,
    };
  }

  if (expIsArray && actIsArray) {
    const expArr = expected as unknown[];
    const actArr = actual as unknown[];
    if (expArr.length !== actArr.length) {
      return {
        equal: false,
        reason: `Array length mismatch: expected ${expArr.length}, got ${actArr.length}`,
      };
    }
    for (let i = 0; i < expArr.length; i++) {
      const res = compareValues(expArr[i], actArr[i]);
      if (!res.equal) {
        return {
          equal: false,
          reason: `Array index [${i}] mismatch: ${res.reason}`,
        };
      }
    }
    return { equal: true };
  }

  // Plain objects
  const expKeys = Object.keys(expected as Record<string, unknown>).sort(compareCanonicalText);
  const actKeys = Object.keys(actual as Record<string, unknown>).sort(compareCanonicalText);
  if (expKeys.length !== actKeys.length) {
    return {
      equal: false,
      reason: `Object key count mismatch: expected ${expKeys.length}, got ${actKeys.length}`,
    };
  }
  for (let i = 0; i < expKeys.length; i++) {
    if (expKeys[i] !== actKeys[i]) {
      return {
        equal: false,
        reason: `Object key mismatch: expected key "${expKeys[i]}", got "${actKeys[i]}"`,
      };
    }
  }

  for (const key of expKeys) {
    const res = compareValues(
      (expected as Record<string, unknown>)[key],
      (actual as Record<string, unknown>)[key]
    );
    if (!res.equal) {
      return {
        equal: false,
        reason: `Object property "${key}" mismatch: ${res.reason}`,
      };
    }
  }

  return { equal: true };
}
