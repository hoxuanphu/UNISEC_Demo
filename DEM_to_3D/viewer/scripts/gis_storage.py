"""Browser fixtures for the local store.

IndexedDB `dear-local-db` is authoritative. `localStorage['dear.gis.v2']` is read once, by the
migration of a device that has not been cut over, and is a write-only mirror afterwards. A fixture
that edits only the mirror therefore changes nothing: assertions read IndexedDB, and fixtures
either return the device to its pre-migration state or make the real store fail.
"""

GIS_STORES = ['gisLayers', 'landslides', 'savedRoutes', 'fieldReports', 'scenarioEdits', 'gisMeta', 'migrationState']


def _store(page, body, arg=None):
    """Run `body(db, arg)` against the app's database without creating it."""
    return page.evaluate("""async ([source, arg]) => {
        const names = await indexedDB.databases();
        if (!names.some(entry => entry.name === 'dear-local-db')) return null;
        const db = await new Promise((resolve, reject) => {
            const request = indexedDB.open('dear-local-db');
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
        try { return await (0, eval)('(' + source + ')')(db, arg); } finally { db.close(); }
    }""", [body, arg])


def read_gis(page):
    """The published workspace as committed to IndexedDB, in published order."""
    return _store(page, """(db, stores) => new Promise((resolve, reject) => {
        const tx = db.transaction(stores, 'readonly'), rows = {};
        for (const name of stores) tx.objectStore(name).getAll().onsuccess = event => { rows[name] = event.target.result; };
        tx.onerror = () => reject(tx.error);
        tx.oncomplete = () => {
            const meta = rows.gisMeta[0];
            if (!meta) return resolve(null);
            const byId = new Map(['gisLayers', 'landslides', 'savedRoutes', 'fieldReports'].flatMap(name => rows[name]).map(r => [r.id, r]));
            const ordered = meta.recordOrder.filter(id => byId.has(id)).map(id => byId.get(id));
            const listed = new Set(meta.recordOrder);
            for (const [id, record] of byId) if (!listed.has(id)) ordered.push(record);
            resolve({records: ordered, scenarios: Object.fromEntries(rows.scenarioEdits.map(row => [row.datasetVersion, row.edits])),
                     installedSources: meta.installedSources, version: meta.version});
        };
    })""", GIS_STORES)


def adopt_legacy_gis(page):
    """Forget the cutover, so the next load migrates whatever `dear.gis.v2` holds now.

    Call after editing (or removing) the legacy key and before reloading. The fixture then enters
    through the shipped migration, including its validation, instead of writing app stores by hand.
    """
    _store(page, """(db, stores) => new Promise((resolve, reject) => {
        const tx = db.transaction(stores, 'readwrite');
        for (const name of stores) tx.objectStore(name).clear();
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => reject(tx.error);
    })""", GIS_STORES)


def block_gis_writes(page):
    """The device is full: every IndexedDB write of published GIS data is refused."""
    page.evaluate("""stores => {
        const put = IDBObjectStore.prototype.put;
        window.restoreGisWrites = () => { IDBObjectStore.prototype.put = put; };
        IDBObjectStore.prototype.put = function (...args) {
            if (stores.includes(this.name)) throw new DOMException('Full', 'QuotaExceededError');
            return put.apply(this, args);
        };
    }""", GIS_STORES)


def restore_gis_writes(page):
    page.evaluate('() => window.restoreGisWrites()')


def write_local_ops(page, key, text):
    """Commit an operational record as another tab would (None deletes) and announce it."""
    done = _store(page, """(db, row) => new Promise((resolve, reject) => {
        const tx = db.transaction(['localOps'], 'readwrite');
        tx.objectStore('localOps').put({...row, updatedAt: new Date().toISOString()});
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => reject(tx.error);
    })""", {'key': key, 'value': text})
    assert done, 'The app has not opened its local database yet'
    page.evaluate("""key => {
        const channel = new BroadcastChannel('dear:local-ops-sync');
        channel.postMessage({key}); channel.close();
        window.dispatchEvent(new CustomEvent('dear:local-ops-changed', {detail: key}));
    }""", key)


def read_local_ops(page, prefix):
    """[(key, text)] for operational records whose key starts with `prefix`."""
    rows = _store(page, """(db, prefix) => new Promise((resolve, reject) => {
        const request = db.transaction(['localOps'], 'readonly').objectStore('localOps').getAll();
        request.onsuccess = () => resolve(request.result.filter(row => row.key.startsWith(prefix)).map(row => [row.key, row.value]));
        request.onerror = () => reject(request.error);
    })""", prefix)
    return [tuple(row) for row in rows or []]
