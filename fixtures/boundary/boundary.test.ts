import { expect, test } from 'vitest';
import { coveredLabel, direction, distanceLabel } from './boundary.js';

test('distance at 3', () => expect(distanceLabel(3)).toBe('short'));
test('distance at 7', () => expect(distanceLabel(7)).toBe('long'));
test('covered below at 3', () => expect(coveredLabel(3)).toBe('short'));
test('covered boundary at 5', () => expect(coveredLabel(5)).toBe('long'));
test('covered above at 7', () => expect(coveredLabel(7)).toBe('long'));
test('direction reverse at -1', () => expect(direction(-1)).toBe('reverse'));
test('direction forward at 1', () => expect(direction(1)).toBe('forward'));

