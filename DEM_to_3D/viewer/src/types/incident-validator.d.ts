/** Generated from incident-v1.schema.json by scripts/incident_validator_plugin.mjs. */
declare module 'virtual:validate-incident' {
  type Failure = { instancePath: string; message?: string };
  const validate: ((value: unknown) => value is import('../data/incidentPacket').IncidentPacket) & {
    errors?: Failure[] | null;
  };
  export default validate;
}
declare module '*/incident_validator_plugin.mjs' {
  export function incidentValidator(): import('vite').Plugin;
}
