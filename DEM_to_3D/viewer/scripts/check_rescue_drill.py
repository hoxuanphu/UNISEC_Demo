"""Verify isolated browser profiles against a disposable, loopback-only drill."""
import argparse
import threading
from playwright.sync_api import expect, sync_playwright
from serve_workspace import create_server


def run(chrome):
    with create_server(port=0, drill=True) as server, sync_playwright() as playwright:
        base = f'http://127.0.0.1:{server.server_port}'
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        browser = playwright.chromium.launch(headless=True, executable_path=chrome)
        errors = []

        def profile(query):
            context = browser.new_context(viewport={'width': 1440, 'height': 960})
            context.route('**/*', lambda route: route.continue_() if route.request.url.startswith(
                (base+'/', 'blob:', 'data:')) else route.abort())
            page = context.new_page()
            page.on('pageerror', lambda error: errors.append(str(error)))
            page.goto(base+'/?map=2d&lang=en&drill=1'+query)
            return page

        try:
            public = profile('&workspace=public')
            admin = profile('&demoRole=manager')
            citizen = profile('')
            team = profile('&demoRole=manager&workspace=team')
            expect(team.locator('.drill-team')).to_contain_text('Connected', timeout=30000)
            citizen.get_by_role('button', name='Enter app', exact=True).click()
            expect(citizen.locator('.drill-status')).to_contain_text('Connected', timeout=30000)
            expect(citizen.get_by_role('button', name='Ask for rescue', exact=True)).to_be_visible(timeout=15000)
            citizen.context.set_offline(True)
            expect(citizen.locator('.drill-status')).to_contain_text('Disconnected',timeout=10000)
            citizen.get_by_role('button', name='Ask for rescue', exact=True).click()
            expect(citizen.locator('.drill-outbox')).to_contain_text('SOS queued',timeout=6000)
            expect(citizen.locator('.citizen-help-sent')).to_have_count(0)
            citizen.context.set_offline(False)
            expect(citizen.locator('.drill-outbox')).to_have_count(0,timeout=12000)
            expect(citizen.locator('.citizen-help-sent')).to_be_visible(timeout=15000)
            expect(public.locator('.drill-public')).to_contain_text('1 rescue request',timeout=10000)
            assert 'GPS-AP01' not in public.locator('body').inner_text()
            admin.bring_to_front()
            admin.locator('[data-resident-device="GPS-AP01"]').click()
            detail = admin.locator('#response-details')
            expect(detail.locator('article[data-kind="help"]')).to_have_count(1,timeout=15000)
            detail.get_by_role('button', name='Dispatch team', exact=True).click()
            send = admin.locator('.journey-rescue-dispatch')
            expect(send).to_be_enabled(timeout=40000)
            send.click()
            expect(admin.locator('.drill-status')).to_contain_text('Awaiting team confirmation',timeout=10000)
            team.bring_to_front()
            expect(team.locator('.drill-map .leaflet-overlay-pane path').first).to_be_attached(timeout=10000)
            team.get_by_role('button', name='Decline',exact=True).click()
            expect(admin.locator('.drill-status')).to_contain_text('Declined',timeout=10000)
            admin.bring_to_front()
            admin.locator('[data-resident-device="GPS-AP01"]').click()
            detail.get_by_role('button',name='Dispatch team',exact=True).click(timeout=8000)
            expect(send).to_be_enabled(timeout=40000)
            send.click()
            team.bring_to_front()
            route = team.get_by_role('combobox', name='Approach route')
            expect(route).to_be_visible(timeout=10000)
            assert route.locator('option').count() >= 2
            route.select_option(index=1)
            alternative = route.input_value()
            team.get_by_role('button', name='Accept mission',exact=True).click(timeout=10000)
            expect(admin.locator('.drill-status')).to_contain_text('Team accepted',timeout=10000)
            expect(citizen.locator('.drill-status')).to_contain_text('Team accepted',timeout=10000)
            state=admin.request.get(base+'/api/drill').json()
            import json
            order=json.loads(next(v['value'] for k,v in state['records'].items() if k.startswith('dear.rescue-order.')))
            assert order['choiceId']==alternative and 'alternatives' not in order
            citizen.context.set_offline(True)
            expect(citizen.locator('.drill-status')).to_contain_text('Disconnected',timeout=12000)
            citizen.context.set_offline(False)
            expect(citizen.locator('.drill-status')).to_have_attribute('data-connected','true',timeout=12000)
            for page in [team,admin,citizen]:
                page.evaluate("const now=Date.now;Date.now=()=>now()+20000000")
            team.bring_to_front()
            team.get_by_role('button',name='Confirm contact',exact=True).click(timeout=12000)
            expect(admin.locator('.drill-status')).to_contain_text('Contact confirmed',timeout=10000)
            team.get_by_role('button',name='Confirm handover',exact=True).click()
            expect(citizen.locator('.drill-status')).to_contain_text('Handover confirmed',timeout=10000)
            # Inject a synthetic slide at the SOS and ensure the existing order cannot continue.
            state = admin.request.get(base+'/api/drill').json()
            key = next(k for k in state['records'] if k.startswith('dear.signals.'))
            entry = state['records'][key]
            reports = json.loads(entry['value'])
            assert len(reports)==1
            hazard = json.loads(entry['value'])[0]
            hazard['id'] = 'slide-at-target'
            hazard['feature']['properties']['dearObservation']['kind'] = 'suspected-landslide'
            response = admin.request.post(base+'/api/drill',data={
                'session':state['session'],'key':key,'version':entry['version'],
                'revision':state['revision'],'value':json.dumps(reports+[hazard])})
            assert response.ok,response.status
            expect(team.locator('.drill-team')).to_contain_text('Suspended',timeout=10000)
            expect(admin.locator('.rescue-invalid')).to_be_visible(timeout=10000)
            expect(public.locator('.drill-public')).to_contain_text('1 hazard reports',timeout=10000)

            # FE-F05 regression: offline:true in workspace-config.json must block all /api/drill polling even with ?drill=1.
            offline_ctx = browser.new_context(viewport={'width': 1440, 'height': 960})
            drill_hits = []
            def route_offline(route):
                url_req = route.request.url
                if '/api/drill' in url_req:
                    drill_hits.append(url_req)
                    route.abort()
                elif url_req.endswith('/workspace-config.json'):
                    route.fulfill(
                        status=200,
                        content_type='application/json',
                        body=json.dumps({
                            'dataSource': 'prepared',
                            'offline': True,
                            'manifestUrl': '/scenarios/che-tao/v0.3/manifest.json'
                        })
                    )
                elif url_req.startswith((base + '/', 'blob:', 'data:')):
                    route.continue_()
                else:
                    route.abort()
            offline_ctx.route('**/*', route_offline)
            offline_page = offline_ctx.new_page()
            offline_page.on('pageerror', lambda error: errors.append(str(error)))
            offline_page.goto(base + '/?map=2d&lang=en&drill=1&demoRole=manager')
            expect(offline_page.locator('.map-pin:visible').first).to_be_visible(timeout=30000)
            offline_page.wait_for_timeout(2500)
            assert not drill_hits, f'FE-F05 regression: offline config still polled Drill: {drill_hits}'
            offline_ctx.close()

            assert not errors, errors
            print('Drill passed: public summary, SOS, route, order, acceptance, reconnect, contact, handover and FE-F05 offline guard.')
        finally:
            browser.close()
            server.shutdown()
            thread.join()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--chrome')
    run(parser.parse_args().chrome)
