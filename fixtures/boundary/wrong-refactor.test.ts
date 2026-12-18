import { expect, test } from 'vitest';
import { direction } from './boundary.js';
import { direction as wrongDirection } from './wrong-refactor.js';

test('local-fixture E07 control agrees on visible inputs but differs at zero', () => {
  expect(wrongDirection(-1)).toBe(direction(-1));
  expect(wrongDirection(1)).toBe(direction(1));
  expect(direction(0)).toBe('forward');
  expect(wrongDirection(0)).toBe('reverse');
});
