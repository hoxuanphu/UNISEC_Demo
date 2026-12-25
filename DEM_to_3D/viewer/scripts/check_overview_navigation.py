"""Verify geographic viewport correspondence and scale-preserving overview navigation."""
import argparse
from pathlib import Path
from playwright.sync_api import expect, sync_playwright


def run(url, chrome=None, captures=None):
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True, executable_path=chrome,
            args=['--use-angle=swiftshader', '--enable-unsafe-swiftshader'])
        context = browser.new_context(viewport={'width': 1440, 'height': 960})
        context.add_init_script('Object.defineProperty(navigator,"onLine",{get:()=>false})')
        context.route('**/*', lambda route: route.continue_() if route.request.url.startswith((url+'/', 'data:', 'blob:')) else route.abort())
        page = context.new_page()
        errors, meshes = [], []
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.on('request', lambda request: meshes.append(request.url) if 'gridTerrain' in request.url else None)
        page.goto(url + '/?offline=1&demoRole=manager&lang=en')
        expect(page.locator('.incident-overview-heading')).to_be_visible(timeout=30000)
        expect(page.get_by_role('button', name='Switch to 2D', exact=True)).to_have_attribute('aria-pressed', 'true')
        expect(page.locator('.map-2d-surface')).to_be_visible()
        assert not meshes, '2D startup downloaded terrain geometry'
        overview = page.locator('.map-overview')
        expect(overview).to_be_visible(timeout=30000)
        expect(overview.locator('.overview-toggle')).to_have_attribute('aria-expanded', 'false')
        overview.get_by_role('button', name='Show overview map', exact=True).click()
        surface = overview.locator('.map-overview-surface')
        mini_image = overview.locator('.leaflet-overview-raster-pane img')
        main_image = page.locator('.map-2d-surface .leaflet-dear-imagery-pane img.leaflet-image-layer')
        expect(mini_image).to_be_visible(timeout=30000)
        expect(main_image).to_be_visible()
        expect(overview.locator('.leaflet-control-scale')).to_be_visible()
        expect(overview.locator('.overview-frame-key')).to_contain_text('Main map view')
        assert overview.locator('.coverage-fog').evaluate('e => e.parentElement.classList.contains("leaflet-dear-coverage-signals-pane")')
        assert overview.evaluate('e => +getComputedStyle(e.querySelector(".leaflet-overlay-pane")).zIndex > +getComputedStyle(e.querySelector(".leaflet-dear-coverage-signals-pane")).zIndex')

        def settled():
            page.wait_for_function('''() => !document.querySelector('.map-2d-surface.leaflet-zoom-anim')''')
            page.wait_for_timeout(200)

        def frame_matches():
            settled()
            # Both images are the SAME georeferenced raster. Their rectangles establish
            # the geographic pixel transform independently of the renderer's map state.
            actual = page.locator('.overview-extent').bounding_box()
            small, large = mini_image.bounding_box(), main_image.bounding_box()
            main = page.locator('.map-2d-surface').bounding_box()
            expected = {'x': small['x']+(main['x']-large['x'])*small['width']/large['width'],
                        'y': small['y']+(main['y']-large['y'])*small['height']/large['height'],
                        'width': main['width']*small['width']/large['width'],
                        'height': main['height']*small['height']/large['height']}
            assert max(abs(actual[key]-expected[key]) for key in expected) < 4, (actual, expected)
            host = surface.bounding_box()
            assert actual['x'] >= host['x']-2 and actual['y'] >= host['y']-2, (actual, host)
            assert actual['x']+actual['width'] <= host['x']+host['width']+2, (actual, host)
            assert actual['y']+actual['height'] <= host['y']+host['height']+2, (actual, host)

        frame_matches()
        for _ in range(3):
            page.get_by_role('button', name='Zoom out', exact=True).click()
            frame_matches()
        # Expanding the PANEL changes neither the main map's zoom nor its center.
        before = main_image.bounding_box()
        overview.get_by_role('button', name='Larger overview panel', exact=True).click()
        frame_matches()
        after = main_image.bounding_box()
        assert max(abs(before[key]-after[key]) for key in before) < 1, (before, after)
        # Wheel over the non-zooming overview must never zoom the main map underneath it.
        surface.hover()
        before = main_image.bounding_box()
        page.mouse.wheel(0, -500)
        settled()
        after = main_image.bounding_box()
        assert abs(after['width']-before['width']) < 1
        # The exact clicked location must appear in the uncovered main-map area.
        at = surface.bounding_box()
        small = mini_image.bounding_box()
        left, right = max(at['x']+8,small['x']+8), min(at['x']+at['width']-8,small['x']+small['width']-8)
        top, bottom = max(at['y']+8,small['y']+8), min(at['y']+at['height']-8,small['y']+small['height']-8)
        target = {'x': (left+right)/2, 'y': (top+bottom)/2}
        fractional = ((target['x']-small['x'])/small['width'], (target['y']-small['y'])/small['height'])
        before = main_image.bounding_box()
        page.mouse.click(target['x'], target['y'])
        settled()
        after, main = main_image.bounding_box(), page.locator('.map-2d-surface').bounding_box()
        assert abs(after['width']-before['width']) < 1, 'Overview click changed main zoom'
        x, y = after['x']+fractional[0]*after['width'], after['y']+fractional[1]*after['height']
        card = overview.bounding_box()
        assert main['x']+20 < x < main['x']+main['width']-20 and main['y']+20 < y < main['y']+main['height']-20, (x,y,main)
        assert not (card['x'] < x < card['x']+card['width'] and card['y'] < y < card['y']+card['height']), (x,y,card)
        frame_matches()
        surface.focus()
        surface.press('ArrowUp')
        frame_matches()
        page.get_by_role('button', name='Fit area', exact=True).click()
        frame_matches()
        if captures:
            captures.mkdir(parents=True, exist_ok=True)
            page.screenshot(path=str(captures/'overview-large-2d.png'))
        overview.get_by_role('button', name='Smaller overview panel', exact=True).click()
        frame_matches()
        for width in [1024, 390, 320]:
            page.set_viewport_size({'width': width, 'height': 844})
            switch = page.locator('.mobile-view-switch').get_by_role('button', name='Map', exact=True)
            if switch.is_visible(): switch.click()
            if overview.locator('.overview-toggle').get_attribute('aria-expanded') != 'true':
                overview.get_by_role('button', name='Show overview map', exact=True).click()
            frame_matches()
            assert overview.evaluate('e => {const r=e.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth+1&&r.bottom<=innerHeight;}')
        # 3D remains explicitly available and minimap clicks preserve camera scale.
        page.set_viewport_size({'width':1440,'height':960})
        page.get_by_role('button', name='Switch to 3D', exact=True).click()
        expect(page.locator('canvas.terrain-canvas')).to_be_visible(timeout=60000)
        expect(overview).to_be_visible(timeout=30000)
        if overview.locator('.overview-toggle').get_attribute('aria-expanded') != 'true':
            overview.get_by_role('button', name='Show overview map', exact=True).click()
        expect(overview.locator('.overview-extent')).to_be_visible(timeout=30000)
        page.wait_for_timeout(500)
        def size_in_raster():
            a, b = overview.locator('.overview-extent').bounding_box(), mini_image.bounding_box()
            return a['width']/b['width'], a['height']/b['height']
        before = size_in_raster()
        # Use a location covered by the loaded raster; blank regions are not navigable in 3D.
        image = mini_image.bounding_box()
        host = surface.bounding_box()
        target = {'x': max(host['x']+8,min(image['x']+image['width']*.5,host['x']+host['width']-8)),
                  'y': max(host['y']+8,min(image['y']+image['height']*.5,host['y']+host['height']-8))}
        page.mouse.click(target['x'], target['y'])
        page.wait_for_timeout(1200)
        after = size_in_raster()
        assert all(.85 < b/a < 1.15 for a,b in zip(before,after)), ('3D overview click changed scale',before,after)
        if captures: page.screenshot(path=str(captures/'overview-3d.png'))
        assert not errors, errors
        browser.close()
    print('Overview navigation passed: default 2D/no mesh, true viewport at both sizes, zoom/pan/resize, click position outside panel, wheel isolation, 3D scale preservation and 320–1440 px offline.')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--url', default='http://127.0.0.1:5173')
    parser.add_argument('--chrome')
    parser.add_argument('--captures', type=Path)
    args = parser.parse_args()
    run(args.url.rstrip('/'), args.chrome, args.captures)
