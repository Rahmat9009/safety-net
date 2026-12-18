// local-fixture: intentionally incorrect E07 candidate, never a live target.
export function direction(seconds: number): string {
  return seconds <= 0 ? 'reverse' : 'forward';
}
