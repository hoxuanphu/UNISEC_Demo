/** What a map card can show. Incident objects open in the detail panel instead. */
export type MapCaseKind = 'gis' | 'area' | 'road' | 'household';
export type MapCaseState = {
  open: { kind: MapCaseKind; id: string } | null;
  /** GIS records tapped together; the card of one of them can return to this list. */
  group: string[];
};
export type MapCaseAction =
  | { type: 'show'; kind: MapCaseKind; id: string; keepGroup?: boolean }
  | { type: 'show-group'; ids: string[] }
  | { type: 'back-to-group' }
  | { type: 'close' }
  /** Records removed or hidden on the map cannot stay open. */
  | { type: 'keep-gis'; ids: ReadonlySet<string> };

export const noMapCase: MapCaseState = { open: null, group: [] };

/** One card at a time: opening any case closes the others. */
export function mapCaseReducer(state: MapCaseState, action: MapCaseAction): MapCaseState {
  switch (action.type) {
    case 'show':
      return {
        open: { kind: action.kind, id: action.id },
        group: action.kind === 'gis' && action.keepGroup ? state.group : []
      };
    case 'show-group':
      return { open: null, group: action.ids };
    case 'back-to-group':
      return { ...state, open: null };
    case 'close':
      return state.open || state.group.length ? noMapCase : state;
    case 'keep-gis': {
      const open = state.open?.kind === 'gis' && !action.ids.has(state.open.id) ? null : state.open;
      const group = state.group.every((id) => action.ids.has(id))
        ? state.group
        : state.group.filter((id) => action.ids.has(id));
      return open === state.open && group === state.group ? state : { open, group };
    }
  }
}
export const mapCaseId = (state: MapCaseState, kind: MapCaseKind): string | null =>
  state.open?.kind === kind ? state.open.id : null;
