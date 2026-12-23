/** Milliseconds per CF time unit, for those a yearly axis might use. */
const UNIT_MS: Record<string, number> = {
  nanoseconds: 1e-6, microseconds: 1e-3, milliseconds: 1,
  seconds: 1e3, minutes: 6e4, hours: 36e5, days: 864e5,
};

/**
 * Turn a store's time coordinate into calendar years.
 *
 * @param values - The coordinate's values.
 * @param units - Its CF `units` attribute, e.g. `nanoseconds since 1970-01-01`.
 *   Without one the values are taken to be years already.
 */
export function decodeYears(values: ArrayLike<number | bigint>, units?: unknown): number[] {
  const years = Array.from(values, Number);
  const m = typeof units === 'string' ? /^(\w+) since (\d{4}-\d{2}-\d{2})/.exec(units) : null;
  if (!m) return years;
  const unit = UNIT_MS[m[1]];
  if (!unit) throw new Error(`Unsupported time units: ${units}`);
  const epoch = Date.parse(`${m[2]}T00:00:00Z`);
  return years.map(v => new Date(epoch + v * unit).getUTCFullYear());
}
