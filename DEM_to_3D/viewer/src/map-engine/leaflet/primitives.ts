import * as L from 'leaflet';

export function toLatLng(lat: number, lng: number): L.LatLng;
export function toLatLng(coords: L.LatLngExpression): L.LatLng;
export function toLatLng(a: number | L.LatLngExpression, b?: number): L.LatLng {
  return typeof a === 'number' ? L.latLng(a, b!) : L.latLng(a);
}

export function toLatLngBounds(
  southWestOrPoints: L.LatLngExpression | L.LatLngExpression[],
  northEast?: L.LatLngExpression
): L.LatLngBounds {
  return northEast !== undefined
    ? L.latLngBounds(southWestOrPoints as L.LatLngExpression, northEast)
    : L.latLngBounds(southWestOrPoints as L.LatLngExpression[]);
}

export function toMapPoint(x: number, y: number): L.Point {
  return L.point(x, y);
}

export function createLayerGroup(layers?: L.Layer[]): L.LayerGroup {
  return L.layerGroup(layers);
}

export function createTileLayer(urlTemplate: string, options?: L.TileLayerOptions): L.TileLayer {
  return L.tileLayer(urlTemplate, options);
}

export function createImageOverlay(
  imageUrl: string,
  bounds: L.LatLngBoundsExpression,
  options?: L.ImageOverlayOptions
): L.ImageOverlay {
  return L.imageOverlay(imageUrl, bounds, options);
}

export function createPolyline(
  latlngs: L.LatLngExpression[] | L.LatLngExpression[][],
  options?: L.PolylineOptions
): L.Polyline {
  return L.polyline(latlngs, options);
}

export function createPolygon(
  latlngs: L.LatLngExpression[] | L.LatLngExpression[][] | L.LatLngExpression[][][],
  options?: L.PolylineOptions
): L.Polygon {
  return L.polygon(latlngs, options);
}

export function createCircle(latlng: L.LatLngExpression, options?: L.CircleOptions): L.Circle {
  return options ? L.circle(latlng, options) : L.circle(latlng, { radius: 0 });
}

export function createCircleMarker(latlng: L.LatLngExpression, options?: L.CircleMarkerOptions): L.CircleMarker {
  return L.circleMarker(latlng, options);
}

export function createDivIcon(options?: L.DivIconOptions): L.DivIcon {
  return L.divIcon(options);
}

export function createMarker(latlng: L.LatLngExpression, options?: L.MarkerOptions): L.Marker {
  return L.marker(latlng, options);
}

export function createGeoJsonLayer(data?: GeoJSON.GeoJsonObject, options?: L.GeoJSONOptions): L.GeoJSON {
  return L.geoJSON(data, options);
}

export function createMapPopup(options?: L.PopupOptions): L.Popup {
  return L.popup(options);
}

export function createMapTooltip(options?: L.TooltipOptions): L.Tooltip {
  return L.tooltip(options);
}

export function addScaleControl(map: L.Map, options?: L.Control.ScaleOptions): L.Control.Scale {
  return L.control.scale(options).addTo(map);
}

export function isPolygonLayer(layer: unknown): layer is L.Polygon {
  return layer instanceof L.Polygon;
}

export function isPathLayer(layer: unknown): layer is L.Path {
  return layer instanceof L.Path;
}

export function isMarkerLayer(layer: unknown): layer is L.Marker {
  return layer instanceof L.Marker;
}

export function isTooltipLayer(layer: unknown): layer is L.Tooltip {
  return layer instanceof L.Tooltip;
}

export function stopMapEventPropagation(event: Event): void {
  L.DomEvent.stopPropagation(event);
}

export function stopMapEvent(event: Event): void {
  L.DomEvent.stop(event);
}
