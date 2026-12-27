"""GIS display, selection, filtered deletion and complete publication review, offline."""
import argparse
from pathlib import Path
from playwright.sync_api import expect, sync_playwright
from browser_preferences import use_vietnamese
from gis_browser_actions import gis_display, gis_task, map_tool, select_scenario_community
from gis_storage import adopt_legacy_gis


def run(url, chrome=None, captures=None):
    records = [{
        'id': f'gis-review-{i}', 'name': f'Điểm kiểm tra {i + 1:02}, đường vào bản trên sườn núi',
        'role': 'reference', 'visible': True,
        'source': {'name': 'field-a.kml' if i < 2 else 'field-b.kml', 'format': 'KML', 'importedAt': '2026-09-12T10:00:00Z'},
        'feature': {'type': 'Feature', 'properties': {}, 'geometry': {'type': 'Point', 'coordinates': [104.05 + i * .0002, 21.78]}},
    } for i in range(15)]
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True, executable_path=chrome)
        context = use_vietnamese(browser.new_context(viewport={'width': 1440, 'height': 960}))
        context.route('**/*', lambda route: route.continue_() if route.request.url.startswith(url + '/') else route.abort())
        page = context.new_page()
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.goto(url + '/?map=2d&offline=1&demoRole=manager')
        expect(page.locator('.incident-overview-heading')).to_be_visible(timeout=30000)
        page.evaluate('''records => {
            const data = JSON.parse(localStorage.getItem('dear.gis.v2'));
            data.records = records;
            localStorage.setItem('dear.gis.v2', JSON.stringify(data));
        }''', records)
        adopt_legacy_gis(page)
        page.reload()
        map_tool(page, 'Dữ liệu GIS').click()
        gis_task(page)
        workspace = page.locator('.geodata-workspace')
        inspector = workspace.locator('.geodata-inspector')
        layers = workspace.locator('.geodata-layers')
        layers.get_by_role('searchbox').fill('  Điểm kiểm tra 01  ')
        expect(layers.locator('.geodata-feature')).to_have_count(1)
        expect(layers.locator('h2 > span')).to_have_text('1 / 15')
        layers.get_by_role('searchbox').fill('')
        layers.locator('.geodata-feature').first.click()
        expect(inspector).to_be_visible()
        gis_display(page)
        page.get_by_role('combobox', name='Hiển thị điểm', exact=True).select_option('individual')
        page.keyboard.press('Escape')
        expect(page.locator('.geodata-display-popover')).to_have_count(0)
        expect(inspector).to_be_visible()
        expect(workspace.locator('.geodata-display > button')).to_be_focused()

        # Real short/tall, resized and translated toolbars, not a fixed offset.
        for locale in ['vi', 'en']:
            page.evaluate('locale => localStorage.setItem("dear.locale", locale)', locale)
            page.reload()
            map_tool(page, 'Dữ liệu GIS' if locale == 'vi' else 'GIS data').click()
            workspace.locator('.geodata-feature').first.click()
            for theme in ['light', 'dark']:
                page.evaluate('theme => document.documentElement.dataset.theme = theme', theme)
                for width, height in [(1440, 960), (1180, 600), (1024, 720), (390, 844), (320, 640)]:
                    page.set_viewport_size({'width': width, 'height': height})
                    expect(inspector).to_be_visible()
                    page.wait_for_timeout(100)
                    bounds = inspector.bounding_box()
                    assert bounds['x'] >= 0 and bounds['x'] + bounds['width'] <= width + 1, bounds
                    assert bounds['y'] + bounds['height'] <= height + 1, bounds
                    assert inspector.evaluate('e => e.scrollWidth <= e.clientWidth + 1')
                    if width > 1100:
                        toolbar = workspace.locator('.geodata-map-toolbar').bounding_box()
                        assert bounds['y'] >= toolbar['y'] + toolbar['height'] + 10, (bounds, toolbar)
                        assert bounds['height'] <= 601, bounds
                    # Display opens over the inspector, closes on Escape first and restores its trigger.
                    if width <= 760:
                        workspace.locator('.geodata-mobile-tabs button').last.click()
                    gis_display(page)
                    popover = page.locator('.geodata-display-popover')
                    box = popover.bounding_box()
                    assert box['x'] >= 0 and box['x'] + box['width'] <= width + 1, box
                    close = popover.locator('header button')
                    assert close.evaluate('e => e.contains(document.elementFromPoint(e.getBoundingClientRect().x + e.clientWidth / 2, e.getBoundingClientRect().y + e.clientHeight / 2))')
                    if captures and width in [1440, 390]:
                        captures.mkdir(parents=True, exist_ok=True)
                        page.screenshot(path=str(captures / f'gis-{locale}-{theme}-{width}.png'))
                    page.keyboard.press('Escape')
                    expect(popover).to_have_count(0)
                    expect(workspace).to_be_visible()
                    if width <= 760:
                        workspace.locator('.geodata-mobile-tabs button').first.click()
                        workspace.locator('.geodata-feature').first.click()

        page.set_viewport_size({'width': 1440, 'height': 960})
        page.evaluate('localStorage.setItem("dear.locale", "vi"); localStorage.setItem("dear.theme", "light")')
        page.reload()
        map_tool(page, 'Dữ liệu GIS').click()
        gis_task(page)
        layers.locator('.geodata-feature').first.click()
        inspector.get_by_role('button', name='Xem trên bản đồ', exact=True).click()
        selected = workspace.locator('.geodata-selected-point')
        expect(selected).to_be_visible()
        page.wait_for_timeout(400)
        a, b = selected.bounding_box(), inspector.bounding_box()
        assert a['x'] + a['width'] <= b['x'] or a['y'] >= b['y'] + b['height'], (a, b)
        close_scale = workspace.locator('.leaflet-control-scale-line').first.inner_text()
        page.get_by_role('button', name='Xem tất cả lớp', exact=True).click()
        expect(workspace.locator('.leaflet-control-scale-line').first).not_to_have_text(close_scale)
        select_scenario_community(page, 'Chế Tạo')
        expect(workspace.locator('.scenario-card')).to_be_visible()
        expect(workspace.locator('.geodata-selected-point')).to_have_count(0)
        # A map pick also opens the corresponding workflow, without leaving a stale selected point.
        page.get_by_role('button', name='Xem tất cả lớp', exact=True).click()
        hazard = workspace.locator('[data-map-object^="hazard:"]:not([hidden])').first
        hazard.click()
        expect(workspace.locator('.geodata-task-nav button').nth(1)).to_have_attribute('aria-pressed', 'true')
        gis_task(page)

        # Deleting the last members of a filtered source must reveal the surviving source.
        layers.get_by_label('Tệp nguồn', exact=True).select_option('field-a.kml')
        page.get_by_role('button', name='Chọn nhiều', exact=True).click()
        layers.get_by_label('Chọn tất cả', exact=False).check()
        layers.locator('.geodata-bulk').get_by_role('button', name='Xóa', exact=True).click()
        page.get_by_role('dialog').get_by_role('button', name='Xóa mục đã chọn', exact=True).click()
        expect(layers.locator('.geodata-feature')).to_have_count(13)
        page.get_by_role('button', name='Hoàn tác GIS', exact=True).click()
        expect(layers.locator('.geodata-feature')).to_have_count(15)
        page.get_by_role('button', name='Xong', exact=True).click()
        # Picking a coordinate is exclusive; the selection tool cancels it and restores the form.
        page.get_by_role('button', name='Thêm điểm tọa độ', exact=True).click()
        form = page.get_by_role('dialog', name='Thêm điểm tọa độ', exact=True)
        form.get_by_label('Tên điểm', exact=True).fill('Tọa độ đang chọn')
        form.get_by_role('button', name='Chọn trên bản đồ', exact=True).click()
        expect(page.get_by_role('button', name='Nhập dữ liệu', exact=True)).to_be_disabled()
        expect(page.get_by_role('button', name='Hoàn tác GIS', exact=True)).to_be_disabled()
        pointer = page.get_by_role('button', name='Chọn đối tượng GIS', exact=True)
        expect(pointer).to_have_attribute('aria-pressed', 'false')
        pointer.focus()
        page.keyboard.press('Control+y')
        expect(layers.locator('.geodata-feature')).to_have_count(15)
        pointer.click()
        expect(form).to_be_visible()
        expect(form.get_by_label('Tên điểm', exact=True)).to_have_value('Tọa độ đang chọn')
        page.keyboard.press('Escape')
        expect(workspace.locator('.scenario-pick-bar')).to_have_count(0)
        expect(pointer).to_have_attribute('aria-pressed', 'true')
        page.get_by_role('button', name='Ẩn tất cả', exact=True).click()
        page.get_by_role('button', name='Áp dụng thay đổi', exact=True).click()
        review = page.get_by_role('dialog', name='Áp dụng thay đổi GIS?', exact=True)
        expect(review.locator('.gis-change-summary li')).to_have_count(15)
        expect(review.locator('.gis-change-summary li').last).to_contain_text('Điểm kiểm tra 15')
        assert not errors, errors
        browser.close()
    print('GIS workspace review passed: responsive inspectors, display/Escape, map fit and selection, source-filter deletion and all 15 changes reviewed, EN/VI, light/dark, 320–1440 px, external network blocked.')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--url', default='http://127.0.0.1:5173')
    parser.add_argument('--chrome')
    parser.add_argument('--captures', type=Path)
    args = parser.parse_args()
    run(args.url.rstrip('/'), args.chrome, args.captures)
