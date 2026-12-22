"""Check panel spacing, access context, grouped markers and Vietnamese search."""
from browser_preferences import use_vietnamese
from network_browser_fixture import install_network_fixture
import argparse
import re
from pathlib import Path
from playwright.sync_api import expect, sync_playwright
from check_workspace import check_symbols
from theme_checks import check_themes
from control_surface_checks import check_control_surfaces
from incident_panel_checks import check_incident_layout
from workspace_context_checks import check_workspace_context


def check_panel(page):
    panel = page.locator('#response-details:visible')
    if not panel.count(): panel = page.locator('#response-panel:visible')
    problems = panel.evaluate("""panel => {
      const errors = [];
      if (panel.scrollWidth > panel.clientWidth + 1) errors.push('panel overflow');
      const body = panel.querySelector('.sidebar-scroll');
      if (body.scrollWidth > body.clientWidth + 1) errors.push('body overflow');
      const first = body.firstElementChild;
      if (first?.matches('.workflow-section') && getComputedStyle(first).borderTopWidth !== '0px') errors.push('orphan divider above first section');
      body.querySelectorAll('.workflow-section').forEach(section => {
        if (!section.textContent.trim()) errors.push('empty detail section');
      });
      panel.querySelectorAll('.filters').forEach(filters => {
        if (filters.scrollWidth > filters.clientWidth + 1) errors.push('filter controls overflow');
      });
      panel.querySelectorAll('.workflow-section > p + button').forEach(button => {
        const gap = button.getBoundingClientRect().top - button.previousElementSibling.getBoundingClientRect().bottom;
        if (gap < 11) errors.push('copy touches action: ' + button.textContent);
      });
      panel.querySelectorAll('dd').forEach(value => {
        if (value.scrollWidth > value.clientWidth + 1) errors.push('clipped value: ' + value.textContent);
      });
      const basis = panel.querySelector('.community-evidence');
      if (basis) {
        const first = basis.querySelector('.assessment-facts > div');
        if (getComputedStyle(first).borderTopWidth !== '0px') errors.push('duplicate rule below evidence tab');
        basis.querySelectorAll('.fact-rows').forEach(rows => {
          if (getComputedStyle(rows).borderBottomWidth !== '0px') errors.push('table duplicates section boundary');
        });
        // Groups are cards; short content is never hidden behind a disclosure.
        basis.querySelectorAll('.workflow-section').forEach(section => {
          if (!parseFloat(getComputedStyle(section).borderTopLeftRadius)) errors.push('group is not a card');
        });
        if (basis.querySelector('details')) errors.push('disclosure in community situation');
      }
      return errors;
    }""")
    assert not problems, problems


def run(url, chrome, captures):
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True, **({'executable_path': chrome} if chrome else {}))
        context = use_vietnamese(browser.new_context(viewport={'width': 1366, 'height': 768}))
        context.route('**/*', lambda r: r.continue_() if r.request.url.startswith(url + '/') else r.abort())
        packet=install_network_fixture(context,url)
        page = use_vietnamese(context.new_page()); errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.goto(url+'/?map=2d&demoRole=manager')
        expect(page.locator('.incident-overview-heading')).to_be_visible(timeout=25000)
        page.locator('.incident-summary button').last.click()
        expect(page.locator('#response-panel .community')).to_have_count(2)
        expect(page.locator('#response-panel .filters [aria-pressed="true"]')).to_have_text('Ưu tiên cao')
        page.locator('.workspace-nav button').first.click()
        expect(page.locator('.leaflet-image-layer')).to_have_count(1, timeout=25000)
        page.wait_for_function("document.querySelector('.leaflet-image-layer')?.complete")
        # A priority village remains searchable and selectable even when an
        # overview groups nearby features under a reported hazard.
        priority_search=page.get_by_role('combobox',name='Tìm trên bản đồ',exact=True)
        priority_search.fill('Khau Mang');priority_search.press('Enter')
        priority = page.locator('[data-map-object="community:KM"]')
        expect(priority).to_be_visible()
        expect(priority).to_have_class(re.compile('is-selected'))
        expect(page.locator('[data-map-object="hazard:B-2"]')).to_be_attached()
        page.wait_for_timeout(650)
        expect(page.locator('.leaflet-pan-anim,.leaflet-zoom-anim')).to_have_count(0)
        groups = page.locator('.map-pin[data-group-action="zoom"]:visible,.map-pin[data-group-action="choose"]:visible')
        for _ in range(8):
            if groups.count(): break
            page.get_by_role('button', name='Thu nhỏ', exact=True).click(); page.wait_for_timeout(350)
            expect(page.locator('.leaflet-pan-anim,.leaflet-zoom-anim')).to_have_count(0)
        action=groups.first.get_attribute('data-group-action');groups.first.click()
        if action=='zoom':
            expect(page.locator('.map-object-chooser')).to_have_count(0)
        else:
            expect(page.locator('.map-object-chooser')).to_contain_text('đối tượng tại đây')
        page.keyboard.press('Escape')
        page.get_by_role('button', name='Xem toàn khu vực', exact=True).click()
        check_symbols(page)
        page.evaluate('document.fonts.ready')
        assert page.locator('html').get_attribute('data-font') == 'source'
        assert page.locator('.sidebar').evaluate("node => getComputedStyle(node).fontFamily.startsWith('\"Source Sans 3\"')")
        for width in [1366, 1024, 390, 320]:
            page.set_viewport_size({'width': width, 'height': 768})
            if width < 900:
                page.get_by_role('button', name='Thông tin', exact=True).click()
            page.locator('.workspace-nav button').first.click()
            retained = page.get_by_role('button', name='Đóng chi tiết đối tượng', exact=True)
            if retained.is_visible(): retained.click()
            page.evaluate('document.fonts.ready')
            check_incident_layout(page)
            if captures and width == 1366:
                page.screenshot(path=str(captures / 'workspace-incident-vi.png'), animations='disabled')
            page.get_by_role('button', name='Xem phạm vi trên bản đồ', exact=True).click()
            check_panel(page)
            assert page.locator('.key-facts dd').first.bounding_box()['height'] < 40
            expect(page.locator('#response-details details')).to_have_count(0)
            expect(page.locator('#response-details .detail-source')).to_be_visible()
            if captures and width == 1366:
                page.screenshot(path=str(captures / 'workspace-area.png'))
            page.get_by_role('button', name='Xem địa bàn trong vùng', exact=True).click()
            expect(page.locator('.sidebar .community')).to_have_count(7)
            query = page.get_by_role('searchbox', name='Tìm địa bàn', exact=True)
            query.fill('nam khat')
            expect(page.locator('.sidebar .community')).to_have_count(1)
            row = page.locator('.sidebar .community').first
            spacing = row.evaluate("""row => {
                const box = row.getBoundingClientRect();
                const title = row.querySelector('strong').getBoundingClientRect();
                const status = row.querySelector('.status-text').getBoundingClientRect();
                const description = row.querySelector('p').getBoundingClientRect();
                return {left: title.left-box.left, right: box.right-status.right,
                    top: title.top-box.top, gap: description.top-Math.max(title.bottom,status.bottom),
                    bottom: box.bottom-description.bottom};
            }""")
            assert min(spacing['left'], spacing['right'], spacing['top'], spacing['bottom']) >= 11, spacing
            assert spacing['gap'] >= 7, spacing
            before = row.locator('strong').bounding_box()
            row.hover()
            assert row.locator('strong').bounding_box() == before
            if captures and width == 1366:
                page.screenshot(path=str(captures / 'workspace-community-hover.png'))
            page.locator('.sidebar .community').click()
            expect(page.locator('.community-needs-link')).to_have_count(0)
            page.get_by_role('button', name='Tình hình', exact=True).click()
            expect(page.locator('.community-needs')).to_contain_text('Chưa xác định nhu cầu y tế và cứu trợ.')
            expect(page.locator('.community-needs')).not_to_contain_text('640')
            expect(page.locator('.community-finding').filter(has_text='Chưa xác định nhu cầu y tế và cứu trợ.')).to_have_count(1)
            expect(page.locator('.assessment-facts')).to_contain_text('Địa hình')
            page.get_by_role('button', name='Tuyến đường', exact=True).click()
            expect(page.locator('.route-card').filter(has_text='Cần xác minh')).to_have_count(1)
            check_panel(page)
            if captures and width == 1366:
                page.screenshot(path=str(captures / 'workspace-access.png'))
            expect(page.locator('.decision-tabs button')).to_have_count(2)
            if width >= 900:
                action = page.locator('.access-primary').bounding_box()
                panel_box = page.locator('#response-details .sidebar-scroll').bounding_box()
                assert action['y'] + action['height'] <= panel_box['y'] + panel_box['height'] - 8, 'Primary action is below the initial viewport'
                route = page.locator('.access-route-choice').bounding_box()
                assert route['y'] + route['height'] <= action['y'], 'Route choices must appear before their action'
                assert page.locator('.route-metrics').bounding_box()['y'] >= action['y'] + action['height'], 'Travel estimates must follow the warning/action'
            expect(page.locator('.route-section-row')).to_have_count(4)
            page.locator('.route-sections-toggle').click()
            expect(page.locator('.route-section-row')).to_have_count(0)
            page.locator('.route-sections-toggle').click()
            expect(page.locator('.route-section-row')).to_have_count(4)
            page.locator('.route-section-row').first.click()
            first_id=page.locator('.route-section-list > li').first.get_attribute('data-road-id')
            first_road=next(road for road in packet['roads'] if road['id']==first_id)
            expect(page.locator('.route-section-detail > p').first).to_have_text(first_road.get('note',['Chưa có báo cáo hiện trường.'])[0])
            expect(page.get_by_role('button', name='Chi tiết đoạn', exact=True)).to_have_count(0)
            assert page.locator('.route-section-detail').evaluate("""node => {
                const text = node.querySelector('p').getBoundingClientRect();
                const tools = node.querySelector('.route-section-tools').getBoundingClientRect();
                return tools.top - text.bottom >= 11;
            }""")
            if captures and width == 1366:
                page.screenshot(path=str(captures / 'workspace-route-unreported-vi.png'), animations='disabled')
            metric = page.locator('.route-travel-estimate')
            if metric.count():
                assert metric.evaluate("node => node.getBoundingClientRect().width > node.parentElement.getBoundingClientRect().width * .8"), 'Single travel metric leaves an empty column'

            if page.locator('.route-sections-toggle').get_attribute('aria-expanded') == 'false':
                page.locator('.route-sections-toggle').click()
            expect(page.locator('.route-sections')).to_contain_text('vượt khe')
            if page.locator('.route-sections-toggle').get_attribute('aria-expanded') == 'false':
                page.locator('.route-sections-toggle').click()
            expect(page.locator('.route-sections')).not_to_contain_text(re.compile('đoạn sạt lở', re.I))
            expect(page.locator('.assessment-action')).to_contain_text('Kiểm tra điểm vượt khe')
            page.get_by_role('button', name='Xem đoạn cần kiểm tra', exact=True).click()
            expect(page.locator('.route-section-detail')).to_contain_text('Chưa xác nhận đi bộ qua an toàn')
            expect(page.locator('.route-section-detail')).to_contain_text('13:29')
            expect(page.locator('#place-title')).to_have_text('Nậm Khắt')
            page.locator('.route-card').nth(1).click()
            # Returning to Access summarizes the community, not the selected route.
            page.locator('.decision-tabs button').first.click()
            expect(page.locator('.route-card').filter(has_text='Cần xác minh')).to_have_count(1)
            expect(page.locator('.route-card[aria-pressed="true"] .status-text')).to_have_text('Bị chặn')
            expect(page.locator('.assessment-action')).to_contain_text('Tuyến bị chặn')
            expect(page.locator('.route-travel-estimate')).to_have_count(0)
            if page.locator('.route-sections-toggle').get_attribute('aria-expanded') == 'false':
                page.locator('.route-sections-toggle').click()
            expect(page.locator('.route-sections')).to_contain_text('Bị chặn')
            if page.locator('.route-sections-toggle').get_attribute('aria-expanded') == 'false':
                page.locator('.route-sections-toggle').click()
            expect(page.locator('.route-sections')).not_to_contain_text('vượt khe')
            expect(page.locator('.route-section-detail')).to_have_count(0)
            page.get_by_role('button', name='Xem tuyến khác', exact=True).click()
            if page.locator('.route-sections-toggle').get_attribute('aria-expanded') == 'false':
                page.locator('.route-sections-toggle').click()
            expect(page.locator('.route-sections')).to_contain_text('vượt khe')
            expect(page.locator('.route-travel-estimate')).to_contain_text('170–290 phút')
            expect(page.locator('.route-travel-estimate')).to_contain_text('Đi bộ')
            expect(page.locator('.route-card').first).to_have_attribute('aria-pressed', 'true')
            page.locator('.decision-tabs button').nth(1).click()
            expect(page.locator('.assessment-basis')).to_contain_text('Có tuyến bị chặn, phương án khác chưa xác minh. Mất liên lạc.')
            report = page.locator('.community-finding').filter(has_text='Đường chính vào Nậm Khắt')
            # Source and both times read on one visible line; the receipt repeats only the clock.
            expect(report.locator('.finding-provenance')).to_contain_text('ghi nhận')
            expect(report.locator('.finding-provenance')).to_contain_text('tiếp nhận 12:21')
            expect(report.locator('time')).to_have_count(2)
            report.get_by_role('button', name='Xem báo cáo', exact=True).click()
            expect(page.locator('.evidence-metadata')).to_contain_text('12:11')
            expect(page.locator('.evidence-metadata')).to_contain_text('12:21')
            expect(page.locator('.evidence-metadata dt')).to_have_text(['Báo cáo', 'Ghi nhận', 'Tiếp nhận'])
            page.keyboard.press('Escape')
            check_panel(page)
            page.get_by_role('button', name='Đóng chi tiết địa bàn', exact=True).click()
            expect(query).to_have_value('nam khat')
            page.locator('.workspace-nav button').nth(1).click()
            road_query = page.get_by_role('searchbox', name='Tìm đường hoặc điểm ảnh hưởng', exact=True)
            # Sparse road: no report before the update action, no orphan rule.
            road_query.fill('Đường chính vào Nậm Khắt, đoạn đầu')
            page.locator('#response-panel .impact-row').click()
            check_panel(page)
            expect(page.locator('.object-observation')).to_have_count(0)
            expect(page.get_by_role('button', name='Mặt cắt địa hình', exact=True)).to_be_visible()
            page.get_by_role('button', name='Đóng chi tiết đối tượng', exact=True).click()
            road_query.fill('khau mang')
            expect(page.locator('.impact-row')).to_have_count(1)
            page.locator('.impact-row').click()
            expect(page.locator('#response-details h1')).to_have_text('Đường vào Khau Mang qua cầu')
            check_panel(page)
            page.get_by_role('button', name='Xem báo cáo', exact=True).click()
            expect(page.locator('.evidence-metadata')).to_contain_text('03:55')
            row = page.locator('.evidence-road').first
            expect(row).to_be_visible()
            row.hover()
            spacing = row.evaluate("""row => {
                const box = row.getBoundingClientRect(), title = row.querySelector('strong').getBoundingClientRect();
                const detail = row.querySelector('span').getBoundingClientRect();
                return {left: title.left - box.left, right: box.right - detail.right,
                    top: title.top - box.top, bottom: box.bottom - detail.bottom};
            }""")
            assert min(spacing.values()) >= 11, ('Report road row has no text inset', spacing)
            page.keyboard.press('Escape')
            page.get_by_role('button', name='Đóng chi tiết đối tượng', exact=True).click()
            expect(road_query).to_have_value('khau mang')
            page.locator('.decision-tabs button').nth(1).click()
            expect(page.locator('[data-road-filter="all"]')).to_have_attribute('aria-pressed', 'true')
            page.locator('[data-road-filter="blocked"]').click()
            expect(road_query).to_have_value('khau mang')
            road_query.fill('')
            expect(road_query).to_have_value('')
            expect(page.locator('.decision-tabs button').nth(1)).to_have_attribute('aria-pressed', 'true')
            page.locator('.decision-tabs button').first.click()
            expect(page.locator('.decision-tabs button').first).to_have_attribute('aria-pressed', 'true')
            expect(page.locator('.impact-row')).to_have_count(1)
            page.locator('[data-road-filter="all"]').click()
            if width < 900:
                page.get_by_role('button', name='Bản đồ', exact=True).click()
            search = page.get_by_role('combobox', name='Tìm trên bản đồ', exact=True)
            compact = page.get_by_role('button', name='Mở tìm kiếm', exact=True).is_visible()
            if compact:
                page.get_by_role('button', name='Mở tìm kiếm', exact=True).click()
            search.fill('bai dap')
            search.press('Escape')
            if compact:
                trigger = page.get_by_role('button', name='Mở tìm kiếm', exact=True)
                expect(trigger).to_be_focused()
                trigger.click()
            else:
                expect(search).to_have_attribute('aria-expanded', 'false')
            if not compact:
                search.press('Enter')
                expect(page.locator('#response-details .key-facts')).to_have_count(0)
            search.press('ArrowDown')
            expect(search).to_have_attribute('aria-activedescendant', 'map-result-0')
            search.press('Enter')
            expect(page.locator('#response-details .detail-priority')).to_contain_text('Đề xuất, chưa khảo sát')
            check_panel(page)
            if captures and width == 1366:
                page.screenshot(path=str(captures / 'workspace-landing-site.png'))
            page.get_by_role('button', name='Đóng chi tiết đối tượng', exact=True).click()
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
        # Missing road coverage is one state, not multiple repeated warnings.
        for width in [1366, 320]:
            page.set_viewport_size({'width': width, 'height': 768})
            for name in ['Púng Hốc', 'Nậm Lắt', 'Tà Phình', 'Háng Cơ']:
                if width < 900:
                    page.get_by_role('button', name='Bản đồ', exact=True).click()
                trigger = page.get_by_role('button', name='Mở tìm kiếm', exact=True)
                if trigger.is_visible():
                    trigger.click()
                search = page.get_by_role('combobox', name='Tìm trên bản đồ', exact=True)
                search.fill(name)
                search.press('Enter')
                panel = page.locator('#response-details')
                expect(panel.locator('.assessment-action')).to_have_count(1)
                expect(panel.locator('.decision-route')).to_have_count(0)
                expect(panel.locator('.sidebar-intro')).to_have_count(0)
                expect(panel.locator('.assessment-action')).to_contain_text('Bổ sung dữ liệu đường và báo cáo tình trạng đường')
                check_panel(page)
                if captures and name == 'Púng Hốc':
                    page.screenshot(path=str(captures / f'workspace-unmapped-{width}.png'))
                expect(panel.locator('.route-card')).to_have_count(0)
                expect(panel.locator('.access-disclosure')).to_have_count(0)
                page.get_by_role('button', name='Xem tình hình', exact=True).click()
                expect(panel.get_by_text('Chưa đủ dữ liệu đường vào để đánh giá tiếp cận', exact=True)).to_have_count(1)
                expect(panel.get_by_text('Chưa có tuyến để đánh giá', exact=True)).to_have_count(0)
                expect(panel.locator('.sidebar-intro')).to_have_count(0)
                if name == 'Nậm Lắt':
                    expect(panel.get_by_role('heading', name='Dữ liệu cần bổ sung', exact=True)).to_be_visible()
                    flood = panel.locator('.community-finding').filter(has_text='Phạm vi ngập')
                    expect(flood.locator('p')).to_have_text('Chưa khoanh vùng ngập.')
                    households = panel.locator('.community-finding').filter(has_text='Hộ bị ảnh hưởng')
                    expect(households.locator('p')).to_have_text('Chưa thống kê.')
                    expect(panel.locator('.finding-source')).to_have_count(0)
                    expect(panel.locator('.community-evidence')).not_to_contain_text('Tin hiện trường')
                check_panel(page)
        # The event overview and destination view must read the same updated snapshot.
        page.set_viewport_size({'width': 1366, 'height': 768})
        # Image acquisition and analysis receipt are not field-observation times.
        search = page.get_by_role('combobox', name='Tìm trên bản đồ', exact=True)
        search.fill('Lao Mải')
        search.press('Enter')
        page.locator('.decision-tabs button').nth(1).click()
        page.get_by_role('button', name='Xem phân tích', exact=True).click()
        expect(page.get_by_role('heading', name='Phân tích ảnh vệ tinh', exact=True)).to_be_visible()
        expect(page.locator('.evidence-title')).to_have_text('Điểm nghi sạt lở gần Lao Mải')
        image_evidence=next(record for record in packet['evidence'] if record['hazardId']=='LS-01')
        expect(page.locator('.evidence-finding')).to_have_text(image_evidence['finding'][0])
        expect(page.locator('.evidence-metadata dt')).to_have_text(['Tài liệu phân tích', 'Thu nhận ảnh', 'Nhận kết quả'])
        expect(page.locator('.evidence-metadata time').first).to_have_attribute('datetime', image_evidence['observedAt'])
        expect(page.locator('.evidence-metadata time').last).to_have_attribute('datetime', image_evidence['receivedAt'])
        if captures: page.screenshot(path=str(captures / 'workspace-image-analysis-metadata.png'))
        page.keyboard.press('Escape')
        # One mapped route has one status, with the bridge report still visible.
        search.fill('Khau Mang')
        search.press('Enter')
        expect(page.locator('.decision-route')).to_have_count(1)
        page.get_by_role('button', name='Tình hình', exact=True).click()
        expect(page.locator('.community-needs')).to_have_count(0)
        page.get_by_role('button', name='Tuyến đường', exact=True).click()
        expect(page.locator('.decision-overview')).to_have_count(0)
        page.get_by_role('button', name='Xem đoạn cần kiểm tra', exact=True).click()
        expect(page.locator('.route-section-detail')).to_contain_text('0,6 m')
        expect(page.locator('.assessment-action')).to_contain_text('qua cầu')
        # No fabricated observation on an unreported road; the check remains actionable.
        search.fill('E1')
        search.press('Enter')
        expect(page.locator('.road-status-switch')).to_have_count(0)
        page.locator('.road-status-edit-trigger').click()
        expect(page.locator('.road-status-switch').get_by_role('radio',name='Chưa ghi nhận chặn',exact=True)).to_be_checked()
        status_group = page.locator('.road-status-switch')
        status_group.get_by_role('radio', name='Chưa ghi nhận chặn', exact=True).focus()
        page.keyboard.press('ArrowRight')
        expect(status_group.get_by_role('radio', name='Cần xác minh', exact=True)).to_be_checked()
        expect(status_group.get_by_role('radio', name='Cần xác minh', exact=True)).to_be_focused()
        page.locator('.road-status-change').get_by_role('button', name='Hủy', exact=True).click()
        expect(page.locator('.road-status-edit-trigger')).to_be_focused()
        expect(status_group).to_have_count(0)
        expect(page.locator('.object-observation')).to_have_count(0)
        expect(page.locator('.object-next-action')).to_have_count(0)
        # Contact time is metadata rather than repeated in the finding sentence.
        search.fill('Nậm Khắt')
        search.press('Enter')
        page.locator('.decision-tabs button').nth(1).click()
        contact = page.locator('.community-finding').filter(has_text='Liên lạc')
        expect(contact.locator('p:not(.finding-provenance)')).to_have_count(0)
        expect(contact.locator('.finding-provenance')).to_be_visible()
        expect(contact.locator('time').first).to_have_attribute('datetime', '2026-09-12T04:10:00+07:00')
        page.locator('.workspace-nav button').nth(2).click()
        expect(page.locator('#response-panel .community').first).to_contain_text('Có tuyến bị chặn, tuyến khác cần xác minh')
        page.get_by_role('button', name='Thông báo sự kiện', exact=True).click()
        page.locator('.notification-popover .notification-rescue-row').filter(has_text='Báo cáo').click()
        page.get_by_role('dialog', name='Báo cáo hiện trường', exact=True).get_by_role('button', name='Cập nhật bản đồ', exact=True).click()
        expect(page.locator('#response-panel .community').first).to_contain_text('Các tuyến đã biết đều bị chặn')
        page.locator('#response-panel .community').first.click()
        page.locator('.decision-tabs button').first.click()
        expect(page.locator('.route-action')).to_contain_text('Không sử dụng tuyến này')
        expect(page.locator('.route-travel-estimate')).to_have_count(0)
        expect(page.locator('.sidebar-intro')).to_have_count(0)
        expect(page.locator('.route-card')).to_have_count(2)
        expect(page.locator('.route-card[aria-pressed="true"] .status-text')).to_have_text('Bị chặn')
        expect(page.locator('.assessment-action')).to_contain_text('Không sử dụng tuyến này')
        page.get_by_role('button', name='Xem đoạn cần kiểm tra', exact=True).click()
        expect(page.locator('.route-section-detail')).to_contain_text(packet['report']['evidence']['finding'][0])
        expect(page.locator('.route-section-detail')).to_contain_text('14:11')
        expect(page.locator('.route-travel-estimate')).to_have_count(0)
        page.locator('.decision-tabs button').nth(1).click()
        expect(page.locator('#response-details').get_by_text('Các tuyến đã biết đều bị chặn. Mất liên lạc.', exact=True)).to_have_count(1)
        expect(page.locator('.sidebar-intro')).to_have_count(0)
        page.get_by_role('button', name='Cài đặt', exact=True).click()
        page.get_by_role('button', name='English', exact=True).click()
        search = page.get_by_role('combobox', name='Search map', exact=True)
        search.fill('pung hoc')
        search.press('Enter')
        panel = page.locator('#response-details')
        expect(panel.locator('.assessment-action')).to_have_text('Obtain road geometry and field observations')
        expect(panel.locator('.decision-route')).to_have_count(0)
        check_panel(page)
        page.get_by_role('button', name='View community situation', exact=True).click()
        expect(panel.get_by_text('Insufficient road data to assess access', exact=True)).to_have_count(1)
        expect(panel.locator('.sidebar-intro')).to_have_count(0)
        check_panel(page)
        assert not errors, errors
        page.get_by_role('button', name='Settings', exact=True).click()
        page.get_by_role('combobox', name='Typography', exact=True).select_option('classic')
        page.reload()
        expect(page.locator('.incident-overview-heading')).to_be_visible(timeout=25000)
        assert page.locator('html').get_attribute('data-font') == 'classic'
        check_themes(browser, url, captures)
        check_control_surfaces(browser, url, captures)
        check_workspace_context(browser, url)
        browser.close()
        print('Panel usability passed: 4 viewport sizes, spacing, search, access context, sources, markers, report update, missing-route states and light/dark text contrast.')


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--url', default='http://127.0.0.1:5213')
    parser.add_argument('--chrome')
    parser.add_argument('--captures', type=Path)
    args = parser.parse_args()
    if args.captures:
        args.captures.mkdir(parents=True, exist_ok=True)
    run(args.url.rstrip('/'), args.chrome, args.captures)
