"""Household inspection, rescue focus and compact EN/VI layouts without external requests."""
import argparse
import re
from pathlib import Path
from playwright.sync_api import sync_playwright, expect
from browser_preferences import use_vietnamese
from incident_panel_checks import check_incident_layout


def run(url, chrome=None, captures=None, overview_only=False):
    with sync_playwright() as p:
        browser=p.chromium.launch(headless=True,executable_path=chrome)
        for locale in ['en','vi']:
            context=browser.new_context(viewport={'width':1440,'height':960})
            if locale=='vi':use_vietnamese(context)
            context.route('**/*',lambda r:r.continue_() if r.request.url.startswith(url+'/') else r.abort())
            page=context.new_page();errors=[];page.on('pageerror',lambda error:errors.append(str(error)))
            page.goto(url+'/?offline=1&map=2d&demoRole=manager')
            expect(page.locator('.incident-household-row')).to_have_count(4,timeout=30000)
            expect(page.locator('.incident-household-row').first).to_be_in_viewport()
            assert page.locator('.incident-households').evaluate('n=>n.getBoundingClientRect().top<document.querySelector(".incident-landslides").getBoundingClientRect().top')
            # Populated household groups precede the report notice. Its own
            # margin reset must never remove the space between adjacent cards.
            for theme in ['light','dark']:
                page.evaluate('theme=>document.documentElement.dataset.theme=theme',theme)
                for width in [1440,1024,390,320]:
                    page.set_viewport_size({'width':width,'height':960})
                    info=page.locator('.mobile-view-switch').get_by_role('button',name='Information' if locale=='en' else 'Thông tin',exact=True)
                    if info.is_visible():info.click()
                    expect(page.locator('.incident-report-review')).to_be_visible()
                    check_incident_layout(page)
                    gap=page.locator('.incident-report-review').evaluate('n=>n.getBoundingClientRect().top-document.querySelector(".incident-households").getBoundingClientRect().bottom')
                    assert 11<=gap<=13,('Households/report gap',locale,theme,width,gap)
                    if captures and width in [1440,320]:
                        captures.mkdir(parents=True,exist_ok=True)
                        page.locator('.incident-report-review').scroll_into_view_if_needed()
                        page.screenshot(path=str(captures/f'household-report-{locale}-{theme}-{width}.png'),animations='disabled')
            page.set_viewport_size({'width':1440,'height':960})
            page.evaluate('document.documentElement.dataset.theme="light"')
            if overview_only:
                assert not errors,errors
                context.close()
                continue
            # Team -> assembly point -> team -> household remains one inspector.
            name='Rescue team 03' if locale=='en' else 'Đội cứu hộ 03'
            page.locator('.workspace-nav').get_by_role('button',name='Rescue' if locale=='en' else 'Cứu hộ',exact=True).click()
            teams=page.locator('#response-panel .rescue-team-row')
            expect(teams).to_have_count(4,timeout=30000)
            teams.filter(has=page.get_by_text(name,exact=True)).click()
            detail=page.locator('#response-details .rescue-team-detail')
            expect(detail).to_be_visible()
            expect(page.locator('#response-details h1')).to_have_text(name)
            detail.locator('.object-row').nth(1).click()
            expect(page.locator('#response-details .rescue-team-row').first).to_be_visible()
            page.locator('#response-details .rescue-team-row').filter(has=page.get_by_text(name,exact=True)).click()
            expect(detail).to_be_visible()
            detail.locator('.object-row').first.click()
            expect(page.locator('.household-card')).to_be_visible()
            page.keyboard.press('Escape')
            page.locator('.workspace-nav').get_by_role('button',name='Incident' if locale=='en' else 'Sự kiện',exact=True).click()
            page.locator('.incident-household-row').first.click();card=page.locator('.household-card');expect(card).to_be_visible()
            expect(card).not_to_contain_text(re.compile('simulat|demo|mô phỏng|giả lập|Not verified in the field',re.I))
            expect(card.locator('footer')).to_have_count(0)
            expect(card).to_contain_text('Last approach unverified' if locale=='en' else 'Chưa rõ lối từ đường tới hộ')
            expect(page.locator('.household-zone')).to_have_count(0)
            expect(page.locator('.household-alert.is-selected[data-household]')).to_have_count(1)
            expect(page.locator('.leaflet-dear-selection-pane path[stroke="#c62828"][stroke-dasharray="4 5"]')).to_have_count(0)
            for width in [1440,390,320]:
                page.set_viewport_size({'width':width,'height':960})
                switch=page.locator('.mobile-view-switch').get_by_role('button',name='Map' if locale=='en' else 'Bản đồ',exact=True)
                if switch.is_visible():switch.click()
                expect(card).to_be_visible()
                assert page.evaluate('document.documentElement.scrollWidth<=innerWidth'), page.evaluate('''()=>[...document.querySelectorAll('body *')].filter(n=>{const r=n.getBoundingClientRect();return r.width>0&&r.right>innerWidth+1&&getComputedStyle(n).position!=="absolute"}).slice(0,12).map(n=>[n.tagName,n.className,n.getBoundingClientRect().right])''')
                box=card.bounding_box();assert box['x']>=0 and box['x']+box['width']<=width+1,box
            page.set_viewport_size({'width':1440,'height':960})
            if captures:
                captures.mkdir(parents=True,exist_ok=True)
                page.screenshot(path=str(captures/f'households-{locale}.png'))
            page.keyboard.press('Escape');expect(card).to_have_count(0)
            assigned=page.locator('.incident-household-row').filter(has_text='Awaiting team' if locale=='en' else 'Chờ đội').first
            assigned.click();expect(card).to_be_visible()
            expect(card.locator('.household-team strong')).to_contain_text('CH-')
            card.locator('.household-team').click();expect(card).to_have_count(0)
            expect(page.locator('.rescue-team-detail')).to_be_visible()
            page.locator('.workspace-nav').get_by_role('button',name='Incident' if locale=='en' else 'Sự kiện',exact=True).click()
            page.locator('.incident-household-row').first.click();expect(card).to_be_visible()
            card.get_by_role('button',name='Approach point' if locale=='en' else 'Điểm tiếp cận',exact=True).click()
            expect(page.locator('.road-journey-panel')).to_be_visible()
            assert not errors,errors
            context.close()
        browser.close()
    if overview_only:
        print('Household overview passed: EN/VI, light/dark, 320–1440 px, consistent card insets and 12 px household/report spacing.')
    else:
        print('Household panel passed: EN/VI, Escape, team focus, no invented boundary/connector, compact status and 320–1440 px offline.')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--url', default='http://127.0.0.1:5213')
    parser.add_argument('--chrome')
    parser.add_argument('--captures', type=Path)
    parser.add_argument('--overview-only',action='store_true',help='Check overview card spacing without the rescue workflow.')
    args = parser.parse_args()
    run(args.url.rstrip('/'), args.chrome, args.captures,args.overview_only)
