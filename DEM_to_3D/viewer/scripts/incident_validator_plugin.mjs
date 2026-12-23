import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import standaloneCode from 'ajv/dist/standalone/index.js';
import { build } from 'esbuild';

const name = 'virtual:validate-incident';
const root = fileURLToPath(new URL('..', import.meta.url));
const schemaPath = fileURLToPath(new URL('../src/data/incident-v1.schema.json', import.meta.url));

/** Compile the incident schema while building, so phones do not spend half a second on it at start. */
export function incidentValidator() {
  return {
    name: 'incident-validator',
    resolveId: (id) => (id === name ? `\0${name}` : null),
    async load(id) {
      if (id !== `\0${name}`) return null;
      this.addWatchFile(schemaPath);
      const ajv = new Ajv({ allErrors: true, strict: true, code: { source: true, esm: true } });
      addFormats(ajv);
      const validate = ajv.compile(JSON.parse(await readFile(schemaPath, 'utf8')));
      const result = await build({
        stdin: { contents: standaloneCode(ajv, validate), resolveDir: root },
        bundle: true,
        format: 'esm',
        target: 'es2022',
        write: false
      });
      return { code: result.outputFiles[0].text, map: null };
    }
  };
}
