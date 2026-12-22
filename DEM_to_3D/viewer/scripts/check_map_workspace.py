"""Check map workspace controls, movable tool windows and label visibility."""
from browser_preferences import use_vietnamese
from network_browser_fixture import install_network_fixture
from gis_browser_actions import map_tool
import argparse
import re
from pathlib import Path
from playwright.sync_api import expect, sync_playwright
from workspace_layout_checks import check_workspace_layout


def check_default_map_mode(browser, url):
    """The operational map opens in 2D and fetches the terrain mesh on explicit 3D entry."""
    context = use_vietnamese(browser.new_context(viewport={'width': 1366, 'height': 768}))
    context.route('**/*', lambda route: route.continue_() if route.request.url.startswith(url + '/') else route.abort())
    install_network_fixture(context,url)
    meshes = []
    context.on('request', lambda request: meshes.append(request.url) if request.url.endswith('.glb') else None)
    page = use_vietnamese(context.new_page())
    page.goto(url + '/')
    expect(page.get_by_role('heading', level=1)).to_be_visible(timeout=25000)
    page.wait_for_timeout(500)
    assert not meshes, 'The sign-in screen must not download the 3D terrain'
    page.goto(url + '/?demoRole=manager')
    webgl = page.evaluate("!!document.createElement('canvas').getContext('webgl2')")
    toggle = page.get_by_role('button', name='Chuyển sang 3D', exact=True)
    expect(toggle).to_have_attribute('aria-pressed', 'false', timeout=25000)
    expect(page.locator('.map-2d-surface')).to_be_visible()
    assert not meshes, 'The operational map must not download a 3D mesh until requested'
    if webgl:
        toggle.click()
        expect(page.locator('canvas.terrain-canvas')).to_be_visible(timeout=25000)
        assert meshes, 'The 3D workspace must load the terrain mesh'
    context.close()


def run(url, chrome, captures):
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True, **({'executable_path': chrome} if chrome else {}))
        context = use_vietnamese(browser.new_context(viewport={'width': 1366, 'height': 768}, permissions=['clipboard-read', 'clipboard-write']))
        context.route('**/*', lambda route: route.continue_() if route.request.url.startswith(url + '/') else route.abort())
        install_network_fixture(context,url)
        page = use_vietnamese(context.new_page())
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.goto(url+'/?map=2d&demoRole=manager')
        expect(page.locator('.leaflet-image-layer')).to_have_count(1, timeout=25000)
        page.get_by_role('button', name='Cài đặt', exact=True).click()
        page.get_by_role('button', name='English', exact=True).click()
        page.keyboard.press('Escape')
        overview = page.locator('.map-overview')
        expect(overview.get_by_role('button', name='Show overview map', exact=True)).to_be_visible()
        overview.get_by_role('button', name='Show overview map', exact=True).click()
        expect(overview.locator('.leaflet-image-layer')).to_have_count(1)
        extent = overview.locator('.overview-extent')
        expect(extent).to_have_count(1)
        initial_extent = extent.get_attribute('d')
        page.get_by_role('button', name='Zoom in', exact=True).click()
        page.wait_for_function('(before) => document.querySelector(".overview-extent").getAttribute("d") !== before', arg=initial_extent)
        zoom_extent = extent.get_attribute('d')
        surface = overview.get_by_role('group', name='Navigate the main map', exact=True)
        surface.click(position={'x': 50, 'y': 50})
        page.wait_for_function('(before) => document.querySelector(".overview-extent").getAttribute("d") !== before', arg=zoom_extent)
        click_extent = extent.get_attribute('d')
        surface.focus()
        page.keyboard.press('ArrowRight')
        page.wait_for_function('(before) => document.querySelector(".overview-extent").getAttribute("d") !== before', arg=click_extent)
        if captures: page.screenshot(path=str(captures / 'workspace-overview.png'))
        for _ in range(3):
            overview.get_by_role('button', name='Hide overview map', exact=True).click()
            expect(overview.locator('.leaflet-container')).to_have_count(0)
            overview.get_by_role('button', name='Show overview map', exact=True).click()
            expect(overview.locator('.leaflet-container')).to_have_count(1)
        overview.get_by_role('button', name='Hide overview map', exact=True).click()
        page.get_by_role('button', name='Fit area', exact=True).click()
        page.wait_for_timeout(700)
        # E8 intersects the bundled analysis DEM; a road outside coverage has a
        # correctly disabled profile action and is tested separately.
        road_search=page.get_by_role('combobox',name='Search map',exact=True)
        road_search.fill('E8');road_search.press('Enter')
        expect(page.locator('#response-details .road-profile-action')).to_be_enabled(timeout=25000)
        page.get_by_role('button',name='Close feature details',exact=True).click()
        page.wait_for_timeout(700)
        # A road stays visually thin but can be picked 6 px away from its centreline.
        point = page.locator('.map-road-target[data-road-id="E8"]').evaluate_all("""paths => {
            const map = document.querySelector('.map-area').getBoundingClientRect();
            for(const path of paths) {
            const matrix = path.getScreenCTM(), length = path.getTotalLength();
            for (let i = 2; i < 58; i++) {
                const at = path.getPointAtLength(length * i / 60);
                const next = path.getPointAtLength(length * i / 60 + 1);
                const a = new DOMPoint(at.x, at.y).matrixTransform(matrix);
                const b = new DOMPoint(next.x, next.y).matrixTransform(matrix);
                const distance = Math.hypot(b.x - a.x, b.y - a.y);
                if (!distance) continue;
                for (const side of [-1,1]) {
                    const x = a.x - (b.y - a.y) / distance * 6 * side;
                    const y = a.y + (b.x - a.x) / distance * 6 * side;
                    if (x > map.left + 24 && x < map.right - 70 && y > map.top + 90 && y < map.bottom - 110 && document.elementFromPoint(x, y) === path) return {x, y, id:path.dataset.roadId};
                }
            }
            }
            throw new Error('No unobstructed road selection point');
        }""")
        road = page.locator(f'.map-road-target[data-road-id="{point["id"]}"]')
        stroke = page.locator(f'[data-road-stroke="{point["id"]}"]')
        unselected_stroke = stroke.get_attribute('stroke')
        page.mouse.click(point['x'], point['y'])
        expect(page.locator('#response-details .road-profile-action')).to_be_visible()
        assert stroke.get_attribute('stroke') == unselected_stroke, 'Inspecting a road must preserve the network stroke, independently of the route selection'
        road_name = page.locator('#response-details h1').text_content()
        page.get_by_role('button', name='Elevation profile', exact=True).click()
        expect(page.locator('.profile-panel')).to_be_visible()
        expect(page.locator('.profile-target-name')).to_have_text(road_name)
        expect(page.locator('.profile-chart-container svg')).to_be_visible()
        # Canvas excludes both the toolbar and profile, also at mobile heights.
        for width in [1366, 390, 320]:
            page.set_viewport_size({'width': width, 'height': 768 if width > 900 else 740})
            page.wait_for_function("""() => {
                const canvas = document.querySelector('.map-canvas').getBoundingClientRect();
                const terrain = document.querySelector('.terrain-viewer').getBoundingClientRect();
                const profile = document.querySelector('.profile-panel').getBoundingClientRect();
                const controls = document.querySelector('.map-tools').getBoundingClientRect();
                return Math.abs(canvas.bottom - profile.top) < 1 && Math.abs(terrain.bottom - canvas.bottom) < 1 && controls.bottom <= canvas.top;
            }""")
            if captures: page.screenshot(path=str(captures / f'workspace-profile-{width}.png'))
        page.set_viewport_size({'width': 1366, 'height': 768})
        if captures: page.screenshot(path=str(captures / 'workspace-road-profile.png'))
        page.get_by_role('button', name='Close profile', exact=True).click()
        assert page.locator('.map-road-target').evaluate_all("nodes => nodes.every(n => Number(n.getAttribute('stroke-width')) >= 16)")
        # Status warnings must render above the selected route, with tools above both.
        panes = page.locator('.leaflet-pane').evaluate_all("nodes => Object.fromEntries(nodes.map(n => [n.className, Number(getComputedStyle(n).zIndex)]))")
        def pane_order(name): return next(value for key, value in panes.items() if f'dear-{name}-pane' in key)
        assert pane_order('imagery') < pane_order('roads') < pane_order('route') < pane_order('roadStatus') < pane_order('selection')
        toolbar = page.locator('.map-toolbar')
        toggle = toolbar.get_by_role('button', name='Hide information panel', exact=True)
        expect(toggle).to_be_visible()
        tools, canvas = page.locator('.map-tools').bounding_box(), page.locator('.map-canvas').bounding_box()
        toggle_box, toolbar_box = toggle.bounding_box(), toolbar.bounding_box()
        assert toggle_box['y'] >= toolbar_box['y'] and toggle_box['y'] + toggle_box['height'] <= toolbar_box['y'] + toolbar_box['height']
        assert toolbar_box['y'] + toolbar_box['height'] <= canvas['y'] and tools['y'] + tools['height'] <= canvas['y']
        expect(page.get_by_role('button', name='Switch to 2D', exact=True)).to_have_attribute('aria-pressed', 'true')
        expect(page.get_by_role('button', name='Switch to 3D', exact=True)).to_have_attribute('aria-pressed', 'false')
        toggle.click()
        expect(page.locator('.sidebar')).to_be_hidden()
        toolbar.get_by_role('button', name='Show information panel', exact=True).click()
        expect(page.locator('.sidebar')).to_be_visible()
        legend = page.locator('.map-bottom-bar')
        assert legend.bounding_box()['width'] <= 342, 'Compact legend should not stretch across the map'
        assert legend.evaluate('node => node.scrollWidth <= node.clientWidth')
        expect(legend.locator('.legend-item')).to_have_count(0)
        assert legend.bounding_box()['height'] <= 42
        legend.get_by_role('button', name='Legend', exact=True).click()
        assert legend.locator('.legend-item').count() >= 5
        assert legend.evaluate('node => node.scrollWidth <= node.clientWidth')
        legend.get_by_role('button', name='Minimize legend', exact=True).click()
        expect(legend.locator('.legend-item')).to_have_count(0)

        def drag(handle, dx, dy):
            box = handle.bounding_box()
            page.mouse.move(box['x'] + 45, box['y'] + box['height'] / 2)
            page.mouse.down()
            page.mouse.move(box['x'] + 45 + dx, box['y'] + box['height'] / 2 + dy, steps=10)
            page.mouse.up()

        def assert_inside(panel):
            area, box = page.locator('.map-area').bounding_box(), panel.bounding_box()
            tools = page.locator('.map-tools, .map-advanced-tools:not([hidden])')
            tool_bottom = max(rect['y'] + rect['height'] for rect in (tool.bounding_box() for tool in tools.all()) if rect)
            right_gap = 63 if box['y'] < tool_bottom + 16 + 96 else 11
            assert box['x'] >= area['x'] + 7 and box['y'] >= area['y'] + 63, (area, box)
            assert box['x'] + box['width'] <= area['x'] + area['width'] - right_gap, (area, box)
            assert box['y'] + box['height'] <= area['y'] + area['height'] - 31, (area, box)

        # Observe mode changes and replacement layers before the next animation frame.
        # A retry of the final inert property alone would hide the interaction gap.
        page.evaluate("""() => {
            const host = document.querySelector('.map-2d');
            window.markerInteractionAudit = [];
            window.markerInteractionObserver = new MutationObserver(records => {
                const locked = host.classList.contains('is-measuring') || host.classList.contains('is-locating');
                for (const record of records) {
                    const layers = record.type === 'attributes'
                        ? [host.querySelector('.map-marker-layer')]
                        : [...record.addedNodes].filter(node => node.classList?.contains('map-marker-layer'));
                    for (const layer of layers) {
                        if (layer) window.markerInteractionAudit.push({locked, inert: layer.inert});
                    }
                }
            });
            window.markerInteractionObserver.observe(host, {attributes: true, attributeFilter: ['class'], childList: true});
        }""")

        def assert_marker_interaction(locked):
            page.wait_for_function('(locked) => window.markerInteractionAudit.some(item => item.locked === locked)', arg=locked)
            assert page.locator('.map-2d .map-marker-layer').evaluate('node => node.inert') == locked
            audit = page.evaluate('window.markerInteractionAudit')
            assert all(item['locked'] == item['inert'] for item in audit), audit

        map_tool(page, 'Measure on 2D map').click()
        expect(road).to_have_css('pointer-events', 'none')
        assert_marker_interaction(True)
        measure = page.locator('.map-measure-panel')
        handle = measure.get_by_role('group', name='Measurement panel position', exact=True)
        original = measure.bounding_box()
        drag(handle, 170, 90)
        moved = measure.bounding_box()
        assert moved['x'] > original['x'] + 100 and moved['y'] > original['y'] + 60
        expect(page.locator('.map-measure-vertex')).to_have_count(0)
        assert_inside(measure)
        measure.get_by_role('button', name='Close measurement', exact=True).click()
        assert_marker_interaction(False)
        map_tool(page, 'Measure on 2D map').click()
        assert abs(measure.bounding_box()['x'] - moved['x']) < 1
        handle.focus(); page.keyboard.press('ArrowRight')
        assert abs(measure.bounding_box()['x'] - moved['x'] - 16) < 1
        page.keyboard.press('Home')
        assert abs(measure.bounding_box()['x'] - original['x']) < 1, (original, measure.bounding_box(), handle.evaluate('(node) => document.activeElement.outerHTML'))
        drag(handle, 1000, 1000)
        assert_inside(measure)
        anchored = measure.bounding_box()
        measure.get_by_role('button', name='Measurement settings', exact=True).click()
        assert measure.bounding_box() == anchored, (anchored, measure.bounding_box())
        measure.locator('[aria-controls="measurement-saved-view"]').click()
        assert measure.bounding_box() == anchored
        measure.get_by_role('button', name='Measurement', exact=True).click()
        assert measure.bounding_box() == anchored
        page.set_viewport_size({'width': 1024, 'height': 768})
        assert_inside(measure)
        page.set_viewport_size({'width': 1366, 'height': 768})
        # Reset on the heading text; header buttons remain independently usable.
        handle.locator('strong').dblclick()
        assert abs(measure.bounding_box()['x'] - original['x']) < 1
        if captures: page.screenshot(path=str(captures / 'workspace-tools.png'))
        measure.get_by_role('button', name='Close measurement', exact=True).click()

        # Hold the thumbnail response to reproduce a slow CI image request.
        pending_images = []
        def hold_thumbnail(route):
            if route.request.resource_type == 'image':
                pending_images.append(route)
            else:
                route.continue_()
        context.route('**/*.png', hold_thumbnail)
        toolbar.get_by_role('button', name='Layers', exact=True).click()
        layers = page.locator('.layers-panel')
        layers.locator('.layer-basemap > summary').click()
        expect(layers.locator('.basemap-preview')).to_have_count(2)
        preview = layers.locator('.basemap-preview img')
        expect(preview).to_be_visible()
        page.wait_for_function('node => !node.complete && node.naturalWidth === 0', arg=preview.element_handle())
        assert pending_images, 'Slow thumbnail regression did not intercept an image request'
        for image_request in pending_images:
            image_request.continue_()
        page.wait_for_function('node => node.complete && node.naturalWidth > 0', arg=preview.element_handle(), timeout=15000)
        context.unroute('**/*.png', hold_thumbnail)
        handle = layers.get_by_role('group', name='Layers panel position', exact=True)
        original = layers.bounding_box()
        drag(handle, 210, 70)
        assert layers.bounding_box()['x'] > original['x'] + 150
        assert_inside(layers)
        layers.locator('.layer-appearance > summary').click()
        assert layers.bounding_box()['y'] == original['y'] + 70
        assert layers.locator('summary').evaluate_all("nodes => nodes.every(node => getComputedStyle(node).listStyleType === 'none')")
        for row in layers.locator('.layer-source-row:has(label)').all():
            label, checkbox = row.locator('label').bounding_box(), row.locator('input[type=checkbox]').bounding_box()
            assert abs(label['y'] + label['height'] / 2 - checkbox['y'] - checkbox['height'] / 2) < 2, (label, checkbox)
        # Geographic marker anchors do not move when their labels are hidden.
        expect(page.locator('.leaflet-pan-anim,.leaflet-zoom-anim')).to_have_count(0)
        page.wait_for_timeout(250)
        positions = page.locator('[data-map-object]:visible').evaluate_all('(nodes) => Object.fromEntries(nodes.map(n => [n.dataset.mapObject, n.style.transform]))')
        layers.get_by_role('combobox', name='Place labels', exact=True).select_option('none')
        expect(page.locator('.map-pin-label:visible')).to_have_count(0)
        expect(page.locator('.leaflet-pan-anim,.leaflet-zoom-anim')).to_have_count(0)
        page.wait_for_timeout(250)
        after = page.locator('[data-map-object]:visible').evaluate_all('(nodes) => Object.fromEntries(nodes.map(n => [n.dataset.mapObject, n.style.transform]))')
        assert all(before == after.get(key) for key, before in positions.items() if before and after.get(key)), {key: (before, after.get(key)) for key, before in positions.items() if before and after.get(key) and before != after.get(key)}
        layers.get_by_role('combobox', name='Place labels', exact=True).select_option('auto')
        assert page.locator('.map-pin-label').count() > 0
        communities = layers.get_by_role('checkbox', name='Communities', exact=True)
        communities.uncheck()
        expect(page.locator('[data-map-object^="community:"]')).to_have_count(0)
        communities.check()
        assert page.locator('[data-map-object^="community:"]').count() > 0
        saved = layers.bounding_box()
        layers.get_by_role('button', name='Close map layers', exact=True).click()
        toolbar.get_by_role('button', name='Layers', exact=True).click()
        assert abs(layers.bounding_box()['x'] - saved['x']) < 1
        handle.locator('h2').dblclick()
        assert abs(layers.bounding_box()['x'] - original['x']) < 1
        if captures: page.screenshot(path=str(captures / 'workspace-layers.png'))
        layers.get_by_role('button', name='Close map layers', exact=True).click()
        toolbar.get_by_role('button', name='Hide information panel', exact=True).click()
        if captures: page.screenshot(path=str(captures / 'workspace-map-only.png'))
        toolbar.get_by_role('button', name='Show information panel', exact=True).click()

        map_tool(page, 'Location information').click()
        expect(road).to_have_css('pointer-events', 'none')
        assert_marker_interaction(True)
        location = page.locator('.map-location-panel')
        expect(location).to_contain_text('Select a point on the map')
        area = page.locator('.map-2d-surface').bounding_box()
        page.mouse.click(area['x'] + area['width'] * .65, area['y'] + area['height'] * .45)
        expect(location.locator('dd')).to_have_count(3)
        expect(location.locator('dd').last).to_have_text(re.compile(r'^(-?[\d,.]+ m|No data)$'))
        geographic = location.locator('dd').first.text_content()
        location.get_by_role('button', name='Copy coordinates', exact=True).click()
        copied_pair = page.evaluate('navigator.clipboard.readText()')
        assert copied_pair == f"{geographic.removesuffix('°')}, {location.locator('dd').nth(1).text_content().removesuffix('°')}"
        location.get_by_role('combobox', name='Coordinate system').select_option('projected')
        assert location.locator('dd').first.text_content() != geographic
        location.get_by_role('button', name='Copy coordinates', exact=True).click()
        expect(location.get_by_role('button', name='Copied', exact=True)).to_be_visible()
        assert 'EPSG:32648' in page.evaluate('navigator.clipboard.readText()')
        page.evaluate('window.markerInteractionObserver.disconnect()')
        page.get_by_role('button', name='Switch to 3D', exact=True).click()
        expect(page.locator('canvas.terrain-canvas')).to_be_visible(timeout=25000)
        expect(page.locator('.map-load-state')).to_have_count(0, timeout=25000)
        previous = location.locator('dd').first.text_content()
        area = page.locator('canvas.terrain-canvas').bounding_box()
        page.mouse.click(area['x'] + area['width'] * .55, area['y'] + area['height'] * .5)
        expect(location.locator('dd').first).not_to_have_text(previous)
        expect(location.locator('dd').last).to_have_text(re.compile(r'^(-?[\d,.]+ m|No data)$'))
        if captures: page.screenshot(path=str(captures / 'workspace-location-3d.png'))
        location.get_by_role('button', name='Close location information', exact=True).click()
        expect(location).to_have_count(0)
        page.get_by_role('button', name='Switch to 2D', exact=True).click()
        expect(page.locator('.map-2d .map-marker-layer')).to_have_count(1)
        assert not page.locator('.map-2d .map-marker-layer').evaluate('node => node.inert')

        for width in [390, 320]:
            page.set_viewport_size({'width': width, 'height': 740})
            expect(page.locator('.map-panel-toggle')).to_be_hidden()
            map_tool(page, 'Measure on 2D map').click()
            box, area = measure.bounding_box(), page.locator('.map-area').bounding_box()
            assert box['height'] <= area['height'] * .49
            assert box['x'] >= area['x'] and box['x'] + box['width'] <= area['x'] + area['width']
            assert measure.evaluate('(node) => !node.style.left && !node.style.top')
            north = page.locator('.map-north').bounding_box()
            tools = page.locator('.map-tools').bounding_box()
            assert toolbar.bounding_box()['y'] + toolbar.bounding_box()['height'] <= north['y'] - 6
            assert tools['y'] + tools['height'] <= north['y'] - 6
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
            if captures: page.screenshot(path=str(captures / f'workspace-mobile-{width}.png'))
            measure.get_by_role('button', name='Close measurement', exact=True).click()
        assert not errors, errors
        check_workspace_layout(browser, url, captures)
        check_default_map_mode(browser, url)
        browser.close()
        print('Map workspace passed: overview bounds, mouse/keyboard navigation and lifecycle; toolbar, panels, legend, layers, 2D/3D coordinates, copy and mobile.')


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--url', default='http://127.0.0.1:5213')
    parser.add_argument('--chrome')
    parser.add_argument('--captures', type=Path)
    args = parser.parse_args()
    if args.captures: args.captures.mkdir(parents=True, exist_ok=True)
    run(args.url.rstrip('/'), args.chrome, args.captures)
