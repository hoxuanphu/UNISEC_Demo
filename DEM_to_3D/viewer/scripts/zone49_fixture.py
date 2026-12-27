"""The shipped workspace, moved six degrees east into UTM zone 49N.

Zones are identical strips, so a point keeps its easting and northing when both its longitude and
its zone move by one zone width. Projected values stay untouched while every geographic value
changes by exactly 6 degrees: anything still hard-wired to EPSG:32648 shows up as a longitude near
104 instead of 110, or as a projected value hundreds of kilometres away.
"""
import hashlib
import json
from pathlib import Path

PUBLIC = Path(__file__).resolve().parents[1] / 'public'
MANIFEST = 'scenarios/che-tao/v0.3/manifest.json'
SHIFT = 6


def shift_east(value):
    """Move every WGS84 position in a JSON tree; projected and scalar values are not positions."""
    if isinstance(value, dict):
        return {key: item + SHIFT if key in ('longitude', 'lon', 'lng') and isinstance(item, (int, float)) else shift_east(item)
                for key, item in value.items()}
    if isinstance(value, list):
        if len(value) in (2, 3) and all(isinstance(item, (int, float)) for item in value) and 100 < value[0] < 108 and 18 < value[1] < 24:
            return [value[0] + SHIFT, *value[1:]]
        return [shift_east(item) for item in value]
    return value


def _serve(body):
    return lambda route: route.fulfill(body=body, content_type='application/json')


def install_zone49(context, url):
    """Serve the prepared packet, road network, resident clusters and DEM placement in EPSG:32649."""
    manifest = json.loads((PUBLIC / MANIFEST).read_text(encoding='utf-8'))
    manifest.update(schemaVersion=2, crs='EPSG:32649')
    # These assets are georeferenced to zone 48 imagery and field positions of the original site.
    for key in ('fieldData', 'referenceData', 'fieldPhotos', 'analysisImagery', 'terrainContext'):
        manifest.pop(key, None)
    packets = {}
    for key in ('workspace', 'roadNetwork', 'residentPresence', 'terrain'):
        holder, name = (manifest['terrain'], 'metadata') if key == 'terrain' else (manifest, key)
        asset = holder[name]
        data = shift_east(json.loads((PUBLIC / asset['url'].lstrip('/')).read_text(encoding='utf-8')))
        if key == 'terrain':
            data['crs'] = {'authority': 'EPSG', 'code': 32649, 'linear_unit': 'metre',
                           'proj4': '+proj=utm +zone=49 +datum=WGS84 +units=m +no_defs=True'}
        elif 'crs' in data:
            data['crs'] = 'EPSG:32649'
        if key in ('workspace', 'roadNetwork'):
            data['schemaVersion'] = 2
        body = json.dumps(data, ensure_ascii=False).encode('utf-8')
        holder[name] = {**asset, 'sha256': hashlib.sha256(body).hexdigest(), 'byteLength': len(body)}
        packets[key] = data
        context.route(url + asset['url'], _serve(body))
    context.route(url + '/' + MANIFEST, lambda route: route.fulfill(json=manifest))
    return packets
