"""Refresh guide assets from actual screens in an isolated, browser-local session."""
from gis_browser_actions import map_tool, gis_task
from browser_preferences import use_vietnamese
import argparse
import json
from urllib.parse import urlsplit
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

ROOT=Path(__file__).resolve().parent.parent

def run(url,chrome,out,map_package=None):
    out.mkdir(parents=True,exist_ok=True)
    with sync_playwright() as p:
        browser=p.chromium.launch(executable_path=chrome,headless=True)
        context=use_vietnamese(browser.new_context(viewport={'width':390,'height':844},timezone_id='Asia/Bangkok'))
        context.route('**/*',lambda r:r.continue_() if r.request.url.startswith((url+'/', 'data:', 'blob:')) else r.abort())
        if map_package:
            package=map_package.resolve()
            def map_asset(route):
                target=(package/urlsplit(route.request.url).path.removeprefix('/offline-map/')).resolve()
                if not target.is_relative_to(package):
                    route.abort();return
                if not target.is_file() and target.suffix=='.webp':target=package/'blank.webp'
                if target.is_file():route.fulfill(path=str(target))
                else:route.abort()
            context.route(url+'/offline-map/**',map_asset)
            def configuration(route):
                response=route.fetch()
                route.fulfill(response=response,body=json.dumps({**response.json(),'offline':True,'localMap':'/offline-map/map.json'}))
            context.route(url+'/workspace-config.json',configuration)
        page=context.new_page();page.goto(url+'/?map=2d&offline=1')
        page.get_by_label('Tên của bạn',exact=True).fill('A Phủ')
        page.get_by_role('button',name='Vào ứng dụng',exact=True).click()
        expect(page.locator('.citizen-workspace')).to_be_visible(timeout=25000)
        page.evaluate('document.fonts.ready')
        def wait_map():
            page.wait_for_function("Array.from(document.querySelectorAll('.map-2d-surface img.leaflet-image-layer')).some(n=>n.complete&&n.naturalWidth>0)",timeout=30000)
        wait_map()
        def shot(name):
            page.evaluate('document.fonts.ready')
            expect(page.locator('.analysis-load-status')).to_be_hidden(timeout=60000)
            page.wait_for_function("Array.from(document.querySelectorAll('img.leaflet-tile')).filter(n=>n.getClientRects().length).every(n=>n.complete)")
            page.wait_for_timeout(350)
            page.screenshot(path=str(out/name),type='jpeg',quality=88,animations='disabled')
        page.locator('.citizen-mobile-switch').get_by_role('button',name='Tìm đường',exact=True).click()
        shot('resident-roads.jpg')
        page.locator('.citizen-mobile-switch').get_by_role('button',name='Gửi ghi nhận',exact=True).click();shot('resident-report.jpg')
        # A text-only entry demonstrates local review without inventing photo evidence.
        form=page.locator('.citizen-report-form')
        form.locator('textarea').first.fill('Cần kiểm tra thông tin đường vào bản.')
        villages=form.locator('.citizen-position select')
        villages.select_option(villages.locator('option').nth(1).get_attribute('value'))
        form.get_by_role('button',name='Gửi ghi nhận',exact=True).click()
        expect(page.locator('.citizen-submission')).to_be_visible();shot('resident-mine.jpg')
        page.set_viewport_size({'width':1280,'height':900})
        page.goto(url+'/?map=2d&offline=1&demoRole=manager')
        expect(page.locator('.incident-overview-heading')).to_be_visible(timeout=25000)
        wait_map()
        shot('response.jpg')
        page.get_by_role('button',name='Ghi nhận gửi đến',exact=True).click()
        inbox=page.get_by_role('dialog',name='Ghi nhận gửi đến',exact=False)
        expect(inbox.locator('.inbox-review')).to_be_visible();shot('reports.jpg')
        page.keyboard.press('Escape')
        map_tool(page, 'Tìm đường giữa hai điểm').click()
        journey=page.get_by_role('region',name='Tìm đường giữa hai điểm',exact=True)
        start=journey.get_by_label('Điểm xuất phát',exact=True)
        start.select_option('local:place-23')
        end=journey.get_by_label('Điểm đến',exact=True)
        end.select_option('local:place-25')
        expect(journey.locator('.journey-result')).to_be_visible();shot('map.jpg')
        journey.get_by_role('button',name='Đóng bảng tìm đường',exact=True).click()
        map_tool(page, 'Dữ liệu GIS').click()
        workspace=page.locator('.geodata-workspace')
        expect(workspace).to_be_visible()
        shot('gis.jpg')
        gis_task(page,'imagery')
        page.get_by_role('button',name='Vẽ hình chữ nhật',exact=True).click()
        surface=workspace.locator('.geodata-map-surface')
        surface.click(position={'x':120,'y':160})
        surface.click(position={'x':390,'y':360})
        page.get_by_role('button',name='Tìm ảnh',exact=True).click()
        expect(workspace.locator('.catalog-results li').first).to_be_visible()
        workspace.locator('#geo-panel-imagery').evaluate('e=>e.scrollTop=0')
        shot('imagery.jpg')
        gis_task(page)
        workspace.locator('.geodata-export > details > summary').click()
        workspace.locator('.geodata-export').get_by_role('button',name='GeoJSON',exact=True).click()
        expect(page.get_by_role('dialog',name='Xuất dữ liệu GIS',exact=True)).to_be_visible()
        shot('save.jpg')
        browser.close()
    print('DEAR guide captures:',out)

if __name__=='__main__':
    parser=argparse.ArgumentParser();parser.add_argument('--url',default='http://127.0.0.1:5396')
    parser.add_argument('--chrome');parser.add_argument('--out',type=Path,default=ROOT/'public/guide')
    parser.add_argument('--map-package',type=Path,help='Optional existing offline-map folder, served unchanged for local captures')
    args=parser.parse_args();run(args.url.rstrip('/'),args.chrome,args.out,args.map_package)
