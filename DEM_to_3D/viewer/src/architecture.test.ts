import { describe, expect, it } from 'vitest';

/** Import directions from docs/architecture/source-structure.md. */
const sources = import.meta.glob('./**/*.{ts,tsx}', { query: '?raw', import: 'default', eager: true }) as Record<
  string,
  string
>;
const files = new Map(
  Object.entries(sources)
    .map(([path, text]) => [path.slice(2), text])
    .filter(([path]) => !path.includes('.test.')) as Array<[string, string]>
);

type Import = { from: string; to: string; typeOnly: boolean };
function importsOf(from: string, text: string): Import[] {
  const folder = from.split('/').slice(0, -1);
  const resolveTarget = (name: string) => {
    if (!name.startsWith('.')) return name;
    const path = [...folder];
    for (const part of name.split('/'))
      if (part === '..') path.pop();
      else if (part !== '.') path.push(part);
    const base = path.join('/');
    return [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`].find((item) => files.has(item)) ?? base;
  };
  const staticImports: Import[] = [
    ...text.matchAll(/^\s*(?:import|export)\s+(type\s)?(?:[^'";]*?\sfrom\s+)?['"]([^'"]+)['"]/gm)
  ].map(([, type, name]) => ({ from, to: resolveTarget(name), typeOnly: !!type }));
  // Also capture dynamic import('...') and inline type import('...') expressions.
  const dynamicImports: Import[] = [...text.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)].map(([, name]) => ({
    from,
    to: resolveTarget(name),
    typeOnly: true
  }));
  return [...staticImports, ...dynamicImports];
}
const imports = [...files].flatMap(([path, text]) => importsOf(path, text));
const under = (path: string, ...folders: string[]) => folders.some((folder) => path.startsWith(`${folder}/`));
const broken = (rule: (item: Import) => boolean) => imports.filter(rule).map((item) => `${item.from} -> ${item.to}`);

describe('import directions', () => {
  it('tracks remaining renderer and legacy panel dependencies during migration', () => {
    const legacy = (root: string) => imports.filter((x) => under(x.from, root) && under(x.to, 'features'));
    expect(legacy('terrain')).toEqual([]);
    expect([...files.keys()].filter((path) => under(path, 'components/dear'))).toEqual([]);
    // T11 lock: direct Leaflet imports and raw `leaflet` namespace re-exports are forbidden outside map-engine/leaflet/.
    expect(
      broken((x) => !under(x.from, 'map-engine/leaflet') && (x.to === 'leaflet' || x.to.startsWith('leaflet/')))
    ).toEqual([]);
    const rawLeafletReexport = [...files].filter(
      ([path, text]) => under(path, 'map-engine/leaflet') && /\bexport\s+const\s+leaflet\b/.test(text)
    );
    expect(rawLeafletReexport.map(([path]) => path)).toEqual([]);
    const rawLeafletBypass = [...files].filter(
      ([path, text]) => !under(path, 'map-engine/leaflet') && /\bleaflet\s+as\s+L\b/.test(text)
    );
    expect(rawLeafletBypass.map(([path]) => path)).toEqual([]);
    // T11 lock: only LeafletEngine.ts may instantiate L.map(...).
    const directLMap = [...files].filter(
      ([path, text]) => path !== 'map-engine/leaflet/LeafletEngine.ts' && /\bL\.map\s*\(/.test(text)
    );
    expect(directLMap.map(([path]) => path)).toEqual([]);
    // T12 lock: Three.js WebGLRenderer and MapControls instantiation live only in map-engine/three/.
    const directThreeEngine = [...files].filter(
      ([path, text]) =>
        !under(path, 'map-engine/three') &&
        (/\bnew\s+(?:THREE\.)?WebGLRenderer\s*\(/.test(text) || /\bnew\s+(?:Three)?MapControls\s*\(/.test(text))
    );
    expect(directThreeEngine.map(([path]) => path)).toEqual([]);
    // T11/T12 lock: map-engine must stay independent of app, components, features and repositories — directly AND transitively.
    expect(
      broken((x) => under(x.from, 'map-engine') && under(x.to, 'app', 'components', 'features', 'repositories'))
    ).toEqual([]);
    const adj = new Map<string, string[]>();
    for (const item of imports) {
      if (files.has(item.to)) adj.set(item.from, [...(adj.get(item.from) ?? []), item.to]);
    }
    const transitiveLeaks: string[] = [];
    for (const start of files.keys()) {
      if (!under(start, 'map-engine')) continue;
      const seen = new Set<string>([start]);
      const queue: Array<{ node: string; path: string[] }> = [{ node: start, path: [start] }];
      while (queue.length) {
        const { node, path } = queue.shift()!;
        for (const next of adj.get(node) ?? []) {
          if (under(next, 'app', 'components', 'features', 'repositories')) {
            transitiveLeaks.push([...path, next].join(' -> '));
            continue;
          }
          if (!seen.has(next)) {
            seen.add(next);
            queue.push({ node: next, path: [...path, next] });
          }
        }
      }
    }
    expect(transitiveLeaks).toEqual([]);
  });
  it('resolves the source tree', () => {
    expect(imports.some((item) => under(item.from, 'app') && under(item.to, 'domain'))).toBe(true);
  });
  it('keeps rules and geometry free of React, browser storage and map engines', () => {
    expect(
      broken(
        (item) =>
          under(item.from, 'domain', 'geo', 'contracts') && /^(react|react-dom|leaflet|three)(\/|$)/.test(item.to)
      )
    ).toEqual([]);
    const browser = [...files].filter(
      ([path, text]) =>
        under(path, 'domain', 'geo', 'contracts') &&
        /\b(localStorage|sessionStorage|document|window|fetch)[.(]/.test(text)
    );
    expect(browser.map(([path]) => path)).toEqual([]);
  });
  it('lets rules depend only on geometry and data contracts', () => {
    expect(
      broken(
        (item) =>
          under(item.from, 'domain') &&
          (under(item.to, 'app', 'components', 'features', 'shared', 'terrain') ||
            (under(item.to, 'data') && !item.typeOnly))
      )
    ).toEqual([]);
    expect(
      broken(
        (item) =>
          under(item.from, 'geo', 'contracts') &&
          under(item.to, 'app', 'components', 'data', 'domain', 'features', 'shared', 'terrain')
      )
    ).toEqual([]);
  });
  it('keeps data loading and shared code independent of features', () => {
    expect(
      broken(
        (item) =>
          (under(item.from, 'data', 'shared', 'repositories') && under(item.to, 'app', 'components', 'features')) ||
          (under(item.from, 'shared') && under(item.to, 'repositories'))
      )
    ).toEqual([]);
    const storageUrlOrApi = [...files].filter(
      ([path, text]) =>
        path.startsWith('shared/storage/') && /\b(URLSearchParams|location\.search|fetch)\b|\/api\//.test(text)
    );
    expect(storageUrlOrApi.map(([path]) => path)).toEqual([]);
  });
  it('has no runtime import cycle', () => {
    const next = new Map<string, string[]>();
    for (const item of imports)
      if (!item.typeOnly && files.has(item.to)) next.set(item.from, [...(next.get(item.from) ?? []), item.to]);
    const done = new Set<string>(),
      cycles: string[] = [];
    const visit = (path: string, trail: string[]) => {
      if (trail.includes(path)) {
        cycles.push([...trail.slice(trail.indexOf(path)), path].join(' -> '));
        return;
      }
      if (done.has(path)) return;
      for (const to of next.get(path) ?? []) visit(to, [...trail, path]);
      done.add(path);
    };
    for (const path of files.keys()) visit(path, []);
    expect(cycles).toEqual([]);
  });
});
