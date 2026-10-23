import { Curve } from './config';

export type Random = () => number;

function draw(random: Random): number {
  const value = random();
  if (!Number.isFinite(value) || value < 0 || value >= 1)
    throw new Error('Random source must return a number in [0, 1)');
  return value;
}

/** Delay in milliseconds; one draw per newly armed timer, never per tick. */
export function responseDelay(
  curve: Curve,
  rank: number,
  count: number,
  random: Random,
): number {
  if (
    !Number.isInteger(count) ||
    count < 1 ||
    !Number.isInteger(rank) ||
    rank < 1 ||
    rank > count
  )
    throw new Error('Invalid queue position');
  const fraction =
    count === 1
      ? 0
      : Math.pow(Math.log(count / rank) / Math.log(count), curve.shape);
  const fuzz = curve.fuzz_seconds
    ? (2 * draw(random) - 1) * curve.fuzz_seconds
    : 0;
  return Math.ceil(
    Math.max(
      0,
      curve.base_seconds - curve.max_discount_seconds * fraction + fuzz,
    ) * 1000,
  );
}

export function proactivePeriod(
  range: [number, number],
  random: Random,
): number {
  const seconds =
    range[0] === range[1]
      ? range[0]
      : range[0] + draw(random) * (range[1] - range[0]);
  return Math.ceil(seconds * 1000);
}
