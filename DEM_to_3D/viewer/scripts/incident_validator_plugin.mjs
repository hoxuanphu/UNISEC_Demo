import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import standaloneCode from 'ajv/dist/standalone/index.js';
import { build } from 'esbuild';

const name = 'virtual:validate-incident';
const root = fileURLToPath(new URL('..', import.meta.url));
const v1SchemaPath = fileURLToPath(new URL('../src/data/incident-v1.schema.json', import.meta.url));
const v2SchemaPath = fileURLToPath(new URL('../src/data/incident-v2.schema.json', import.meta.url));

/** Compile the v1 and v2 incident schemas while building, so phones do not spend half a second on them at start. */
export function incidentValidator() {
  return {
    name: 'incident-validator',
    resolveId: (id) => (id === name ? `\0${name}` : null),
    async load(id) {
      if (id !== `\0${name}`) return null;
      this.addWatchFile(v1SchemaPath);
      this.addWatchFile(v2SchemaPath);
      const ajv = new Ajv({ allErrors: true, strict: true, code: { source: true, esm: true } });
      addFormats(ajv);
      ajv.addSchema(JSON.parse(await readFile(v1SchemaPath, 'utf8')), 'v1');
      ajv.addSchema(JSON.parse(await readFile(v2SchemaPath, 'utf8')), 'v2');
      const compiled = standaloneCode(ajv, { validateV1: 'v1', validateV2: 'v2' });
      const wrapper = `${compiled}
export default function validate(value) {
  const fn = value && typeof value === 'object' && value.schemaVersion === 2 ? validateV2 : validateV1;
  const ok = fn(value);
  validate.errors = fn.errors;
  return ok;
}
validate.errors = null;
`;
      const result = await build({
        stdin: { contents: wrapper, resolveDir: root },
        bundle: true,
        format: 'esm',
        target: 'es2022',
        write: false
      });
      return { code: result.outputFiles[0].text, map: null };
    }
  };
}
