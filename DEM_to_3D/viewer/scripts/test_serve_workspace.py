import hashlib
import json
import tempfile
import threading
import unittest
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import urlopen

from serve_workspace import create_server


class SnapshotApiTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        folder = self.root / 'scenarios/che-tao/v0.3'
        folder.mkdir(parents=True)
        self.packet = b'{"incident":{"id":"event"}}'
        self.asset = {'url': '/scenarios/che-tao/v0.3/incident.json', 'byteLength': len(self.packet),
                      'sha256': hashlib.sha256(self.packet).hexdigest()}
        (folder / 'incident.json').write_bytes(self.packet)
        (folder / 'manifest.json').write_text(json.dumps({'incidentId': 'event', 'datasetVersion': 'v1', 'workspace': self.asset}))
        (self.root / 'scenarios/incident-v1.schema.json').write_text('{}')

    def test_serves_same_snapshot_and_explicit_api_configuration(self):
        server = create_server(self.root, port=0)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            base = f'http://127.0.0.1:{server.server_port}'
            with urlopen(base + '/api/v1/incidents/event/workspace') as response:
                self.assertEqual(response.read(), self.packet)
                self.assertEqual(response.headers['ETag'], '"' + self.asset['sha256'] + '"')
            with urlopen(base + '/workspace-config.json') as response:
                self.assertEqual(json.load(response), {'dataSource': 'api', 'offline': False, 'manifestUrl': '/scenarios/che-tao/v0.3/manifest.json'})
            with self.assertRaises(HTTPError) as error:
                urlopen(base + '/api/v1/incidents/unknown/workspace')
            self.assertEqual(error.exception.code, 404)
        finally:
            server.shutdown(); server.server_close(); thread.join()

    def test_drill_is_opt_in_and_refuses_stale_writes(self):
        from urllib.request import Request
        for enabled in [False, True]:
            with create_server(self.root, port=0, drill=enabled) as server:
                thread = threading.Thread(target=server.serve_forever, daemon=True)
                thread.start()
                try:
                    url=f'http://127.0.0.1:{server.server_port}/api/drill'
                    if not enabled:
                        with self.assertRaises(HTTPError) as missing:
                            urlopen(url)
                        self.assertEqual(missing.exception.code,404)
                        continue
                    initial=json.load(urlopen(url))
                    def save(key):
                        return urlopen(Request(url,data=json.dumps({'session':initial['session'],'revision':0,'key':key,'version':0,'value':'[]'}).encode(),headers={'Content-Type':'application/json'}))
                    key='dear.rescue-order.v1:example'
                    self.assertEqual(json.load(save(key))['records'][key]['version'],1)
                    with self.assertRaises(HTTPError) as conflict:
                        save(key)
                    self.assertEqual(conflict.exception.code,409)
                    with self.assertRaises(HTTPError) as stale:
                        save('dear.rescue-order.v1:different')
                    self.assertEqual(stale.exception.code,409)
                    with self.assertRaises(HTTPError) as denied:
                        save('dear.demo-session.v1')
                    self.assertEqual(denied.exception.code,400)

                    # Resident hold guidance written after dispatch must NOT invalidate a team's rescue-order response
                    # that already observed the dispatch revision, whereas a new signal/hazard MUST return 409.
                    after_order = json.load(urlopen(url))
                    order_rev = after_order['revision']
                    order_ver = after_order['records'][key]['version']
                    guidance_res = json.load(urlopen(Request(
                        url,
                        data=json.dumps({
                            'session': initial['session'],
                            'revision': order_rev,
                            'key': 'dear.resident-guidance.v1:example',
                            'version': 0,
                            'value': '[]'
                        }).encode(),
                        headers={'Content-Type': 'application/json'}
                    )))
                    self.assertGreater(guidance_res['revision'], order_rev)
                    # Team accepts using order_rev (pre-guidance) — must succeed (200).
                    accepted = json.load(urlopen(Request(
                        url,
                        data=json.dumps({
                            'session': initial['session'],
                            'revision': order_rev,
                            'key': key,
                            'version': order_ver,
                            'value': '["accepted"]'
                        }).encode(),
                        headers={'Content-Type': 'application/json'}
                    )))
                    self.assertEqual(accepted['records'][key]['version'], order_ver + 1)
                    # A new hazard signal bumps hazardRevision and MUST reject stale rescue-order writes with 409.
                    after_accept_rev = accepted['revision']
                    urlopen(Request(
                        url,
                        data=json.dumps({
                            'session': initial['session'],
                            'revision': after_accept_rev,
                            'key': 'dear.signals.v1:v1',
                            'version': 0,
                            'value': '[]'
                        }).encode(),
                        headers={'Content-Type': 'application/json'}
                    ))
                    with self.assertRaises(HTTPError) as hazard_stale:
                        urlopen(Request(
                            url,
                            data=json.dumps({
                                'session': initial['session'],
                                'revision': after_accept_rev,
                                'key': key,
                                'version': order_ver + 1,
                                'value': '["contact"]'
                            }).encode(),
                            headers={'Content-Type': 'application/json'}
                        ))
                    self.assertEqual(hazard_stale.exception.code, 409)
                finally:
                    server.shutdown()
                    thread.join()

    def test_second_server_cannot_silently_take_an_existing_port(self):
        with create_server(self.root, port=0) as first:
            with self.assertRaises(OSError):
                create_server(self.root, port=first.server_port)

    def test_refuses_corrupt_snapshot_before_opening_server(self):
        (self.root / 'scenarios/che-tao/v0.3/incident.json').write_bytes(b'changed data')
        with self.assertRaisesRegex(ValueError, 'checksum'):
            create_server(self.root, port=0)

    def test_offline_configuration_explicitly_uses_prepared_packet(self):
        server = create_server(self.root, port=0, offline=True)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with urlopen(f'http://127.0.0.1:{server.server_port}/workspace-config.json') as response:
                self.assertEqual(json.load(response), {'dataSource': 'prepared', 'offline': True, 'manifestUrl': '/scenarios/che-tao/v0.3/manifest.json'})
        finally:
            server.shutdown(); server.server_close(); thread.join()


if __name__ == '__main__':
    unittest.main()
