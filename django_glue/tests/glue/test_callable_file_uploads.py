from __future__ import annotations

import collections.abc
import json
from typing import TYPE_CHECKING, Annotated, Any, Optional, Sequence

import pytest
from django.core.files.uploadedfile import SimpleUploadedFile, UploadedFile

from django_glue import Glue
from django_glue.access import GlueAccess
from django_glue.glue.attributes.attribute import (
    GlueAttribute,
    GlueAttributeKind,
    GlueValueRole,
)
from django_glue.glue.base import BaseGlue
from django_glue.glue.components import Component
from django_glue.glue.file_arguments import (
    CALL_KWARGS_FILE_PREFIX,
    FileArgumentSpec,
    contains_uploaded_file_type,
    resolve_file_argument_spec,
)
from django_glue.resolver.attribute_call.resolver import GlueAttributeCallResolver
from django_glue.tests.conftest import MockSession

if TYPE_CHECKING:
    from django.test import RequestFactory

    from django_glue.glue.policy import GluePolicy


class FileUploadGlue(BaseGlue):
    namespace = 'fileUploadProbe'

    def __init__(self) -> None:
        super().__init__(access=GlueAccess.CHANGE)

    @Glue.attr
    def upload_one(self, file: UploadedFile, folder: str = 'root') -> dict[str, Any]:
        return {
            'folder': folder,
            'name': file.name,
            'size': file.size,
        }

    @Glue.attr
    def upload_optional(self, file: UploadedFile | None = None) -> str | None:
        return file.name if file is not None else None

    @Glue.attr
    def upload_many(self, files: list[UploadedFile]) -> list[str]:
        return [item.name for item in files]

    @Glue.attr
    def upload_sequence(self, files: Sequence[UploadedFile]) -> list[str]:
        return [item.name for item in files]

    @Glue.attr
    def upload_tuple(self, files: tuple[UploadedFile, ...]) -> list[str]:
        return [item.name for item in files]

    @Glue.attr
    def upload_annotated(self, file: Annotated[UploadedFile, 'doc']) -> str:
        return file.name

    @classmethod
    def _reconstruct_from_policy(cls, policy: GluePolicy) -> FileUploadGlue:
        _ = policy
        return cls()


class FileUploadComponent(Component):
    template = 'glue_template_test.html'

    @Glue.attr(skip_rerender=True)
    def upload_single(self, file: UploadedFile, label: str = 'default') -> dict[str, Any]:
        return {
            'label': label,
            'name': file.name,
            'content': file.read().decode('utf-8'),
        }

    @Glue.attr(skip_rerender=True)
    def upload_optional(self, file: UploadedFile | None = None) -> str | None:
        return file.name if file is not None else None

    @Glue.attr(skip_rerender=True)
    def upload_many(self, files: list[UploadedFile]) -> list[str]:
        return [item.name for item in files]

    @Glue.attr(skip_rerender=True)
    def upload_many_optional(self, files: list[UploadedFile] | None = None) -> list[str] | None:
        return [item.name for item in files] if files is not None else None

    @Glue.attr(skip_rerender=True)
    def upload_many_default(self, files: list[UploadedFile] = ()) -> list[str]:  # type: ignore[assignment]
        return [item.name for item in files]

    @Glue.attr(skip_rerender=True)
    def upload_tuple(self, files: tuple[UploadedFile, ...]) -> dict[str, Any]:
        return {'type': type(files).__name__, 'names': [item.name for item in files]}

    @Glue.attr
    def upload_and_rerender(self, file: UploadedFile) -> str:
        return file.name


# ---------------------------------------------------------------------------
# Unit tests: file_arguments helpers, GlueAttribute, GlueAttributeCollector
# ---------------------------------------------------------------------------


def test_call_kwargs_file_prefix_constant() -> None:
    assert CALL_KWARGS_FILE_PREFIX == 'call_kwargs.'


@pytest.mark.parametrize(
    ('annotation', 'expected'),
    [
        (UploadedFile, FileArgumentSpec(is_list=False, is_nullable=False)),
        (SimpleUploadedFile, FileArgumentSpec(is_list=False, is_nullable=False)),
        (UploadedFile | None, FileArgumentSpec(is_list=False, is_nullable=True)),
        (Optional[UploadedFile], FileArgumentSpec(is_list=False, is_nullable=True)),  # noqa: UP045
        (Annotated[UploadedFile, 'meta'], FileArgumentSpec(is_list=False, is_nullable=False)),
        (Annotated[UploadedFile | None, 'meta'], FileArgumentSpec(is_list=False, is_nullable=True)),
        (Annotated[UploadedFile, 'meta'] | None, FileArgumentSpec(is_list=False, is_nullable=True)),
        (list[UploadedFile], FileArgumentSpec(is_list=True, is_nullable=False, container_type=list)),
        (Sequence[UploadedFile], FileArgumentSpec(is_list=True, is_nullable=False, container_type=list)),
        (collections.abc.Sequence[UploadedFile], FileArgumentSpec(is_list=True, is_nullable=False, container_type=list)),
        (tuple[UploadedFile, ...], FileArgumentSpec(is_list=True, is_nullable=False, container_type=tuple)),
        (list[UploadedFile] | None, FileArgumentSpec(is_list=True, is_nullable=True, container_type=list)),
        (Optional[Sequence[UploadedFile]], FileArgumentSpec(is_list=True, is_nullable=True, container_type=list)),  # noqa: UP045
        (tuple[UploadedFile, ...] | None, FileArgumentSpec(is_list=True, is_nullable=True, container_type=tuple)),
        (list[Annotated[UploadedFile, 'item']], FileArgumentSpec(is_list=True, is_nullable=False, container_type=list)),
    ],
)
def test_resolve_file_argument_spec_recognizes_supported_annotations(
    annotation: Any,
    expected: FileArgumentSpec,
) -> None:
    assert resolve_file_argument_spec(annotation) == expected


@pytest.mark.parametrize(
    'annotation',
    [
        int,
        str,
        list[str],
        tuple[UploadedFile],
        tuple[UploadedFile, UploadedFile],
        tuple[UploadedFile, str],
        dict[str, UploadedFile],
        UploadedFile | str,
        None,
        Any,
    ],
)
def test_resolve_file_argument_spec_returns_none_for_other_annotations(
    annotation: Any,
) -> None:
    assert resolve_file_argument_spec(annotation) is None


@pytest.mark.parametrize(
    ('annotation', 'expected'),
    [
        (UploadedFile, True),
        (SimpleUploadedFile, True),
        (UploadedFile | None, True),
        (Annotated[UploadedFile, 'x'], True),
        (list[UploadedFile], True),
        (tuple[UploadedFile, ...], True),
        (Sequence[UploadedFile], True),
        (dict[str, UploadedFile], True),
        (int, False),
        (str, False),
        (list[str], False),
        (dict[str, int], False),
        (None, False),
    ],
)
def test_contains_uploaded_file_type_walks_nested_types(
    annotation: Any,
    expected: bool,
) -> None:
    assert contains_uploaded_file_type(annotation) is expected


def test_glue_attribute_rejects_file_arguments_on_non_callable() -> None:
    with pytest.raises(ValueError, match='callable options'):
        GlueAttribute(
            path='upload',
            source_name='upload',
            kind=GlueAttributeKind.VALUE,
            required_access=GlueAccess.CHANGE,
            value_role=GlueValueRole.EDITABLE_STATE,
            file_arguments={'file': FileArgumentSpec(is_list=False, is_nullable=False)},
        )


def test_collector_rejects_uploaded_file_on_value_attribute() -> None:
    class ValueFileGlue(BaseGlue):
        namespace = 'valueFileProbe'

        upload: UploadedFile = Glue.attr(None, editable=True)  # type: ignore[assignment]

        @classmethod
        def _reconstruct_from_policy(cls, policy: GluePolicy) -> ValueFileGlue:
            _ = policy
            return cls(access=GlueAccess.CHANGE)

    with pytest.raises(TypeError, match='cannot use UploadedFile; use it as a callable argument'):
        _ = ValueFileGlue(access=GlueAccess.CHANGE)._attribute_registry


def test_collector_populates_file_arguments_and_excludes_from_argument_types() -> None:
    registry = FileUploadGlue()._attribute_registry

    one_attr = registry.get('upload_one')
    assert one_attr is not None
    assert one_attr.allowed_arguments == ('file', 'folder')
    assert one_attr.file_arguments == {
        'file': FileArgumentSpec(is_list=False, is_nullable=False),
    }
    assert 'file' not in one_attr.argument_types
    assert 'folder' in one_attr.argument_types

    opt_attr = registry.get('upload_optional')
    assert opt_attr is not None
    assert opt_attr.file_arguments == {
        'file': FileArgumentSpec(is_list=False, is_nullable=True),
    }

    for name, container_type in (
        ('upload_many', list),
        ('upload_sequence', list),
        ('upload_tuple', tuple),
    ):
        attr = registry.get(name)
        assert attr is not None
        assert attr.file_arguments == {
            'files': FileArgumentSpec(is_list=True, is_nullable=False, container_type=container_type),
        }
        assert 'files' not in attr.argument_types

    annotated_attr = registry.get('upload_annotated')
    assert annotated_attr is not None
    assert annotated_attr.file_arguments == {
        'file': FileArgumentSpec(is_list=False, is_nullable=False),
    }


def test_collector_rejects_unsupported_uploaded_file_callable_annotation() -> None:
    class UnsupportedFileArgGlue(BaseGlue):
        namespace = 'unsupportedFileArg'

        @Glue.attr
        def bad_mapping(self, files: dict[str, UploadedFile]) -> None:
            _ = files

        @classmethod
        def _reconstruct_from_policy(cls, policy: GluePolicy) -> UnsupportedFileArgGlue:
            _ = policy
            return cls(access=GlueAccess.VIEW)

    with pytest.raises(TypeError, match="'bad_mapping' cannot serialize argument 'files'"):
        _ = UnsupportedFileArgGlue(access=GlueAccess.VIEW)._attribute_registry


# ---------------------------------------------------------------------------
# End-to-end resolver tests (wired in Wave B)
# ---------------------------------------------------------------------------


def _post_call(
    request_factory: RequestFactory,
    component: Component,
    attribute: str,
    *,
    kwargs: dict[str, Any] | None = None,
    files: dict[str, Any] | None = None,
) -> dict[str, Any]:
    data: dict[str, Any] = {
        'objects': json.dumps([
            {
                'address': component.address,
                'policy_token': component.policy.token,
                'call': {'attribute': attribute, 'kwargs': kwargs or {}},
            },
        ]),
    }
    if files:
        data.update(files)
    request = request_factory.post('/__dg__/callable_attribute/', data=data)
    request.session = MockSession()
    response = GlueAttributeCallResolver.as_view()(request)
    return json.loads(response.content)['objects'][0]


def test_resolver_binds_single_uploaded_file_callable_argument(
    request_factory: RequestFactory,
    mock_request: Any,
) -> None:
    component = Glue.object(mock_request, FileUploadComponent(access=GlueAccess.CHANGE))
    upload = SimpleUploadedFile('notes.txt', b'hello glue', content_type='text/plain')

    entry = _post_call(
        request_factory,
        component,
        'upload_single',
        kwargs={'label': 'docs'},
        files={f'{CALL_KWARGS_FILE_PREFIX}file': upload},
    )

    assert entry['result'] == {
        'label': 'docs',
        'name': 'notes.txt',
        'content': 'hello glue',
    }


def test_resolver_binds_multiple_uploaded_files_callable_argument(
    request_factory: RequestFactory,
    mock_request: Any,
) -> None:
    component = Glue.object(mock_request, FileUploadComponent(access=GlueAccess.CHANGE))
    first = SimpleUploadedFile('a.txt', b'1', content_type='text/plain')
    second = SimpleUploadedFile('b.txt', b'2', content_type='text/plain')

    entry = _post_call(
        request_factory,
        component,
        'upload_many',
        files={f'{CALL_KWARGS_FILE_PREFIX}files': [first, second]},
    )

    assert entry['result'] == ['a.txt', 'b.txt']


def test_resolver_handles_optional_and_missing_required_file_arguments(
    request_factory: RequestFactory,
    mock_request: Any,
) -> None:
    component = Glue.object(mock_request, FileUploadComponent(access=GlueAccess.CHANGE))

    optional_entry = _post_call(request_factory, component, 'upload_optional')
    assert optional_entry['result'] is None

    optional_list_entry = _post_call(request_factory, component, 'upload_many_optional')
    assert optional_list_entry['result'] is None

    missing_required_entry = _post_call(request_factory, component, 'upload_single')
    assert missing_required_entry['error']['code'] == 'invalid_kwargs'
    assert missing_required_entry['error']['details'] == {
        'attribute': 'upload_single',
        'argument': 'file',
    }


def test_resolver_rerenders_component_after_uploaded_file_callable(
    request_factory: RequestFactory,
    mock_request: Any,
) -> None:
    component = Glue.object(mock_request, FileUploadComponent(access=GlueAccess.CHANGE))
    upload = SimpleUploadedFile('rerender.txt', b'abc', content_type='text/plain')

    entry = _post_call(
        request_factory,
        component,
        'upload_and_rerender',
        files={f'{CALL_KWARGS_FILE_PREFIX}file': upload},
    )

    assert entry['result'] == 'rerender.txt'
    assert 'html' in entry


def test_resolver_binds_tuple_uploaded_files_as_tuple_and_rejects_null_non_nullable_list(
    request_factory: RequestFactory,
    mock_request: Any,
) -> None:
    component = Glue.object(mock_request, FileUploadComponent(access=GlueAccess.CHANGE))
    first = SimpleUploadedFile('t1.txt', b'1', content_type='text/plain')
    second = SimpleUploadedFile('t2.txt', b'2', content_type='text/plain')

    tuple_entry = _post_call(
        request_factory,
        component,
        'upload_tuple',
        files={f'{CALL_KWARGS_FILE_PREFIX}files': [first, second]},
    )
    assert tuple_entry['result'] == {'type': 'tuple', 'names': ['t1.txt', 't2.txt']}

    null_entry = _post_call(
        request_factory,
        component,
        'upload_many_default',
        kwargs={'files': None},
    )
    assert null_entry['error']['code'] == 'invalid_kwargs'
    assert null_entry['error']['message'] == 'File argument cannot be null.'


def test_resolver_accepts_empty_list_for_sequence_and_rejects_invalid_values(
    request_factory: RequestFactory,
    mock_request: Any,
) -> None:
    component = Glue.object(mock_request, FileUploadComponent(access=GlueAccess.CHANGE))

    empty_list_entry = _post_call(
        request_factory,
        component,
        'upload_many',
        kwargs={'files': []},
    )
    assert empty_list_entry['result'] == []

    empty_tuple_entry = _post_call(
        request_factory,
        component,
        'upload_tuple',
        kwargs={'files': []},
    )
    assert empty_tuple_entry['result'] == {'type': 'tuple', 'names': []}

    non_empty_json_entry = _post_call(
        request_factory,
        component,
        'upload_many',
        kwargs={'files': ['not-a-file']},
    )
    assert non_empty_json_entry['error']['code'] == 'invalid_kwargs'
    assert non_empty_json_entry['error']['message'] == 'File argument must be uploaded as multipart file data.'

    single_empty_entry = _post_call(
        request_factory,
        component,
        'upload_single',
        kwargs={'file': []},
    )
    assert single_empty_entry['error']['code'] == 'invalid_kwargs'
    assert single_empty_entry['error']['message'] == 'File argument must be uploaded as multipart file data.'


def test_collector_rejects_fixed_tuple_uploaded_file_annotation() -> None:
    class FixedTupleFileGlue(BaseGlue):
        namespace = 'fixedTupleFileProbe'

        @Glue.attr
        def bad_fixed_tuple(self, files: tuple[UploadedFile]) -> None:
            _ = files

        @classmethod
        def _reconstruct_from_policy(cls, policy: GluePolicy) -> FixedTupleFileGlue:
            _ = policy
            return cls(access=GlueAccess.VIEW)

    with pytest.raises(TypeError, match="'bad_fixed_tuple' cannot serialize argument 'files'"):
        _ = FixedTupleFileGlue(access=GlueAccess.VIEW)._attribute_registry
