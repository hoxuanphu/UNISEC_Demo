/**
 * Every name this app writes to browser storage. Changing one loses what people already saved,
 * so a new format gets a new version suffix and a migration.
 */
export const storageKeys = {
  // Preferences of this device. They stay here when records move to a server.
  locale: 'dear.locale',
  theme: 'dear.theme',
  fontChoice: 'dear.font-choice',
  pointRendering: 'dear.map.point-rendering.v1',
  landslideOpacity: 'dear.landslide-fill-opacity.v1',
  panelWidth: 'dear.panel-width',
  geodataPanelWidth: 'dear.geodata.panel-width',
  panelPosition: (panel: string) => `dear.panel-position.${panel}`,
  imagerySelection: 'dear.imagery-selection.v1',
  notificationsRead: (triggeredAt: string) => `dear.notification-read.v1:${triggeredAt}`,
  // Demo session and simulated movement.
  demoSession: 'dear.demo-session.v1',
  deviceClock: (plan: string) => `dear.device-clock.v1:${plan}`,
  residentLocation: (networkId: string) => `dear.resident-location.v1:${networkId}`,
  // Shared records, to be kept by the backend.
  publishedGis: 'dear.gis.v2',
  signals: (datasetVersion: string) => `dear.signals.v1:${datasetVersion}`,
  pendingSOS: (version: string, owner: string) => `dear.pending-sos.v1:${version}:${owner}`,
  responseWork: (datasetVersion: string) => `dear.response-work.v1:${datasetVersion}`,
  scenarioRevision: (datasetVersion: string) => `dear.scenario-revision.v1:${datasetVersion}`,
  rescueOrder: (networkId: string) => `dear.rescue-order.v1:${networkId}`,
  residentGuidance: (networkId: string) => `dear.resident-guidance.v1:${networkId}`,
  // Read once, then replaced by `publishedGis`.
  legacyRecords: 'dear.geodata.v1',
  legacyScenarioEdits: 'dear.scenario-edits.v1:',
  legacyScenarioLabels: (datasetVersion: string) => `dear.scenario-labels.v1:${datasetVersion}`
} as const;
