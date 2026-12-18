// local-fixture: synthetic controls only; never a live target.
export function distanceLabel(seconds: number): string {
  return seconds < 5 ? 'short' : 'long';
}

export function coveredLabel(seconds: number): string {
  return seconds < 5 ? 'short' : 'long';
}

export function direction(seconds: number): string {
  return seconds < 0 ? 'reverse' : 'forward';
}
