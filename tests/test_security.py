"""File and result IDs must be UUIDs we issued; nothing else may touch the disk."""
import io
import os

import pytest
from pypdf import PdfWriter

from app import create_app


@pytest.fixture
def app(tmp_path):
    app = create_app('development')
    app.config.update(TESTING=True, UPLOAD_FOLDER=str(tmp_path / 'uploads'))
    os.makedirs(app.config['UPLOAD_FOLDER'], exist_ok=True)
    return app


@pytest.fixture
def client(app):
    with app.test_client() as c:
        yield c


def _pdf_bytes():
    w = PdfWriter()
    w.add_blank_page(width=200, height=200)
    buf = io.BytesIO()
    w.write(buf)
    return buf.getvalue()


def _upload(client):
    r = client.post('/api/upload', data={'file': (io.BytesIO(_pdf_bytes()), 'a.pdf')},
                    content_type='multipart/form-data')
    assert r.status_code == 200
    return r.get_json()['file_id']


BAD_IDS = ['..', '.', '%2e', '%2e%2e', '../x', 'abc', '00000000000000000000000000000000']


@pytest.mark.parametrize('bad', BAD_IDS)
def test_download_rejects_non_uuid(client, bad):
    assert client.get(f'/api/download/{bad}').status_code in (400, 404)


@pytest.mark.parametrize('bad', BAD_IDS)
def test_delete_rejects_non_uuid(client, app, bad):
    fid = _upload(client)
    client.delete(f'/api/files/{bad}')
    # The other user's upload must still be there
    assert os.path.isdir(os.path.join(app.config['UPLOAD_FOLDER'], fid))


@pytest.mark.parametrize('bad', ['..', '../other', '.', ''])
def test_split_and_reorder_reject_non_uuid(client, bad):
    for path in ('/api/split', '/api/reorder'):
        r = client.post(path, json={'file_id': bad, 'mode': 'all'})
        assert r.status_code in (400, 404)


def test_merge_rejects_non_uuid(client):
    fid = _upload(client)
    assert client.post('/api/merge', json={'file_ids': [fid, '..']}).status_code == 404


def test_valid_flow_still_works(client):
    a, b = _upload(client), _upload(client)
    r = client.post('/api/merge', json={'file_ids': [a, b], 'output_name': 'out'})
    assert r.status_code == 200
    d = client.get(f"/api/download/{r.get_json()['result_id']}")
    assert d.status_code == 200 and d.data[:4] == b'%PDF'
    assert client.delete(f'/api/files/{a}').get_json() == {'success': True}
