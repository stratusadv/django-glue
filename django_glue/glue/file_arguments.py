from __future__ import annotations

import collections.abc
from dataclasses import dataclass
from types import NoneType, UnionType
from typing import Annotated, Any, Mapping, Sequence, Union, get_args, get_origin

from django.core.files.uploadedfile import UploadedFile

from django_glue.exceptions import GlueRequestError, GlueRequestErrorCode

CALL_KWARGS_FILE_PREFIX = 'call_kwargs.'

_LIST_ORIGINS = frozenset({list, collections.abc.Sequence, Sequence})
_CONTAINER_ORIGINS = frozenset({
    Union,
    UnionType,
    list,
    tuple,
    collections.abc.Sequence,
    Sequence,
    dict,
    collections.abc.Mapping,
})


@dataclass(frozen=True, slots=True, kw_only=True)
class FileArgumentSpec:
    """Metadata and binding helper for a callable parameter bound from uploaded files."""

    is_list: bool
    is_nullable: bool
    container_type: type[list[Any]] | type[tuple[Any, ...]] | None = None

    def bind(
        self,
        *,
        attribute_path: str,
        argument_name: str,
        supplied: Mapping[str, Any],
        files: Sequence[Any],
        has_default: bool,
    ) -> tuple[bool, Any]:
        """Resolve one callable file argument from JSON ``supplied`` and multipart ``files``.

        Returns ``(should_pass, value)``; ``(False, None)`` omits the argument so the
        target callable's default value takes effect.
        """
        if argument_name in supplied:
            if supplied[argument_name] is None:
                if self.is_nullable:
                    return True, None
                raise GlueRequestError(
                    code=GlueRequestErrorCode.INVALID_KWARGS,
                    message='File argument cannot be null.',
                    details={'attribute': attribute_path, 'argument': argument_name},
                )
            if self.is_list and supplied[argument_name] == [] and not files:
                value: Any = () if self.container_type is tuple else []
                return True, value
            raise GlueRequestError(
                code=GlueRequestErrorCode.INVALID_KWARGS,
                message='File argument must be uploaded as multipart file data.',
                details={'attribute': attribute_path, 'argument': argument_name},
            )

        if files:
            if self.is_list:
                value: Any = tuple(files) if self.container_type is tuple else list(files)
                return True, value
            if len(files) > 1:
                raise GlueRequestError(
                    code=GlueRequestErrorCode.INVALID_KWARGS,
                    message='File argument accepts a single file.',
                    details={'attribute': attribute_path, 'argument': argument_name},
                )
            return True, files[0]

        if has_default:
            return False, None
        if self.is_nullable:
            return True, None
        raise GlueRequestError(
            code=GlueRequestErrorCode.INVALID_KWARGS,
            message='A required argument is missing.',
            details={'attribute': attribute_path, 'argument': argument_name},
        )


def _unwrap_annotated(annotation: Any) -> Any:
    while get_origin(annotation) is Annotated:
        args = get_args(annotation)
        if not args:
            break
        annotation = args[0]
    return annotation


def _unwrap_optional(annotation: Any) -> tuple[Any, bool]:
    annotation = _unwrap_annotated(annotation)
    if get_origin(annotation) in {Union, UnionType}:
        args = get_args(annotation)
        if len(args) == 2 and NoneType in args:
            inner = next(arg for arg in args if arg is not NoneType)
            return _unwrap_annotated(inner), True
    return annotation, False


def _is_uploaded_file_type(annotation: Any) -> bool:
    return isinstance(annotation, type) and issubclass(annotation, UploadedFile)


def resolve_file_argument_spec(annotation: Any) -> FileArgumentSpec | None:
    """Resolve an ``UploadedFile`` (or sequence / variadic tuple / optional variant) annotation."""
    inner, is_nullable = _unwrap_optional(annotation)
    if _is_uploaded_file_type(inner):
        return FileArgumentSpec(is_list=False, is_nullable=is_nullable)

    origin = get_origin(inner)
    args = get_args(inner)
    if origin is tuple:
        if len(args) == 2 and args[1] is Ellipsis and _is_uploaded_file_type(_unwrap_annotated(args[0])):
            return FileArgumentSpec(is_list=True, is_nullable=is_nullable, container_type=tuple)
        return None

    if origin not in _LIST_ORIGINS or len(args) != 1:
        return None

    element_type = _unwrap_annotated(args[0])
    if _is_uploaded_file_type(element_type):
        return FileArgumentSpec(is_list=True, is_nullable=is_nullable, container_type=list)
    return None


def contains_uploaded_file_type(annotation: Any) -> bool:
    """Return True if ``annotation`` contains a Django ``UploadedFile`` anywhere."""
    if _is_uploaded_file_type(annotation):
        return True

    origin = get_origin(annotation)
    if origin is Annotated:
        args = get_args(annotation)
        return bool(args) and contains_uploaded_file_type(args[0])

    if origin in _CONTAINER_ORIGINS:
        return any(contains_uploaded_file_type(arg) for arg in get_args(annotation))

    return False
