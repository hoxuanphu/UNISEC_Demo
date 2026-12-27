"""Verify real Chromium IndexedDB migration, idempotent reload, async publish and two-tab conflict."""
import argparse
import time
from playwright.sync_api import expect, sync_playwright
from browser_preferences import use_vietnamese
from gis_browser_actions import gis_task, map_tool


def wait_for_idb_verified(page, timeout_s: float = 15.0):
    deadline = time.monotonic() + timeout_s
    last_state = None
    while time.monotonic() < deadline:
        last_state = read_idb_state(page)
        if (
            last_state
            and last_state.get("gisMeta")
            and last_state["gisMeta"][0].get("activeStore") == "indexeddb"
            and last_state.get("migrationState")
            and last_state["migrationState"][0].get("status") == "verified"
        ):
            return last_state
        time.sleep(0.15)
    raise AssertionError(f"Timed out waiting for verified IndexedDB migration; last state={last_state}")


def read_idb_state(page):
    return page.evaluate("""async () => {
      if (indexedDB.databases) {
        const dbs = await indexedDB.databases();
        if (!dbs.some((entry) => entry.name === 'dear-local-db')) return null;
      }
      return await new Promise((resolve, reject) => {
        const req = indexedDB.open('dear-local-db');
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains('gisMeta')) {
            db.close();
            resolve(null);
            return;
          }
          const tx = db.transaction(['gisLayers', 'landslides', 'savedRoutes', 'fieldReports', 'scenarioEdits', 'gisMeta', 'migrationState'], 'readonly');
          const out = {};
          for (const name of ['gisLayers', 'landslides', 'savedRoutes', 'fieldReports', 'scenarioEdits', 'gisMeta', 'migrationState']) {
            tx.objectStore(name).getAll().onsuccess = (ev) => { out[name] = ev.target.result; };
          }
          tx.oncomplete = () => { db.close(); resolve(out); };
          tx.onerror = () => { db.close(); reject(tx.error); };
        };
      });
    }""")


def run(url: str, chrome: str | None):
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True, executable_path=chrome)
        context = use_vietnamese(browser.new_context(viewport={"width": 1440, "height": 960}))
        context.route("**/*", lambda route: route.continue_() if route.request.url.startswith(url + "/") else route.abort())
        page = use_vietnamese(context.new_page())
        errors = []
        page.on("pageerror", lambda err: errors.append(str(err)))

        # Seed legacy dear.gis.v2 before the app first opens IndexedDB.
        page.goto(url + "/workspace-config.json")
        page.evaluate("""() => {
          localStorage.setItem('dear.gis.v2', JSON.stringify({
            schema: 'dear-gis/v2',
            records: [{
              id: 'legacy-migrated-point',
              name: 'Điểm kế thừa',
              role: 'reference',
              visible: true,
              source: { name: 'legacy', format: 'coordinate', importedAt: '2026-10-15T00:00:00Z' },
              feature: { type: 'Feature', properties: { name: 'Điểm kế thừa' }, geometry: { type: 'Point', coordinates: [104.041, 21.715] } }
            }],
            scenarios: {}
          }));
        }""")
        page.goto(url + "/?offline=1&map=2d&demoRole=manager")
        expect(page.locator(".map-pin:visible").first).to_be_visible(timeout=30000)

        # Wait for migration to reach verified status in real IndexedDB.
        state1 = wait_for_idb_verified(page)
        assert state1["gisMeta"][0]["activeStore"] == "indexeddb"
        assert state1["migrationState"][0]["status"] == "verified"
        assert any(r["id"] == "legacy-migrated-point" for r in state1["gisLayers"])
        # Legacy source must not be auto-deleted.
        assert page.evaluate("localStorage.getItem('dear.gis.v2')") is not None

        # Second load is idempotent with zero duplicate records.
        page.reload()
        expect(page.locator(".map-pin:visible").first).to_be_visible(timeout=30000)
        state2 = read_idb_state(page)
        assert len(state2["gisLayers"]) == len(state1["gisLayers"])

        # Open two tabs, edit in both, publish tab 1, verify tab 2 reports GIS_CONFLICT cleanly.
        tab2 = use_vietnamese(context.new_page())
        tab2.on("pageerror", lambda err: errors.append(str(err)))
        tab2.goto(url + "/?offline=1&map=2d&demoRole=manager")
        expect(tab2.locator(".map-pin:visible").first).to_be_visible(timeout=30000)

        for tab, label in [(page, "Điểm tab 1"), (tab2, "Điểm tab 2")]:
            tab.bring_to_front()
            map_tool(tab, "Dữ liệu GIS").click()
            gis_task(tab)
            ws = tab.locator(".geodata-workspace")
            ws.get_by_role("button", name="Thêm điểm tọa độ", exact=True).click()
            dlg = tab.get_by_role("dialog", name="Thêm điểm tọa độ", exact=True)
            dlg.get_by_label("Tên điểm", exact=True).fill(label)
            dlg.get_by_label("Vĩ độ (°)", exact=True).fill("21.67100")
            dlg.get_by_label("Kinh độ (°)", exact=True).fill("104.00300")
            dlg.get_by_role("button", name="Đánh dấu điểm", exact=True).click()

        page.bring_to_front()
        page.locator(".geodata-workspace").get_by_role("button", name="Áp dụng thay đổi", exact=True).click()
        page.get_by_role("dialog", name="Áp dụng thay đổi GIS?").get_by_role("button", name="Áp dụng", exact=True).click()
        expect(page.locator(".notice-toast:visible")).to_have_count(1, timeout=10000)

        tab2.bring_to_front()
        tab2.locator(".geodata-workspace").get_by_role("button", name="Áp dụng thay đổi", exact=True).click()
        confirm2 = tab2.get_by_role("dialog", name="Áp dụng thay đổi GIS?")
        confirm2.get_by_role("button", name="Áp dụng", exact=True).click()
        expect(confirm2).to_contain_text("thay đổi ở nơi khác", timeout=10000)

        final_state = read_idb_state(page)
        assert any(r["name"] == "Điểm tab 1" for r in final_state["gisLayers"])
        assert not any(r["name"] == "Điểm tab 2" for r in final_state["gisLayers"])

        # FE-F01 real Chromium regression: localStorage quota exhaustion -> publish Record A ->
        # restore localStorage -> add Record B -> IndexedDB must preserve Record A alongside Record B.
        quota_page = use_vietnamese(context.new_page())
        quota_page.on("pageerror", lambda err: errors.append(str(err)))
        quota_page.goto(url + "/?offline=1&map=2d&demoRole=manager")
        expect(quota_page.locator(".map-pin:visible").first).to_be_visible(timeout=30000)
        wait_for_idb_verified(quota_page)

        stale = tab2.evaluate("JSON.parse(localStorage.getItem('dear.gis.v2'))")
        # Simulate localStorage hitting quota during publish of Record A.
        quota_page.evaluate("""() => {
          window.__origSetItem = Storage.prototype.setItem;
          Storage.prototype.setItem = function(k, v) {
            if (k === 'dear.gis.v2') throw new DOMException('QuotaExceededError', 'QuotaExceededError');
            return window.__origSetItem.call(this, k, v);
          };
        }""")
        map_tool(quota_page, "Dữ liệu GIS").click()
        gis_task(quota_page)
        qws = quota_page.locator(".geodata-workspace")
        qws.get_by_role("button", name="Thêm điểm tọa độ", exact=True).click()
        qdlg = quota_page.get_by_role("dialog", name="Thêm điểm tọa độ", exact=True)
        qdlg.get_by_label("Tên điểm", exact=True).fill("Bản ghi A khi hết quota")
        qdlg.get_by_label("Vĩ độ (°)", exact=True).fill("21.67200")
        qdlg.get_by_label("Kinh độ (°)", exact=True).fill("104.00400")
        qdlg.get_by_role("button", name="Đánh dấu điểm", exact=True).click()
        qws.get_by_role("button", name="Áp dụng thay đổi", exact=True).click()
        quota_page.get_by_role("dialog", name="Áp dụng thay đổi GIS?").get_by_role("button", name="Áp dụng", exact=True).click()
        expect(quota_page.locator(".notice-toast:visible")).to_have_count(1, timeout=10000)

        after_a = read_idb_state(quota_page)
        assert any(r["name"] == "Bản ghi A khi hết quota" for r in after_a["gisLayers"]), "Record A missing after quota publish"
        # Restore localStorage writes, then add Record B through normal resident/non-draft path (Citizen -> gis.add).
        quota_page.evaluate("() => { Storage.prototype.setItem = window.__origSetItem; }")
        citizen_page = use_vietnamese(context.new_page())
        citizen_page.on("pageerror", lambda err: errors.append(str(err)))
        citizen_page.goto(url + "/?offline=1&map=2d")
        citizen_page.get_by_role("button", name="Vào ứng dụng", exact=True).click()
        expect(citizen_page.locator(".citizen-workspace")).to_be_visible(timeout=30000)
        citizen_page.get_by_role("button", name="Gửi ghi nhận", exact=True).click()
        form = citizen_page.locator(".citizen-report-form")
        form.get_by_role("textbox").first.fill("Bản ghi B sau khi có chỗ trống")
        village = form.locator(".citizen-position select")
        village.select_option(village.locator("option").nth(1).get_attribute("value"))
        form.get_by_role("button", name="Gửi ghi nhận", exact=True).click()
        expect(citizen_page.locator(".citizen-submission")).to_have_count(1)

        after_b = read_idb_state(quota_page)
        assert any(r["name"] == "Bản ghi A khi hết quota" for r in after_b["gisLayers"]), (
            "FE-F01 regression: Record A was lost after localStorage recovered and Record B was written!"
        )
        notes = [r["feature"]["properties"]["dearObservation"]["note"] for r in after_b["fieldReports"]]
        assert "Bản ghi B sau khi có chỗ trống" in notes, "Record B field report missing from IndexedDB"
        # The mirror catches up once the device has room again.
        mirror = citizen_page.evaluate("JSON.parse(localStorage.getItem('dear.gis.v2')).records.map(r => r.name)")
        assert "Bản ghi A khi hết quota" in mirror, mirror

        # A legacy tab still holds the pre-quota snapshot. Its extra point must
        # never replace newer layers or reports on the next migration.
        tab2.evaluate("""snapshot => {
            snapshot.records.push({...snapshot.records[0], id: 'stale-tab-point', name: 'Stale tab'});
            localStorage.setItem('dear.gis.v2', JSON.stringify(snapshot));
        }""", stale)
        quota_page.reload()
        expect(quota_page.locator(".map-pin:visible").first).to_be_visible(timeout=30000)
        restored = wait_for_idb_verified(quota_page)
        for store in ("gisLayers", "fieldReports"):
            assert restored[store] == after_b[store], f"Stale mirror changed {store}"

        assert not errors, errors
        browser.close()
        print("Storage migration passed: resumable IndexedDB cutover, idempotent reload, async publish, two-tab conflict and FE-F01 quota-recovery durability.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--url", default="http://127.0.0.1:5213")
    parser.add_argument("--chrome")
    args = parser.parse_args()
    run(args.url.rstrip("/"), args.chrome)
