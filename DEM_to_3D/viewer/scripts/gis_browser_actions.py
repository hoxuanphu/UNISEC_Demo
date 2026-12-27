"""Shared GIS steps for browser checks."""
import re
from playwright.sync_api import expect
from gis_storage import adopt_legacy_gis, read_gis


def gis_display(page):
    """Open secondary map display controls without changing the active feature."""
    trigger = page.locator('.geodata-display > button')
    if trigger.get_attribute('aria-expanded') != 'true': trigger.click()
    expect(page.locator('.geodata-display-popover')).to_be_visible()


def gis_task(page, task='data'):
    """Choose a business task before using its controls, including on a narrow screen."""
    mobile = page.locator('.geodata-mobile-tabs')
    if mobile.is_visible(): mobile.get_by_role('button', name='Dữ liệu', exact=True).click()
    names = {'data': 'Dữ liệu', 'areas': 'Vùng sạt lở', 'roads': 'Đường'}
    primary = page.locator('.geodata-task-nav').get_by_role('button', name=names.get(task, 'Dữ liệu'), exact=True)
    if task == 'imagery':
        if not page.locator('#geo-panel-imagery').is_visible():
            primary.click()
            page.get_by_role('button', name='Tìm ảnh vệ tinh', exact=True).click()
    elif primary.get_attribute('aria-pressed') != 'true' or (task == 'data' and page.locator('#geo-panel-imagery').is_visible()):
        primary.click()


def gis_coverage(page):
    gis_task(page, 'imagery')
    disclosure = page.locator('.geodata-imagery-coverage')
    if disclosure.get_attribute('open') is None: disclosure.locator('summary').click()


def apply_boundary(page):
    # Saving on the drawing bar applies the boundary; a finished rectangle is already saved.
    toolbar=page.locator('.geodata-drawing-bar')
    if not toolbar.is_visible(): return
    apply=toolbar.get_by_role('button',name='Áp dụng',exact=True)
    (apply if apply.count() else toolbar.get_by_role('button',name='Kết thúc',exact=True)).click()


def select_scenario_community(page, name):
    """Use the community list even when a map symbol is outside the viewport."""
    gis_task(page)
    collection=page.locator('.geodata-scenario-data')
    if collection.get_attribute('open') is None:
        collection.locator(':scope > summary').click()
    for group in collection.locator('.scenario-feature-list > details').all():
        if group.locator('.scenario-feature-row').filter(has_text=name).count() and group.get_attribute('open') is None:
            group.locator(':scope > summary').click()
    collection.get_by_role('button',name=name,exact=True).click()


def download_geometry(page, format):
    disclosure=page.locator('.geodata-export > details')
    if disclosure.get_attribute('open') is None: disclosure.locator('summary').click()
    page.locator('.geodata-export').get_by_role('button',name=format,exact=True).click()
    dialog=page.get_by_role('dialog',name='Xuất dữ liệu GIS',exact=True)
    expect(dialog).to_be_visible()
    dialog.get_by_role('button',name='Tải tệp',exact=True).click()



def publish_draft(page):
    """Review and publish the whole GIS draft; per-feature Save remains unpublished."""
    bar = page.locator('.geodata-workspace .gis-draft-bar')
    if not bar.is_visible():
        return
    bar.get_by_role('button', name=re.compile(r'^(Áp dụng thay đổi|Apply changes)$')).click()
    dialog = page.get_by_role('dialog', name=re.compile(r'^(Áp dụng thay đổi GIS\?|Apply GIS changes\?)$'))
    expect(dialog).to_be_visible()
    dialog.get_by_role('button', name=re.compile(r'^(Áp dụng|Apply)$')).click()
    # Publication is a database commit: the dialog closes on success or stays with its reason.
    outcome = dialog.get_by_role('alert')
    page.wait_for_function(
        "() => { const d = document.querySelector('dialog[open]'); return !d || d.querySelector('[role=alert]'); }", timeout=15000)
    if outcome.count():
        raise AssertionError(outcome.inner_text())
    expect(dialog).to_have_count(0)
    expect(bar).to_have_count(0)


def published_records(page):
    return (read_gis(page) or {'records': []})['records']


def published_edits(page):
    return [edit for edits in (read_gis(page) or {'scenarios': {}})['scenarios'].values() for edit in edits]


def resident_submissions(page):
    return [record for record in published_records(page) if record['feature']['properties'].get('dearSubmission')]


def reviewed_records(page):
    """Existing geometry checks use an explicit publication checkpoint at each saved-state
    assertion. Pending modal/vertex edits remain uncommitted, so read the actual baseline.
    Dedicated draft checks verify no-write-until-review and publication failures separately.
    """
    if not page.locator('dialog[open]:visible, .geodata-drawing-bar:visible').count():
        publish_draft(page)
    return published_records(page)


def reviewed_records_json(page):
    import json
    return json.dumps(reviewed_records(page), ensure_ascii=False)


def scenario_properties(card):
    panel = card.locator('.scenario-properties')
    disclosure = panel.locator('xpath=..')
    if disclosure.get_attribute('open') is None:
        disclosure.locator('summary').click()
    return panel


def clear_prepared_survey(page):
    """Isolate drawing/edit fixtures; shipped survey coverage is checked by check_workspace_layers."""
    page.evaluate("""() => {
        const data=JSON.parse(localStorage.getItem('dear.gis.v2'));
        if (!data) return;
        data.records=data.records.filter(r=>!r.feature.properties.sourceDatasetId);
        localStorage.setItem('dear.gis.v2',JSON.stringify(data));
    }""")
    adopt_legacy_gis(page)
    page.reload()
    expect(page.locator('.incident-overview-heading')).to_be_visible(timeout=30000)
    return read_gis(page)


def map_tool(page, name):
    """Reveal a secondary map action before using it, as a user would."""
    button=page.get_by_role('button',name=name,exact=True)
    if button.is_visible():
        return button
    expect(page.locator('.map-tool-toggle')).to_be_visible(timeout=30000)
    page.locator('.map-tool-toggle').click()
    expect(button).to_be_visible()
    return button


def layer_section(page, name):
    """Open a collapsed section of the layers panel ('analysis', 'basemap', 'appearance')."""
    section=page.locator(f'.layers-panel .layer-{name}')
    if section.get_attribute('open') is None: section.locator(':scope > summary').click()
    return section


def settle_symbols(page):
    """Wait until the camera has stopped and no map symbol has moved for half a second."""
    page.wait_for_timeout(150)
    page.wait_for_function("""() => {
      const now = [...document.querySelectorAll('.map-pin')].map(el => el.hidden + el.style.transform).join();
      if (window.symbolLayout?.now !== now) window.symbolLayout = {now, since: performance.now()};
      return performance.now() - window.symbolLayout.since > 500 && !document.querySelector('.leaflet-pan-anim,.leaflet-zoom-anim');
    }""")


def open_header_help(page):
    page.get_by_role('button',name='Cài đặt',exact=True).click()
    page.get_by_role('button',name='Hướng dẫn sử dụng',exact=True).click()
