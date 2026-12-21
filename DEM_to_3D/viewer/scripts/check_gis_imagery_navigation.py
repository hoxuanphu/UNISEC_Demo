"""Reach imagery search directly, preserve work, and use imported or drawn search areas."""
import argparse
import json
from pathlib import Path
from playwright.sync_api import expect, sync_playwright
from browser_preferences import use_vietnamese
from gis_browser_actions import gis_task, map_tool, publish_draft


def run(url, chrome=None, captures=None):
    area = [[103.94, 21.62], [104.15, 21.62], [104.15, 21.95], [103.94, 21.95], [103.94, 21.62]]
    polygon = {'type': 'Feature', 'properties': {'name': 'Vùng khảo sát đã nhập'},
               'geometry': {'type': 'Polygon', 'coordinates': [area]}}
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True, executable_path=chrome)
        context = use_vietnamese(browser.new_context(viewport={'width': 1440, 'height': 960}))
        context.route('**/*', lambda route: route.continue_() if route.request.url.startswith(url + '/') else route.abort())
        page = context.new_page()
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.goto(url + '/?map=2d&offline=1&demoRole=manager')
        expect(page.locator('.incident-overview-heading')).to_be_visible(timeout=30000)
        map_tool(page, 'Dữ liệu GIS').click()
        workspace = page.locator('.geodata-workspace')
        expect(workspace.locator('.geodata-data-tools, [role=tab]')).to_have_count(0)
        before = page.evaluate("localStorage.getItem('dear.gis.v2')")
        gis_task(page, 'imagery')
        expect(workspace.get_by_role('heading', name='Tìm ảnh vệ tinh', exact=True)).to_have_count(1)
        expect(page.get_by_role('button', name='Tìm ảnh', exact=True)).to_be_disabled()
        expect(workspace.locator('.catalog-results, .catalog-selection')).to_have_count(0)
        expect(workspace.locator('.geodata-snap')).to_be_hidden()
        page.get_by_role('button', name='Vẽ hình chữ nhật', exact=True).click()
        expect(workspace.locator('.geodata-snap')).to_be_visible()
        surface = workspace.locator('.geodata-map-surface')
        surface.click(position={'x': 180, 'y': 150})
        surface.click(position={'x': 420, 'y': 360})
        expect(workspace.locator('.geodata-drawing-bar')).to_be_hidden()
        expect(page.get_by_role('button', name='Tìm ảnh', exact=True)).to_be_enabled()
        assert page.evaluate("localStorage.getItem('dear.gis.v2')") == before
        page.get_by_role('combobox', name='Bộ sản phẩm', exact=True).select_option('optical')
        page.get_by_role('spinbutton', name='Mây toàn cảnh', exact=True).fill('75')
        page.get_by_role('button', name='Về dữ liệu GIS', exact=True).click()
        expect(page.get_by_role('button', name='Tìm ảnh vệ tinh', exact=True)).to_be_focused()
        # Keep regular import/export on Data, and adopt an imported polygon only after confirmation.
        page.get_by_role('button', name='Nhập dữ liệu', exact=True).click()
        dialog = page.get_by_role('dialog', name='Nhập dữ liệu', exact=True)
        dialog.locator('input[type=file]').set_input_files({'name': 'search-area.geojson', 'mimeType': 'application/geo+json', 'buffer': json.dumps(polygon).encode()})
        expect(dialog).to_have_count(0)
        gis_task(page, 'imagery')
        expect(page.get_by_role('combobox', name='Bộ sản phẩm', exact=True)).to_have_value('optical')
        expect(page.get_by_role('spinbutton', name='Mây toàn cảnh', exact=True)).to_have_value('75')
        picker = page.get_by_role('combobox', name='Vùng tìm ảnh', exact=True)
        original = picker.input_value()
        imported = picker.locator('option').filter(has_text='Vùng khảo sát đã nhập').get_attribute('value')
        picker.select_option(imported)
        review = page.get_by_role('dialog', name='Đổi vai trò của vùng?', exact=True)
        review.get_by_role('button', name='Hủy', exact=True).click()
        expect(picker).to_have_value(original)
        picker.select_option(imported)
        review.get_by_role('button', name='Áp dụng', exact=True).click()
        expect(picker).to_have_value(imported)
        page.get_by_role('button', name='Tìm ảnh', exact=True).click()
        rows = workspace.locator('.catalog-results li')
        expect(rows.first).to_be_visible()
        rows.first.get_by_role('checkbox').check()
        expect(workspace.locator('.catalog-selection h2')).to_contain_text('1')
        page.get_by_role('button', name='Về dữ liệu GIS', exact=True).click()
        workspace.locator('.geodata-layers input[type=search]').fill('Scar')
        gis_task(page, 'imagery')
        expect(workspace.locator('.catalog-selection h2')).to_contain_text('1')
        page.keyboard.press('Escape')
        expect(workspace.locator('#geo-panel-layers')).to_be_visible()
        expect(workspace.locator('.geodata-layers input[type=search]')).to_have_value('Scar')
        expect(workspace).to_be_visible()
        workspace.locator('.geodata-layers input[type=search]').fill('')
        publish_draft(page)
        saved = json.loads(page.evaluate("localStorage.getItem('dear.gis.v2')"))
        assert [record['id'] for record in saved['records'] if record['role'] == 'aoi'] == [imported]
        # Both languages and display modes retain usable controls and a single scroll owner.
        for locale in ['vi', 'en']:
            page.set_viewport_size({'width': 1440, 'height': 960})
            page.evaluate('value => localStorage.setItem("dear.locale", value)', locale)
            page.reload()
            map_tool(page, 'Dữ liệu GIS' if locale == 'vi' else 'GIS data').click()
            page.get_by_role('button', name='Tìm ảnh vệ tinh' if locale == 'vi' else 'Find satellite imagery', exact=True).click()
            panel = workspace.locator('#geo-panel-imagery')
            for theme in ['light', 'dark']:
                page.evaluate('value => document.documentElement.dataset.theme = value', theme)
                for width in [1440, 1024, 390, 320]:
                    page.set_viewport_size({'width': width, 'height': 900})
                    expect(panel).to_be_visible()
                    assert panel.evaluate('e => e.scrollWidth <= e.clientWidth + 1'), (locale, theme, width)
                    expect(workspace.locator('.geodata-imagery-heading button')).to_be_in_viewport()
                    panel.locator('.catalog-search').scroll_into_view_if_needed()
                    expect(panel.locator('.catalog-search')).to_be_in_viewport()
                    if captures and width in [1440, 320]:
                        captures.mkdir(parents=True, exist_ok=True)
                        panel.evaluate('e => e.scrollTop = 0')
                        page.screenshot(path=str(captures / f'imagery-{locale}-{theme}-{width}.png'))
            page.set_viewport_size({'width': 390, 'height': 900})
            panel.locator('#geo-panel-aoi').scroll_into_view_if_needed()
            panel.get_by_role('button', name='Vẽ hình chữ nhật' if locale == 'vi' else 'Draw rectangle', exact=True).click()
            expect(surface).to_be_visible()
            surface.click(position={'x': 65, 'y': 160})
            surface.click(position={'x': 230, 'y': 350})
            expect(panel).to_be_visible()
            expect(workspace.locator('.geodata-mobile-tabs button').first).to_have_attribute('aria-pressed', 'true')
            publish_draft(page)
        assert not errors, errors
        browser.close()
    print('GIS imagery navigation passed: direct entry, one area/catalog flow, imported-area confirmation, draft safety, preserved filters/selections, Escape/focus, mobile drawing return, EN/VI and light/dark at 320–1440 px offline.')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--url', default='http://127.0.0.1:5173')
    parser.add_argument('--chrome')
    parser.add_argument('--captures', type=Path)
    args = parser.parse_args()
    run(args.url.rstrip('/'), args.chrome, args.captures)
