"""Check the prepared scenario package before building or handing it over."""

import argparse
import hashlib
import json
import re
import shutil
import struct
from datetime import datetime
from pathlib import Path
from workspace_configuration import workspace_manifest_path


PUBLIC = Path(__file__).resolve().parents[1] / "public"


def fail(message: str) -> None:
    raise SystemExit(f"Dataset invalid: {message}")


def check_asset(path: Path, asset: dict) -> str | None:
    if not path.is_file():
        return f"missing file: {path}"
    if path.stat().st_size != asset["byteLength"]:
        return f"size mismatch: {path}"
    with path.open("rb") as source:
        digest = hashlib.file_digest(source, "sha256").hexdigest()
    if digest != asset["sha256"]:
        return f"checksum mismatch: {path}"
    return None


def embedded_image(path: Path) -> bytes:
    """Extract the first embedded PNG without a graphics/GIS dependency."""
    data = path.read_bytes()
    if len(data) < 28 or data[:4] != b'glTF' or struct.unpack_from('<II', data, 4) != (2, len(data)):
        fail('invalid GLB image source')
    json_size, json_kind = struct.unpack_from('<II', data, 12)
    if json_kind != 0x4e4f534a or 20 + json_size + 8 > len(data):
        fail('invalid GLB JSON chunk')
    document = json.loads(data[20:20 + json_size])
    offset = 20 + json_size
    binary_size, binary_kind = struct.unpack_from('<II', data, offset)
    if binary_kind != 0x004e4942 or offset + 8 + binary_size > len(data):
        fail('invalid GLB binary chunk')
    image = document['images'][0]
    view = document['bufferViews'][image['bufferView']]
    start = view.get('byteOffset', 0)
    end = start + view['byteLength']
    if image.get('mimeType') != 'image/png' or view.get('buffer', 0) != 0 or start < 0 or end > binary_size:
        fail('invalid embedded image')
    result = data[offset + 8 + start:offset + 8 + end]
    if not result.startswith(b'\x89PNG\r\n\x1a\n'):
        fail('invalid PNG image')
    return result


def main(prepare: bool = False, manifest_path: Path | None = None) -> None:
    if manifest_path is None:
        for schema_name in ('incident-v1.schema.json', 'incident-v2.schema.json'):
            bundled_schema = PUBLIC.parent / 'src' / 'data' / schema_name
            public_schema = PUBLIC / 'scenarios' / schema_name
            if not bundled_schema.is_file() or not public_schema.is_file() or bundled_schema.read_bytes() != public_schema.read_bytes():
                fail(f'bundled and public {schema_name} differ')
    selected = manifest_path if manifest_path is not None else workspace_manifest_path(PUBLIC)[0]
    manifest = json.loads(selected.read_text(encoding="utf-8"))
    if not isinstance(manifest, dict):
        fail("manifest must be an object")
    if type(manifest.get("schemaVersion")) is not int or manifest["schemaVersion"] not in (1, 2):
        fail("unsupported manifest version")
    if manifest.get("dataKind") not in {"synthetic", "historical", "operational"}:
        fail("invalid data kind")
    if manifest.get("reviewStatus") not in {"draft", "reviewed", "published"}:
        fail("invalid review status")
    for key in ("datasetVersion", "incidentId", "snapshotAt", "crs"):
        if not isinstance(manifest.get(key), str) or not manifest[key].strip():
            fail(f"missing {key}")
    if not re.fullmatch(r"EPSG:\d+", manifest["crs"]):
        fail("invalid CRS")
    try:
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}", manifest["snapshotAt"]):
            fail("invalid snapshotAt")
        datetime.fromisoformat(manifest["snapshotAt"])
    except ValueError:
        fail("invalid snapshotAt")
    if not isinstance(manifest.get("counts"), dict) or not isinstance(manifest.get("terrain"), dict):
        fail("counts and terrain must be objects")
    for key in ("communities", "roads", "hazards"):
        value = manifest.get("counts", {}).get(key)
        if type(value) is not int or value < 0:
            fail(f"invalid count: {key}")

    paths = set()
    assets = {}
    copies = []
    image_writes = []

    def additional_asset(asset, name, pattern, canonical=False):
        if not isinstance(asset, dict):
            fail(f'invalid {name} contract')
        url = asset.get('url', '')
        if not isinstance(url, str) or not re.fullmatch(pattern, url) or '..' in url:
            fail(f'invalid {name} URL')
        if url in paths:
            fail(f'duplicate asset path: {url}')
        if type(asset.get('byteLength')) is not int or asset['byteLength'] <= 0 or not isinstance(asset.get('sha256'), str) or not re.fullmatch(r'[0-9a-f]{64}', asset['sha256']):
            fail(f'invalid {name} contract')
        paths.add(url)
        path = PUBLIC / url.lstrip('/')
        source = PUBLIC.parents[1] / path.name if prepare and canonical else path
        if error := check_asset(source, asset):
            fail(error)
        if prepare and canonical and check_asset(path, asset):
            copies.append((source, path))
        assets[name] = path
        return source

    def terrain_image(image, glb, name):
        """The app drapes this PNG; it must be the one embedded in the exported GLB."""
        if not isinstance(image, dict) or not re.fullmatch(r'/terrain/[A-Za-z0-9._-]+\.png', image.get('url', '')) or '..' in image['url']:
            fail('invalid image path')
        if image['url'] in paths or type(image.get('byteLength')) is not int or image['byteLength'] <= 0 or not re.fullmatch(r'[0-9a-f]{64}', image.get('sha256', '')):
            fail('invalid image contract')
        paths.add(image['url'])
        path = PUBLIC / image['url'].lstrip('/')
        if prepare:
            contents = embedded_image(glb)
            if len(contents) != image['byteLength'] or hashlib.sha256(contents).hexdigest() != image['sha256']:
                fail('embedded image checksum mismatch')
            if check_asset(path, image):
                image_writes.append((path, contents))
        elif error := check_asset(path, image):
            fail(error)
        assets[name] = path

    if manifest.get('fieldData') is not None:
        additional_asset(manifest['fieldData'], 'fieldData', r'/scenarios/[A-Za-z0-9._/-]+\.kml')

    if manifest.get('referenceData') is not None:
        additional_asset(manifest['referenceData'], 'referenceData', r'/scenarios/[A-Za-z0-9._/-]+\.geojson')

    if manifest.get('residentPresence') is not None:
        additional_asset(manifest['residentPresence'], 'residentPresence', r'/scenarios/[A-Za-z0-9._/-]+/resident-presence\.json')

    if manifest.get('roadNetwork') is not None:
        net_path = additional_asset(manifest['roadNetwork'], 'roadNetwork', r'/scenarios/[A-Za-z0-9._/-]+/local-network\.json')
        net_data = json.loads(net_path.read_text(encoding='utf-8'))
        if net_data.get('crs') != manifest['crs']:
            fail('roadNetwork CRS mismatch')

    if manifest.get('fieldPhotos') is not None:
        catalog_path = additional_asset(manifest['fieldPhotos'], 'fieldPhotos', r'/scenarios/[A-Za-z0-9._/-]+/photos\.json')
        catalog = json.loads(catalog_path.read_text(encoding='utf-8'))
        folder = manifest['fieldPhotos']['url'].rsplit('/', 1)[0]
        photos = [photo for point in catalog.get('points', []) for photo in point.get('photos', [])]
        if not photos:
            fail('empty field photo catalog')
        for photo in photos:
            for view in ('image', 'thumb'):
                item = photo.get(view)
                if not isinstance(item, dict) or not re.fullmatch(r'[a-z0-9._-]+\.webp', str(item.get('url', ''))):
                    fail('invalid field photo file')
                additional_asset({**item, 'url': f"{folder}/{item['url']}"}, f"fieldPhotos.{item['url']}", r'/scenarios/[A-Za-z0-9._/-]+\.webp')

    if manifest.get('analysisImagery') is not None:
        catalog_path = additional_asset(manifest['analysisImagery'], 'analysisImagery', r'/scenarios/[A-Za-z0-9._/-]+/imagery\.json')
        catalog = json.loads(catalog_path.read_text(encoding='utf-8'))
        folder = manifest['analysisImagery']['url'].rsplit('/', 1)[0]
        rasters = [part for layer in catalog.get('layers', []) for part in layer.get('parts', [])]
        rasters += [layer['mosaic'] for layer in catalog.get('layers', []) if layer.get('mosaic')]
        rasters += [mode for layer in catalog.get('layers', []) for mode in layer.get('modes', {}).values()]
        if not rasters:
            fail('empty analysis imagery catalog')
        for raster in rasters:
            for view in ('terrain', 'web'):
                item = raster.get(view)
                if not isinstance(item, dict):
                    fail('invalid analysis imagery file')
                if view == 'terrain' and 'crs' in item and item['crs'] != manifest['crs']:
                    fail('analysisImagery CRS mismatch')
                for file in (item, item['overview']) if 'overview' in item else (item,):
                    if not isinstance(file, dict) or not re.fullmatch(r'[a-z0-9.-]+\.webp', str(file.get('url', ''))):
                        fail('invalid analysis imagery file')
                    additional_asset({**file, 'url': f"{folder}/{file['url']}"}, f"analysisImagery.{file['url']}", r'/scenarios/[A-Za-z0-9._/-]+\.webp')

    contexts = manifest.get('terrainContext', [])
    if not isinstance(contexts, list) or len(contexts) > 3:
        fail('invalid terrainContext')
    for index, group in enumerate(contexts):
        if not isinstance(group, dict):
            fail('invalid terrainContext')
        sources = {key: additional_asset(group.get(key), f'terrainContext.{index}.{key}', r'/terrain/[A-Za-z0-9._-]+', canonical=True)
                   for key in ('glb', 'grid', 'metadata')}
        if 'image' in group:
            terrain_image(group['image'], sources['glb'], f'terrainContext.{index}.image')
        context_metadata = json.loads(sources['metadata'].read_text(encoding='utf-8'))
        if manifest['crs'] != f"{context_metadata['crs']['authority']}:{context_metadata['crs']['code']}":
            fail('terrainContext CRS mismatch')
        if context_metadata['mesh']['file'] != sources['glb'].name or context_metadata['grid']['file'] != sources['grid'].name:
            fail('terrainContext reference mismatch')

    for key in ("glb", "grid", "metadata"):
        asset = manifest.get("terrain", {}).get(key)
        if not isinstance(asset, dict):
            fail(f"missing terrain asset: {key}")
        url = asset.get("url")
        if not isinstance(url, str) or not re.fullmatch(r"/terrain/[A-Za-z0-9._-]+", url) or ".." in url:
            fail(f"invalid asset path: {key}")
        if url in paths:
            fail(f"duplicate asset path: {url}")
        paths.add(url)
        if type(asset.get("byteLength")) is not int or asset["byteLength"] <= 0:
            fail(f"invalid asset size: {key}")
        if not isinstance(asset.get("sha256"), str) or not re.fullmatch(r"[0-9a-f]{64}", asset["sha256"]):
            fail(f"invalid asset checksum: {key}")
        path = PUBLIC / url.lstrip("/")
        if prepare:
            canonical = PUBLIC.parents[1] / path.name
            error = check_asset(canonical, asset)
            if error:
                fail(error)
            if check_asset(path, asset):
                copies.append((canonical, path))
        else:
            error = check_asset(path, asset)
            if error:
                fail(error)
        assets[key] = path

    if 'image' in manifest['terrain']:
        glb = assets['glb']
        terrain_image(manifest['terrain']['image'], PUBLIC.parents[1] / glb.name if prepare else glb, 'image')

    if 'workspace' in manifest:
        packet = manifest['workspace']
        if not isinstance(packet, dict) or not re.fullmatch(r'/scenarios/[A-Za-z0-9._/-]+/incident\.json', packet.get('url', '')) or '..' in packet['url']:
            fail('invalid workspace path')
        if type(packet.get('byteLength')) is not int or packet['byteLength'] <= 0 or not re.fullmatch(r'[0-9a-f]{64}', packet.get('sha256', '')):
            fail('invalid workspace contract')
        packet_path = PUBLIC / packet['url'].lstrip('/')
        if error := check_asset(packet_path, packet):
            fail(error)
        packet_data = json.loads(packet_path.read_text(encoding='utf-8'))
        if 'crs' in packet_data and packet_data['crs'] != manifest['crs']:
            fail('workspace CRS mismatch')
        assets['workspace'] = packet_path

    # Validate metadata from the canonical source before writing generated files.
    metadata_source = PUBLIC.parents[1] / assets['metadata'].name if prepare else assets['metadata']
    metadata = json.loads(metadata_source.read_text(encoding="utf-8"))
    if manifest["crs"] != f"{metadata['crs']['authority']}:{metadata['crs']['code']}":
        fail("terrain CRS mismatch")
    if not re.fullmatch(r"EPSG:(326(0[1-9]|[1-5][0-9]|60)|327(0[1-9]|[1-5][0-9]|60))", manifest["crs"]):
        fail("unsupported CRS")
    if manifest["schemaVersion"] == 1 and manifest["crs"] != "EPSG:32648":
        fail("v1 manifest requires EPSG:32648")
    if metadata["mesh"]["file"] != assets["glb"].name:
        fail("mesh reference mismatch")
    if metadata["grid"]["file"] != assets["grid"].name:
        fail("grid reference mismatch")

    # Verify every canonical source before changing generated public files.
    for source, destination in copies:
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, destination)
    for path, contents in image_writes:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(contents)

    print(f"Dataset valid: {manifest['datasetVersion']} ({len(assets)} verified assets, {len(copies)} copied)")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--prepare", action="store_true", help="Copy verified canonical assets into public/terrain")
    main(prepare=parser.parse_args().prepare)
