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
        assert not errors, errors
        browser.close()
        print("Storage migration passed: resumable IndexedDB cutover, idempotent reload, async publish and two-tab conflict.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--url", default="http://127.0.0.1:5213")
    parser.add_argument("--chrome")
    args = parser.parse_args()
    run(args.url.rstrip("/"), args.chrome)
