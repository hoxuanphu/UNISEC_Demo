import { describe, expect, it } from 'vitest';
import { resolveWorkspaceSurface } from './resolveWorkspaceSurface';
import { layerForObjectId } from '../controllers/useWorkspaceSelection';
import { defaultWorkspaceLayers } from '../controllers/useWorkspaceLayers';

const shellFiles = import.meta.glob('./*.tsx', { query: '?raw', import: 'default', eager: true }) as Record<
  string,
  string
>;
const controllerFiles = import.meta.glob('../controllers/*.ts', {
  query: '?raw',
  import: 'default',
  eager: true
}) as Record<string, string>;

describe('T10 role shells and workspace controllers', () => {
  it('defines all five composition shells and all four extracted workspace controllers', () => {
    expect(Object.keys(shellFiles).sort()).toEqual([
      './CitizenShell.tsx',
      './CoordinatorShell.tsx',
      './GisShell.tsx',
      './PublicAlertsShell.tsx',
      './RescueTeamShell.tsx'
    ]);
    expect(Object.keys(controllerFiles).sort()).toEqual([
      '../controllers/index.ts',
      '../controllers/useWorkspaceActions.ts',
      '../controllers/useWorkspaceLayers.ts',
      '../controllers/useWorkspaceSelection.ts',
      '../controllers/useWorkspaceTools.ts'
    ]);
    expect(controllerFiles['../controllers/index.ts']).toContain('useCommuneResponse');
    expect(defaultWorkspaceLayers.roads).toBe(true);
    expect(defaultWorkspaceLayers.aoi).toBe(false);
  });

  it('routes URL mode and identity cleanly to each of the five role shells', () => {
    expect(resolveWorkspaceSurface({ mode: 'drill', search: '?drill=1&workspace=public', role: null })).toBe('public');
    expect(resolveWorkspaceSurface({ mode: 'local', search: '?workspace=public', role: null })).toBe('signin');
    expect(resolveWorkspaceSurface({ mode: 'local', search: '?workspace=geodata', role: null })).toBe('gis');
    expect(resolveWorkspaceSurface({ mode: 'local', search: '?workspace=routes', role: null })).toBe('routes');
    expect(resolveWorkspaceSurface({ mode: 'local', search: '', role: null })).toBe('signin');
    expect(resolveWorkspaceSurface({ mode: 'local', search: '', role: 'resident' })).toBe('citizen');
    expect(resolveWorkspaceSurface({ mode: 'local', search: '', role: 'manager' })).toBe('coordinator');
    expect(resolveWorkspaceSurface({ mode: 'drill', search: '?drill=1&workspace=team', role: 'manager' })).toBe('team');
    // Non-drill mode never enters the localhost drill team shell.
    expect(resolveWorkspaceSurface({ mode: 'local', search: '?workspace=team', role: 'manager' })).toBe('coordinator');
  });

  it('resolves the owning map visibility layer for inspected object IDs', () => {
    const hazards = [
      { id: 'H1', kind: 'landslide' },
      { id: 'H2', kind: 'flood' },
      { id: 'H3', kind: 'bridge' }
    ] as never;
    const sites = [
      { id: 'S1', kind: 'staging' },
      { id: 'S2', kind: 'hlz' }
    ] as never;
    expect(layerForObjectId('device:GPS-AP01', hazards, sites)).toBe('devices');
    expect(layerForObjectId('team:T05', hazards, sites)).toBe('devices');
    expect(layerForObjectId('hazard:H1', hazards, sites)).toBe('landslide');
    expect(layerForObjectId('hazard:H2', hazards, sites)).toBe('flood');
    expect(layerForObjectId('hazard:H3', hazards, sites)).toBe('crossings');
    expect(layerForObjectId('road:R1', hazards, sites)).toBe('roads');
    expect(layerForObjectId('aoi:main', hazards, sites)).toBe('aoi');
    expect(layerForObjectId('poi:S1', hazards, sites)).toBe('staging');
    expect(layerForObjectId('poi:S2', hazards, sites)).toBe('hlz');
  });
});
