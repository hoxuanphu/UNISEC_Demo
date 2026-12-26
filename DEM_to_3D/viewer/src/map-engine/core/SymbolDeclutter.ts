/**
 * Only changed obstacles or map ancestors can invalidate screen-space labels.
 * Image tiles and moving location dots are independent of those labels.
 */
export function mapLayoutMutation(change: MutationRecord, host: HTMLElement, obstacles: string): boolean {
  const target = change.target instanceof Element ? change.target : change.target.parentElement;
  if (target?.closest(obstacles)) return true;
  if (change.type === 'attributes') return Boolean(target?.contains(host));
  return [...change.addedNodes, ...change.removedNodes].some(
    (node) => node instanceof Element && (node.matches(obstacles) || Boolean(node.querySelector(obstacles)))
  );
}

const ranks: ReadonlyArray<readonly [selector: string, rank: number]> = [
  ['.tracked-device.is-self', 100],
  ['.household-alert:is(.is-cut-off,.is-rescuing,.is-team)', 90],
  ['.tracked-device.is-stranded', 88],
  ['.map-point-cluster', 86],
  ['.field-map-marker.is-help', 86],
  ['.household-alert.is-unverified', 85],
  ['.tracked-device.is-rescue', 84],
  ['.map-pin.hazard', 82],
  ['.road-closure-sign', 80],
  ['.map-pin.community.is-priority', 78],
  ['.map-pin.community', 76],
  ['.tracked-device', 70],
  ['.field-map-marker', 62],
  ['.map-pin', 60],
  ['.household-alert', 55],
  ['.road-risk-sign', 50]
];
const selected = '.is-selected,.map-pin.is-route-stop,:hover,:focus-visible';
const candidates = ranks.map(([selector]) => selector).join(',');
const GAP = 2;

type Box = { left: number; top: number; right: number; bottom: number };
const boxOf = (element: Element): Box | null => {
  const rect = element.getBoundingClientRect();
  return rect.width && rect.height ? { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom } : null;
};
const union = (boxes: Array<Box | null>): Box | null => {
  const present = boxes.filter((box): box is Box => !!box);
  return present.length
    ? {
        left: Math.min(...present.map((b) => b.left)),
        top: Math.min(...present.map((b) => b.top)),
        right: Math.max(...present.map((b) => b.right)),
        bottom: Math.max(...present.map((b) => b.bottom))
      }
    : null;
};
const touches = (a: Box, b: Box) =>
  a.left < b.right + GAP && b.left < a.right + GAP && a.top < b.bottom + GAP && b.top < a.bottom + GAP;

function symbolBox(element: HTMLElement): Box | null {
  if (element.matches('.household-alert'))
    return union(
      [...element.querySelectorAll('.household-alert-disc, .household-alert-count')]
        .filter((part) => getComputedStyle(part).display !== 'none')
        .map(boxOf)
    );
  if (element.matches('.road-condition-sign')) {
    const svg = element.querySelector('svg');
    return svg ? boxOf(svg) : null;
  }
  if (element.matches('.map-pin')) return boxOf(element.querySelector('.map-pin-shape') ?? element);
  if (element.matches('.tracked-device')) return boxOf(element.querySelector('.tracked-device-dot') ?? element);
  if (element.matches('.field-map-marker')) return boxOf(element.querySelector('.field-map-symbol') ?? element);
  return boxOf(element);
}

function isShown(element: HTMLElement): boolean {
  if (element.closest('[hidden]') || getComputedStyle(element).display === 'none') return false;
  const source = element.classList.contains('is-decluttered') ? element.parentElement : element;
  return !source || getComputedStyle(source).visibility !== 'hidden';
}

export function declutterSymbols(host: HTMLElement): void {
  const symbols = [...host.querySelectorAll<HTMLElement>(candidates)];
  const items = symbols
    .flatMap((element, order) => {
      if (!isShown(element)) return [];
      const box = symbolBox(element);
      if (!box) return [];
      const rank = element.matches(selected) ? 100 : ranks.find(([selector]) => element.matches(selector))![1];
      return [{ element, box, rank, order }];
    })
    .sort((a, b) => b.rank - a.rank || a.order - b.order);
  const placed: Array<{ box: Box; pin: boolean; element: HTMLElement }> = [];
  const yielded = new Set<HTMLElement>();
  for (const item of items) {
    const pin = item.element.matches('.map-pin');
    if (item.rank < 100 && placed.some((other) => !(pin && other.pin) && touches(other.box, item.box)))
      yielded.add(item.element);
    else placed.push({ box: item.box, pin, element: item.element });
  }
  for (const element of symbols) element.classList.toggle('is-decluttered', yielded.has(element));
  for (const entry of placed) {
    if (entry.element.matches(':hover, :focus-visible, .is-preview')) {
      entry.element.classList.remove('is-label-yielded');
      continue;
    }
    const label = entry.pin ? entry.element.querySelector('.map-pin-label') : null;
    const box = label && getComputedStyle(label).display !== 'none' ? boxOf(label) : null;
    entry.element.classList.toggle(
      'is-label-yielded',
      !!box && placed.some((other) => other !== entry && touches(other.box, box))
    );
  }
}

export function keepSymbolsDecluttered(
  host: HTMLElement,
  map: { on: (types: string, fn: () => void) => unknown; off: (types: string, fn: () => void) => unknown }
): () => void {
  let frame = 0;
  const schedule = () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => declutterSymbols(host));
  };
  map.on('zoomend moveend resize', schedule);
  const observer = new MutationObserver(schedule);
  observer.observe(host, { childList: true, subtree: true });
  const timer = window.setInterval(schedule, 1000);
  schedule();
  return () => {
    cancelAnimationFrame(frame);
    map.off('zoomend moveend resize', schedule);
    observer.disconnect();
    window.clearInterval(timer);
  };
}
