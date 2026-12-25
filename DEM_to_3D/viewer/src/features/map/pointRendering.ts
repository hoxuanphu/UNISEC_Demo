import { storageKeys } from '../../shared/storage/storageKeys';
export type PointRenderingMode = 'group' | 'individual';
export const pointRenderingKey = storageKeys.pointRendering;

export function pointRenderingMode(value: unknown): PointRenderingMode {
  return value === 'individual' ? 'individual' : 'group';
}
