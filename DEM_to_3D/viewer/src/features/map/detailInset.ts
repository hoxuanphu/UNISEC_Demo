/** Reserve only the portion of a visible detail dock that actually overlaps this map. */
export function detailInset(host: HTMLElement): { right: number } {
  const map = host.getBoundingClientRect();
  const workspace = host.closest('.workspace');
  const dock =
    workspace?.querySelector<HTMLElement>('#response-details:not([hidden])') ??
    // Cases opened over the map sit on the same side, until someone drags them away.
    workspace?.querySelector<HTMLElement>(
      ':is(.household-card,.local-road-card,.local-area-card,.point-group-card):not([data-floating=true])'
    );
  if (!dock || !map.width || !map.height) return { right: 0 };
  const rect = dock.getBoundingClientRect();
  if (
    !rect.width ||
    !rect.height ||
    rect.bottom <= map.top ||
    rect.top >= map.bottom ||
    rect.left >= map.right ||
    rect.right <= map.left ||
    rect.width >= map.width * 0.6
  )
    return { right: 0 };
  return { right: Math.max(0, map.right - rect.left + 16) };
}
