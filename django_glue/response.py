from __future__ import annotations

import base64
from dataclasses import dataclass
from typing import Any, ClassVar, Iterable, Self

from django.conf import settings
from django.http import HttpRequest, HttpResponse, JsonResponse
from django.template.response import TemplateResponse
from django.urls import reverse

from django_glue.conf import settings as glue_settings
from django_glue.encoders import GlueResponseJSONEncoder, iter_nested_values
from django_glue.exceptions import GlueError
from django_glue.message import GlueMessage


@dataclass
class GlueResponse:
    Message: ClassVar[type] = GlueMessage

    result: Any = None
    messages: Iterable[GlueMessage] | None = None
    status: int = 200
    redirect: dict[str, Any] | None = None
    download: dict[str, Any] | None = None
    dispose: Iterable[str] | None = None
    html: str | None = None
    objects: list[dict[str, Any]] | None = None

    def __post_init__(self) -> None:
        self.messages = list(self.messages or [])
        self.dispose = list(self.dispose or [])
        self.objects = list(self.objects or [])

    @classmethod
    def from_result(cls, result: Any, *, render_as_html: bool = False) -> Self:
        if isinstance(result, cls):
            return result

        if isinstance(result, TemplateResponse):
            if render_as_html:
                # GlueTemplateResponse.from_template_response always returns
                # a plain GlueResponse, not cls -- correct here since
                # from_result is only ever actually called as
                # GlueResponse.from_result (see BaseGlue.process_attribute_call),
                # never on a GlueResponse subclass, so cls is always
                # GlueResponse in practice. Cast rather than widen the return
                # type for every other caller.
                return GlueTemplateResponse.from_template_response(result)  # type: ignore[return-value]

            # Without render_as_html=True (set via @Glue.attr(render_as_html=True)
            # or the Glue.html_attr shortcut), a TemplateResponse is just
            # rendered to text and sent as plain result data -- no implicit
            # GlueTemplateResponse envelope.
            return cls(result=render_html_payload(result)['html'])

        if isinstance(result, HttpResponse):
            msg = (
                f'Cannot coerce {type(result).__name__} returned from a Glue attribute -- '
                'only TemplateResponse (via GlueTemplateResponse.from_template_response) is '
                'supported. Render the response yourself and return its .content, or return '
                'a GlueTemplateResponse directly.'
            )
            raise TypeError(msg)

        return cls(result=result)

    @staticmethod
    def error_data(error: GlueError) -> dict[str, Any]:
        """
        The error as the browser receives it, whether the whole request
        failed or one object's call did. A server error's message and details
        are withheld unless DEBUG is on.
        """
        expose_details = settings.DEBUG or error.status < 500

        return {
            'code': error.code,
            'message': (
                str(error)
                if expose_details
                else 'An unexpected Glue server error occurred.'
            ),
            'status': error.status,
            'details': error.details() if expose_details else {},
        }

    @classmethod
    def from_error(cls, error: GlueError) -> Self:
        return cls(result={'error': cls.error_data(error)}, status=error.status)

    def to_json_response(self) -> JsonResponse:
        return JsonResponse(
            {
                'result': self.result,
                'messages': [
                    message.to_dict() for message in self.messages
                ],
            },
            status=self.status,
            safe=True,
            encoder=GlueResponseJSONEncoder,
        )

    @classmethod
    def _reject_glue_objects(
        cls,
        value: Any,
        *,
        path: str = 'result',
        visited: set[int] | None = None,
    ) -> None:
        from django_glue.glue.base import BaseGlue

        for item_path, item in iter_nested_values(value, path=path, visited=visited):
            if isinstance(item, BaseGlue):
                message = (
                    f'BaseGlue value of type {type(item).__name__} cannot appear '
                    f'nested at {item_path}; return it directly as the result instead.'
                )
                raise TypeError(message)


class GlueRedirectResponse:
    def __new__(cls, view_name: str, **kwargs) -> GlueResponse:
        return GlueResponse(
            redirect={
                'url': reverse(
                    view_name, kwargs=kwargs
                )
            }
        )


def _has_control_chars(value: str) -> bool:
    return any(ord(char) < 32 or ord(char) == 127 for char in value)


def _validate_download_filename(filename: str) -> str:
    if not isinstance(filename, str) or not filename.strip():
        msg = 'Download filename must be a non-empty string.'
        raise ValueError(msg)
    stripped = filename.strip()
    if (
        _has_control_chars(filename)
        or '/' in filename
        or '\\' in filename
        or '..' in filename
        or stripped in {'.', '..'}
    ):
        msg = (
            'Download filename must not contain path separators, '
            'control characters, or traversal.'
        )
        raise ValueError(msg)
    return stripped


def _validate_download_url(url: str) -> str:
    if (
        not isinstance(url, str)
        or not url
        or not url.startswith('/')
        or url.startswith('//')
        or '\\' in url
        or _has_control_chars(url)
    ):
        msg = (
            'Download url must be a relative path starting with a single "/" '
            'and containing no backslashes or control characters.'
        )
        raise ValueError(msg)
    return url


def _build_inline_download(
    *,
    content: bytes | bytearray | str,
    filename: str | None,
    content_type: str,
) -> dict[str, Any]:
    if filename is None:
        msg = 'GlueDownloadResponse requires filename when content is provided.'
        raise ValueError(msg)
    validated_filename = _validate_download_filename(filename)

    raw = content.encode('utf-8') if isinstance(content, str) else content
    if not isinstance(raw, bytes | bytearray):
        msg = f'Download content must be bytes, bytearray, or str, not {type(content).__name__}.'
        raise TypeError(msg)
    raw_bytes = bytes(raw)

    max_bytes = glue_settings.DJANGO_GLUE_MAX_DOWNLOAD_BYTES
    if len(raw_bytes) > max_bytes:
        msg = (
            f'Download content ({len(raw_bytes)} bytes) exceeds '
            f'DJANGO_GLUE_MAX_DOWNLOAD_BYTES ({max_bytes} bytes); '
            'pass url= to stream large files instead.'
        )
        raise ValueError(msg)

    encoded = base64.b64encode(raw_bytes).decode('ascii')
    return {
        'filename': validated_filename,
        'content_type': content_type or 'application/octet-stream',
        'content_base64': encoded,
    }


class GlueDownloadResponse:
    """Return a file download effect from a ``@Glue.attr`` callable."""

    def __new__(
        cls,
        *,
        url: str | None = None,
        content: bytes | str | None = None,
        filename: str | None = None,
        content_type: str = 'application/octet-stream',
        result: Any = None,
        messages: Iterable[GlueMessage] | None = None,
    ) -> GlueResponse:
        if (url is None) == (content is None):
            msg = 'GlueDownloadResponse requires exactly one of url or content.'
            raise ValueError(msg)

        if url is not None:
            download: dict[str, Any] = {'url': _validate_download_url(url)}
            if filename is not None:
                download['filename'] = _validate_download_filename(filename)
        else:
            download = _build_inline_download(
                content=content,
                filename=filename,
                content_type=content_type,
            )

        return GlueResponse(result=result, messages=messages, download=download)


def render_html_payload(
    response: HttpResponse,
    request: HttpRequest | None = None,
) -> dict[str, Any]:
    from django_glue.glue.context import GlueContextManager

    if isinstance(response, TemplateResponse):
        response.render()

    resolved_request = request if request is not None else getattr(response, '_request', None)
    objects = (
        GlueContextManager(resolved_request).serialized_objects
        if resolved_request is not None
        else []
    )
    return {
        'html': response.content.decode(response.charset or 'utf-8'),
        'objects': objects,
    }


class GlueTemplateResponse:
    """Render a template and return it from a `@Glue.attr` method as HTML.

    On the client, calling an attribute that returns one of these resolves
    to a chainable result instead of plain JSON data:

        const result = await Glue.namespace.proxyName.some_custom_thing()
        await result.renderInnerHtml('#target')

    Mirrors `Glue.view(...).renderInnerHtml(...)`, but the template renders
    inline against the *current* request/glue context (no second URL
    dispatch): it's given `request=` explicitly so request-context template
    tags (`{% csrf_token %}`, `{{ perms.* }}`, `{% render_static_modals %}`)
    work, and any `Glue.queryset()`/`Glue.model()`/etc. calls made earlier
    in the same request -- including by the rendered template itself --
    ride along as addressed `objects`, same as `Glue.view` does, so the client
    gets live proxies for anything new the render touched.
    """

    def __new__(
        cls,
        request: HttpRequest,
        template: str,
        context: dict[str, Any] | None = None,
    ) -> GlueResponse:
        return cls.from_template_response(TemplateResponse(request, template, context or {}))

    @classmethod
    def from_template_response(cls, response: TemplateResponse) -> GlueResponse:
        payload = render_html_payload(response)
        return GlueResponse(html=payload['html'], objects=payload['objects'])
