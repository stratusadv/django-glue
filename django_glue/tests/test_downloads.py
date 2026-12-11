from __future__ import annotations

import base64
import json
from typing import Any

import pytest
from django.test import RequestFactory, override_settings

from django_glue import Glue
from django_glue.access import GlueAccess
from django_glue.glue.components import Component
from django_glue.message import GlueMessage
from django_glue.resolver.attribute_call.resolver import GlueAttributeCallResolver
from django_glue.response import GlueDownloadResponse, GlueResponse
from django_glue.tests.conftest import MockSession


class DownloadProbeComponent(Component):
    template = 'glue_template_test.html'

    @Glue.attr(skip_rerender=True)
    def export_csv(self) -> GlueResponse:
        return GlueDownloadResponse(
            content='id,name\n1,Koko\n',
            filename='gorillas.csv',
            content_type='text/csv',
        )

    @Glue.attr(skip_rerender=True)
    def export_by_url(self) -> GlueResponse:
        return GlueDownloadResponse(
            url='/exports/42/download/',
            filename='report.pdf',
            result={'queued': True},
        )

    @Glue.attr(skip_rerender=True)
    def plain_call(self) -> str:
        return 'ok'


# ---------------------------------------------------------------------------
# Unit tests: GlueResponse.download & GlueDownloadResponse validation
# ---------------------------------------------------------------------------


def test_glue_response_defaults_download_to_none() -> None:
    response = GlueResponse(result='ok')
    assert response.download is None


def test_download_response_with_url_and_optional_filename() -> None:
    message = GlueMessage.info('Preparing download')
    response = GlueDownloadResponse(
        url='/files/42/download/',
        filename='report.pdf',
        result={'id': 42},
        messages=[message],
    )

    assert isinstance(response, GlueResponse)
    assert response.result == {'id': 42}
    assert response.messages == [message]
    assert response.download == {
        'url': '/files/42/download/',
        'filename': 'report.pdf',
    }

    without_filename = GlueDownloadResponse(url='/files/42/download/')
    assert without_filename.download == {'url': '/files/42/download/'}


def test_download_response_with_bytes_str_and_bytearray_content() -> None:
    bytes_response = GlueDownloadResponse(
        content=b'binary-data',
        filename='raw.bin',
        content_type='application/x-custom',
    )
    assert bytes_response.download == {
        'filename': 'raw.bin',
        'content_type': 'application/x-custom',
        'content_base64': base64.b64encode(b'binary-data').decode('ascii'),
    }

    text_response = GlueDownloadResponse(content='café', filename='cafe.txt')
    assert text_response.download == {
        'filename': 'cafe.txt',
        'content_type': 'application/octet-stream',
        'content_base64': base64.b64encode('café'.encode()).decode('ascii'),
    }

    bytearray_response = GlueDownloadResponse(
        content=bytearray(b'abc'),  # type: ignore[arg-type]
        filename='buf.bin',
        content_type='',
    )
    assert bytearray_response.download == {
        'filename': 'buf.bin',
        'content_type': 'application/octet-stream',
        'content_base64': base64.b64encode(b'abc').decode('ascii'),
    }


def test_download_response_requires_exactly_one_of_url_or_content() -> None:
    with pytest.raises(ValueError, match='exactly one'):
        GlueDownloadResponse()

    with pytest.raises(ValueError, match='exactly one'):
        GlueDownloadResponse(url='/files/1/', content=b'abc', filename='a.txt')


def test_download_response_requires_filename_for_content() -> None:
    with pytest.raises(ValueError, match='filename'):
        GlueDownloadResponse(content=b'abc')


@pytest.mark.parametrize(
    'bad_filename',
    [
        '',
        '   ',
        '.',
        '..',
        '../secret.txt',
        'dir/file.txt',
        'dir\\file.txt',
        'bad\x00name.txt',
        'bad\nname.txt',
    ],
)
def test_download_response_rejects_unsafe_filenames(bad_filename: str) -> None:
    with pytest.raises(ValueError, match='Download filename'):
        GlueDownloadResponse(content=b'abc', filename=bad_filename)

    with pytest.raises(ValueError, match='Download filename'):
        GlueDownloadResponse(url='/files/1/', filename=bad_filename)


@pytest.mark.parametrize(
    'bad_url',
    [
        '',
        'relative/path',
        'https://evil.example/file.pdf',
        '//evil.example/file.pdf',
        'javascript:alert(1)',
        'data:text/plain,hello',
        '/files/1/\nSet-Cookie: a=b',
        '/files/1/\x00',
    ],
)
def test_download_response_rejects_unsafe_urls(bad_url: str) -> None:
    with pytest.raises(ValueError, match='Download url'):
        GlueDownloadResponse(url=bad_url)


@override_settings(DJANGO_GLUE_MAX_DOWNLOAD_BYTES=8)
def test_download_response_enforces_max_download_bytes() -> None:
    ok_response = GlueDownloadResponse(content=b'12345678', filename='ok.bin')
    assert ok_response.download is not None

    with pytest.raises(ValueError, match='DJANGO_GLUE_MAX_DOWNLOAD_BYTES') as exc_info:
        GlueDownloadResponse(content=b'123456789', filename='too-big.bin')

    assert 'url=' in str(exc_info.value)


def test_download_response_rejects_invalid_content_type_object() -> None:
    with pytest.raises(TypeError):
        GlueDownloadResponse(content=12345, filename='num.bin')  # type: ignore[arg-type]


# ---------------------------------------------------------------------------
# End-to-end resolver tests (wired in Wave B)
# ---------------------------------------------------------------------------


def _call_component(
    request_factory: RequestFactory,
    component: Component,
    attribute: str,
) -> dict[str, Any]:
    request = request_factory.post(
        '/__dg__/callable_attribute/',
        data={
            'objects': json.dumps([
                {
                    'address': component.address,
                    'policy_token': component.policy.token,
                    'call': {'attribute': attribute, 'kwargs': {}},
                },
            ]),
        },
    )
    request.session = MockSession()
    response = GlueAttributeCallResolver.as_view()(request)
    return json.loads(response.content)['objects'][0]


def test_resolver_emits_inline_download_in_effects(
    request_factory: RequestFactory,
    mock_request: Any,
) -> None:
    component = Glue.object(mock_request, DownloadProbeComponent(access=GlueAccess.VIEW))

    entry = _call_component(request_factory, component, 'export_csv')

    assert entry['result'] is None
    assert entry['effects']['download'] == {
        'filename': 'gorillas.csv',
        'content_type': 'text/csv',
        'content_base64': base64.b64encode(b'id,name\n1,Koko\n').decode('ascii'),
    }


def test_resolver_emits_url_download_in_effects_and_omits_when_absent(
    request_factory: RequestFactory,
    mock_request: Any,
) -> None:
    component = Glue.object(mock_request, DownloadProbeComponent(access=GlueAccess.VIEW))

    url_entry = _call_component(request_factory, component, 'export_by_url')
    assert url_entry['result'] == {'queued': True}
    assert url_entry['effects']['download'] == {
        'url': '/exports/42/download/',
        'filename': 'report.pdf',
    }

    plain_entry = _call_component(request_factory, component, 'plain_call')
    assert plain_entry['result'] == 'ok'
    assert 'download' not in plain_entry['effects']


def test_download_response_rejects_backslash_url() -> None:
    with pytest.raises(ValueError, match='relative path'):
        GlueDownloadResponse(url='/\\evil.com', filename='bad.txt')
