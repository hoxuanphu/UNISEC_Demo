"""A commit in another tab must not let Undo delete another tab's newly published report."""
from browser_preferences import use_vietnamese
import argparse
from playwright.sync_api import sync_playwright, expect
from gis_storage import write_local_ops


def check_outbox(page):
    """Real IndexedDB, controlled Drill transport and clock, including an abandoned lease."""
    result = page.evaluate("""async () => {
        const {createLocalOutbox} = await import('/src/repositories/local/outbox.ts');
        let now = 1000, session = 'A';
        const ownerId = crypto.randomUUID();
        const create = () => createLocalOutbox({now: () => now, leaseMs: 500});
        const box = create(), other = create();
        const scope = ['fixture', ownerId];
        const queue = id => box.enqueue({
            id, ownerId, incidentVersion: scope[0], sessionId: session,
            createdAt: new Date(now).toISOString(), idempotencyKey: id,
            record: {id, feature: {type: 'Feature', geometry: {type: 'Point', coordinates: [104, 21]},
                properties: {dearObservation: {schema: 'field-observation/v1', kind: 'help'},
                             dearSubmission: {authorId: ownerId}}}}
        });
        await queue('first');
        await queue('second');
        const sent = [];
        const transport = {send: async payload => {
            sent.push([payload.record.id, payload.sessionId]);
            session = 'B';
            return {status: 'saved'};
        }};
        const first = await box.flush(...scope, () => session, transport);
        const [stale] = await box.list(...scope);
        await other.reconcileStale(stale.id, session);
        const discard = await box.discardStale(stale, () => session);
        const started = new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(Error('No lease acquired')), 5000);
            void other.flush(...scope, session, {send: () => {
                clearTimeout(timer);
                resolve();
                return new Promise(() => {});
            }}).catch(reject);
        });
        await started;
        const blocked = await box.flush(...scope, session, transport);
        now += 501;
        const recovered = await box.flush(...scope, session, transport);
        return {sent, first, stale: stale.status, discard, blocked, recovered, left: await box.list(...scope)};
    }""")
    assert result['first']['synced'] == ['first'] and result['first']['deferred'] == ['second'], result
    assert result['stale'] == 'stale-session' and result['discard'] == 'refused', result
    assert result['blocked']['nextLeaseExpiryMs'] == 1500 and not result['blocked']['synced'], result
    assert result['sent'] == [['first', 'A'], ['second', 'B']], result
    assert result['recovered']['synced'] == ['second'] and not result['left'], result


def run(url, chrome):
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True, executable_path=chrome)
        context = use_vietnamese(browser.new_context())
        page = use_vietnamese(context.new_page())
        page.goto(url + '/?offline=1&workspace=geodata')
        expect(page.locator('.geodata-workspace')).to_be_visible()
        # Mount the real persistence hook independently of the GIS draft wrapper.
        page.evaluate("""async () => {
            const {default: React} = await import('/node_modules/.vite/deps/react.js');
            const {default: {createRoot}} = await import('/node_modules/.vite/deps/react-dom_client.js');
            const {useGeometrySession} = await import('/src/features/geodata/useGeometrySession.ts');
            const host = document.createElement('div'); host.id = 'storage-fixture'; Object.assign(host.style, {position:'fixed',top:'100px',left:'400px',zIndex:10000}); document.body.append(host);
            function Fixture() {
                const s = useGeometrySession();
                return React.createElement('div', null,
                    React.createElement('button', {onClick: () => s.importText('Local: POINT(104 21)', 'reference')}, 'Import fixture'),
                    React.createElement('button', {onClick: s.undo, disabled: !s.canUndo}, 'Undo fixture'),
                    React.createElement('output', null, s.records.map(r => r.name).join(',')));
            }
            window.fixtureRoot = createRoot(host); fixtureRoot.render(React.createElement(Fixture));
        }""")
        fixture = page.locator('#storage-fixture')
        fixture.get_by_role('button', name='Import fixture').click()
        expect(fixture.get_by_role('button', name='Undo fixture')).to_be_enabled()
        second = use_vietnamese(context.new_page()); second.goto(url + '/?offline=1&workspace=geodata')
        expect(second.locator('.geodata-workspace')).to_be_visible()
        # An unrelated scenario edit must not destroy a valid geometry Undo history.
        second.evaluate("""async () => {
            const {syncPublishedEditsToIdb} = await import('/src/repositories/migration/migrateLegacy.ts');
            await syncPublishedEditsToIdb({datasetVersion: 'other', edits: []});
        }""")
        page.wait_for_timeout(100)
        expect(fixture.get_by_role('button', name='Undo fixture')).to_be_enabled()
        second.evaluate("""async () => {
            const {readPublishedGisAsync, syncPublishedRecordsToIdb} = await import('/src/repositories/migration/migrateLegacy.ts');
            const {records} = await readPublishedGisAsync();
            await syncPublishedRecordsToIdb({base: records, records: [...records, {...records[0], id:'external-report', name:'External report'}]});
        }""")
        expect(fixture.locator('output')).to_contain_text('External report')
        expect(fixture.get_by_role('button', name='Undo fixture')).to_be_disabled()
        page.evaluate('fixtureRoot.unmount()')
        # The published scenario snapshot also reaches resident/manager hooks without reload.
        page.evaluate("""async () => {
            const {default: React} = await import('/node_modules/.vite/deps/react.js');
            const {default: {createRoot}} = await import('/node_modules/.vite/deps/react-dom_client.js');
            const {useScenarioRevision} = await import('/src/features/access/useScenarioRevision.ts');
            const host = document.createElement('div'); host.id = 'revision-fixture'; Object.assign(host.style, {position:'fixed',top:'100px',left:'400px',zIndex:10000,background:'white'}); document.body.append(host);
            function Fixture() {
                const s = useScenarioRevision('sync-fixture');
                return React.createElement('div', null,
                    React.createElement('button', {onClick: () => s.change(true)}, 'Apply revision fixture'),
                    React.createElement('output', null, JSON.stringify(s.revision)));
            }
            window.revisionRoot = createRoot(host);
            revisionRoot.render(React.createElement(React.Fragment, null, React.createElement(Fixture), React.createElement(Fixture)));
        }""")
        revision = page.locator('#revision-fixture')
        revision.get_by_role('button', name='Apply revision fixture').first.click()
        for output in revision.locator('output').all(): expect(output).to_contain_text('"applied":true')
        write_local_ops(second, 'dear.scenario-revision.v1:sync-fixture', '{"applied":false,"at":null}')
        for output in revision.locator('output').all(): expect(output).to_contain_text('"applied":false')
        write_local_ops(second, 'dear.scenario-revision.v1:sync-fixture', '{"applied":true,"at":"2026-09-29T03:00:00Z"}')
        for output in revision.locator('output').all(): expect(output).to_contain_text('2026-09-29T03:00:00Z')
        write_local_ops(second, 'dear.scenario-revision.v1:sync-fixture', None)
        for output in revision.locator('output').all(): expect(output).to_contain_text('"applied":false')
        page.evaluate('revisionRoot.unmount()')
        # Two independent consumers must atomically claim a single dispatch.
        result = page.evaluate("""async () => {
            const {createLocalRepositories} = await import('/src/repositories/local/index.ts');
            const {storageKeys} = await import('/src/shared/storage/storageKeys.ts');
            const scope = crypto.randomUUID();
            const key = storageKeys.rescueOrder(scope);
            const open = () => createLocalRepositories().ops.dispatch.store(scope, JSON.parse);
            const a = open(), b = open();
            const statuses = await Promise.all([a, b].map((store, i) =>
                store.update(latest => latest ? null : {id: String(i)})));
            const remove = Storage.prototype.removeItem;
            Storage.prototype.removeItem = function (name) {
                if (name === key) throw new DOMException('Denied', 'SecurityError');
                remove.call(this, name);
            };
            let cleared;
            try { cleared = await a.clear(); }
            finally { Storage.prototype.removeItem = remove; }
            const fresh = open();
            const snapshot = await new Promise((resolve, reject) => {
                const timer = setTimeout(() => reject(Error('localOps hydration timeout')), 5000);
                const stop = fresh.subscribe(() => {
                    const state = fresh.snapshot();
                    if (state.loading) return;
                    clearTimeout(timer);
                    stop();
                    resolve(state);
                });
            });
            return {statuses: statuses.sort(), cleared, mirror: localStorage.getItem(key), snapshot};
        }""")
        assert result['statuses'] == ['refused', 'saved'], result
        assert result['cleared'] == 'saved' and result['mirror'], result
        assert result['snapshot'] == {'value': None, 'error': False}, result
        check_outbox(page)
        browser.close()
    print('GIS storage sync passed: external records reset stale Undo; scenario-only events retain it.')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--url', default='http://127.0.0.1:5353')
    parser.add_argument('--chrome')
    args = parser.parse_args(); run(args.url.rstrip('/'), args.chrome)
