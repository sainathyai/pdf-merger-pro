import re
import pytest
from app import create_app


@pytest.fixture
def client():
    app = create_app('development')
    app.config['TESTING'] = True
    with app.test_client() as c:
        yield c


def test_edit_page_assets_exist(client):
    resp = client.get('/edit')
    assert resp.status_code == 200
    assets = re.findall(r'(?:src|href)="(/static/[^"]+)"', resp.text)
    assert any(a.endswith('edit.js') for a in assets)
    for url in assets:
        assert client.get(url).status_code == 200, url


@pytest.mark.parametrize('name', ['pdf.min.mjs', 'pdf.worker.min.mjs'])
def test_modules_served_as_javascript(client, name):
    resp = client.get(f'/static/vendor/pdfjs/{name}')
    assert resp.status_code == 200
    assert resp.mimetype == 'text/javascript'


def test_every_element_the_editor_uses_exists(client):
    js = client.get('/static/js/edit.js').text
    html = client.get('/edit').text
    for element_id in set(re.findall(r"\$\('(\w+)'\)", js)):
        assert f'id="{element_id}"' in html, element_id


TOOL_PAGES = {
    '/merge': 'Merge PDFs', '/split': 'Split a PDF', '/reorder': 'Reorder pages',
    '/edit': 'Edit a PDF', '/sign': 'Sign a PDF', '/tool': 'All tools',
}


@pytest.mark.parametrize('url,heading', TOOL_PAGES.items())
def test_each_tool_has_its_own_page(client, url, heading):
    resp = client.get(url)
    assert resp.status_code == 200
    assert heading in resp.text


def test_navbar_links_every_tool(client):
    html = client.get('/').text
    for url in ['/merge', '/split', '/reorder', '/edit', '/sign']:
        assert f'href="{url}"' in html, url


def test_current_tool_is_marked_in_navbar(client):
    html = client.get('/sign').text
    assert re.search(r'href="/sign"\s+class="active"', html)
