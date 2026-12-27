"""Serve the built workspace and a read-only prepared-snapshot API.

Local integration service. No ingestion, image processing or persistence.
"""
import argparse
import hashlib
import json
import socket
import threading
import uuid
import re
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit
from workspace_configuration import workspace_manifest_path

DEFAULT_DIST = Path(__file__).resolve().parents[1] / 'dist'


def create_server(directory=DEFAULT_DIST, host='127.0.0.1', port=5212, offline=False, drill=False):
    directory = Path(directory).resolve()
    manifest_path, configuration = workspace_manifest_path(directory)
    manifest = json.loads(manifest_path.read_text(encoding='utf-8'))
    asset = manifest['workspace']
    packet_path = (directory / asset['url'].lstrip('/')).resolve()
    if not packet_path.is_relative_to(directory):
        raise ValueError('Packet path is outside the workspace')
    packet = packet_path.read_bytes()
    digest = hashlib.sha256(packet).hexdigest()
    if len(packet) != asset['byteLength'] or digest != asset['sha256']:
        raise ValueError('Incident packet checksum mismatch')
    if json.loads(packet)['incident']['id'] != manifest['incidentId']:
        raise ValueError('Incident ID mismatch')
    release=directory.parent/'release.json'
    package_id=hashlib.sha256(release.read_bytes()).hexdigest() if release.is_file() else None
    schema = (directory / 'scenarios/incident-v1.schema.json').read_bytes()
    v2_schema_path = directory / 'scenarios/incident-v2.schema.json'
    schema_v2 = v2_schema_path.read_bytes() if v2_schema_path.is_file() else None
    endpoint = f"/api/v1/incidents/{manifest['incidentId']}/workspace"

    if drill and (offline or host not in ('localhost','127.0.0.1')):
        raise ValueError('Drill mode requires the local online server')
    lock = threading.Lock()
    state = {'session': uuid.uuid4().hex, 'revision': 0, 'hazardRevision': 0, 'records': {}}
    drill_keys = re.compile(r'dear\.(rescue-order|resident-guidance|response-work|scenario-revision|signals)\.v1:[a-zA-Z0-9_.:-]{1,150}')

    def public_summary():
        # Aggregate simulated requests without returning their location, author, phone or the team's route.
        entry = state['records'].get('dear.signals.v1:' + manifest['datasetVersion'], {})
        reports = json.loads(entry.get('value') or '[]')
        warnings, requests = [], 0
        for report in reports if isinstance(reports, list) else []:
            try:
                feature = report['feature']
                kind = feature['properties']['dearObservation']['kind']
                if kind == 'help':
                    requests += 1
                elif kind in ('water','suspected-landslide','road-damage'):
                    lon, lat = feature['geometry']['coordinates']
                    if -180 <= lon <= 180 and -90 <= lat <= 90:
                        warnings.append({'kind':kind, 'latitude':round(lat, 4), 'longitude':round(lon, 4)})
            except (KeyError, ValueError, TypeError):
                continue
        return {'requests':requests, 'warnings':warnings}

    class Handler(SimpleHTTPRequestHandler):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=str(directory), **kwargs)

        def handle(self):
            try:
                super().handle()
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                # Navigation and 2D/3D switches can cancel an asset download.
                # The disconnected client needs no response; other errors still surface.
                pass

        def do_POST(self):
            if not drill or self.path != '/api/drill':
                self.send_error(404)
                return
            try:
                length = int(self.headers.get('Content-Length', 0))
                if not 0 < length <= 1500000 or self.headers.get_content_type() != 'application/json':
                    raise ValueError()
                message = json.loads(self.rfile.read(length))
                key, value = message['key'], message['value']
                if not drill_keys.fullmatch(key) or not (value is None or isinstance(value, str)):
                    raise ValueError()
                if value is not None:
                    json.loads(value)
                with lock:
                    records = state['records']
                    version = records.get(key, {}).get('version', 0)
                    if key not in records and len(records) >= 16:
                        raise ValueError()
                    req_rev = message.get('revision')
                    stale_route = key.startswith('dear.rescue-order.') and (
                        not isinstance(req_rev, int)
                        or req_rev < state['hazardRevision']
                        or req_rev > state['revision']
                    )
                    if stale_route or message['session'] != state['session'] or message['version'] != version:
                        status = 409
                    else:
                        records[key] = {'version': version+1, 'value': value}
                        state['revision'] += 1
                        if not key.startswith('dear.resident-guidance.'):
                            state['hazardRevision'] = state['revision']
                        status = 200
                    payload = json.dumps(state, ensure_ascii=False).encode()
            except (KeyError, TypeError, ValueError, RecursionError):
                self.send_error(400)
                return
            self.send_response(status)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(payload)))
            self.send_header('Cache-Control', 'no-store')
            self.end_headers()
            self.wfile.write(payload)

        def do_GET(self):
            path = urlsplit(self.path).path
            payload = (
                packet
                if path == endpoint
                else schema
                if path == '/api/v1/schema/incident-v1'
                else schema_v2
                if path == '/api/v1/schema/incident-v2'
                else None
            )
            if drill and path == '/api/drill/public':
                with lock:
                    payload = json.dumps(public_summary()).encode()
            if drill and path == '/api/drill':
                with lock:
                    payload = json.dumps(state, ensure_ascii=False).encode()
            if path == '/workspace-config.json':
                payload = json.dumps({**configuration, 'dataSource': 'prepared' if offline else 'api', 'offline': offline}).encode()
            if path == '/api/health':
                payload = json.dumps({'status': 'ready', 'datasetVersion': manifest['datasetVersion'], 'packageId':package_id}).encode()
            if payload is not None:
                self.send_response(200)
                self.send_header('Content-Type', 'application/json; charset=utf-8')
                self.send_header('Content-Length', str(len(payload)))
                self.send_header('Cache-Control', 'no-store')
                if path == endpoint:
                    self.send_header('ETag', f'"{digest}"')
                self.end_headers(); self.wfile.write(payload)
            elif offline and path.startswith(('/offline-map/imagery/','/offline-map/terrain/')) and path.endswith('.webp') and not (directory/path.lstrip('/')).is_file():
                # The finite AOI package has no tiles beyond its documented bounds.
                # An explicit neutral background is preferable to remote fallback.
                blank=directory/'offline-map/blank.webp'
                if not blank.is_file():self.send_error(404);return
                data=blank.read_bytes();self.send_response(200);self.send_header('Content-Type','image/webp');self.send_header('Content-Length',str(len(data)));self.end_headers();self.wfile.write(data)
            elif path.startswith('/api/'):
                self.send_error(404, 'API resource not found')
            else:
                super().do_GET()

        def log_message(self, *args):
            pass

    class WorkspaceServer(ThreadingHTTPServer):
        # Windows SO_REUSEADDR can let two servers bind the same address.
        allow_reuse_address = False
        # Chromium can open many local image/elevation requests in a burst.
        request_queue_size = 128

        def server_bind(self):
            if hasattr(socket, 'SO_EXCLUSIVEADDRUSE'):
                self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            super().server_bind()

    return WorkspaceServer((host, port), Handler)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--directory', type=Path, default=DEFAULT_DIST)
    parser.add_argument('--port', type=int, default=5212)
    parser.add_argument('--offline', action='store_true', help='Use the prepared packet and local map sources only')
    parser.add_argument('--drill', action='store_true', help='Enable volatile same-origin demo coordination on localhost')
    args = parser.parse_args()
    with create_server(args.directory, port=args.port, offline=args.offline, drill=args.drill) as server:
        print(f'Workspace and snapshot API: http://127.0.0.1:{args.port}', flush=True)
        server.serve_forever()
