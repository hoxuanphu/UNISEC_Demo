import { describe, expect, it } from 'vitest';
import { defaultMapMode } from './defaultMapMode';

const desktop = { search: '' };

describe('defaultMapMode', () => {
  it('opens the operational map in 2D', () => {
    expect(defaultMapMode(desktop)).toBe('2d');
    expect(defaultMapMode({ search: '?offline=1' })).toBe('2d');
  });
  it('ignores unknown view modes', () => {
    expect(defaultMapMode({ search: '?map=invalid' })).toBe('2d');
  });
  it('honours an explicit map parameter', () => {
    expect(defaultMapMode({ ...desktop, search: '?map=2d' })).toBe('2d');
    expect(defaultMapMode({ ...desktop, search: '?map=3d' })).toBe('3d');
  });
});
