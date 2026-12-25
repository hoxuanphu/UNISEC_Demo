import { describe, expect, it } from 'vitest';
import { overviewBounds } from './overviewBounds';

describe('overview geographic context', () => {
  it('keeps a main-map view larger than the commune completely inside the overview', () => {
    expect(
      overviewBounds(
        [
          [21.7, 104],
          [21.72, 104.03]
        ],
        [
          [21.5, 103.9],
          [21.9, 104.2]
        ]
      )
    ).toEqual([
      [21.5, 103.9],
      [21.9, 104.2]
    ]);
  });
  it('keeps the operational context when zooming in or panning away', () => {
    expect(
      overviewBounds(
        [
          [21.7, 104],
          [21.8, 104.1]
        ],
        [
          [21.74, 104.04],
          [21.75, 104.05]
        ]
      )
    ).toEqual([
      [21.7, 104],
      [21.8, 104.1]
    ]);
    expect(
      overviewBounds(
        [[21.7, 104]],
        [
          [21.9, 104.2],
          [22, 104.3]
        ]
      )
    ).toEqual([
      [21.7, 104],
      [22, 104.3]
    ]);
  });
  it('handles a single location and invalid points without a world-sized fallback', () => {
    expect(overviewBounds([])).toBeNull();
    expect(
      overviewBounds([
        [NaN, 104],
        [90, 104]
      ])
    ).toBeNull();
    overviewBounds([[21.7, 104]])!.forEach((point) => expect(point.every(Number.isFinite)).toBe(true));
    expect(overviewBounds([[21.7, 104]])![0][0]).toBeLessThan(21.7);
  });
  it('handles a detailed network without exceeding the function argument limit', () => {
    const points = Array.from({ length: 150_000 }, (_, index) => [21 + index / 1_000_000, 104] as const);
    const bounds = overviewBounds(points)!;
    expect(bounds[0][0]).toBe(21);
    expect(bounds[1][0]).toBe(points.at(-1)![0]);
  });
});
