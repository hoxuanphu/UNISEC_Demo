/** The only Node functions tests use; the full Node types would leak into browser code. */
declare module 'node:fs' {
  export function existsSync(path: URL): boolean;
  export function readFileSync(path: URL): Uint8Array;
}
