from __future__ import annotations

import inspect
import json
from contextlib import suppress
from dataclasses import dataclass, field
from enum import StrEnum
from types import NoneType, UnionType
from typing import (
    TYPE_CHECKING,
    Any,
    Callable,
    Union,
    get_args,
    get_origin,
    get_type_hints,
)

from django_glue.serialization import GlueSerializerError, glue_serializer_registry
from django_glue.encoders import (
    GlueResponseJSONEncoder,
    is_dataclass_instance,
    iter_nested_values,
)
from django_glue.exceptions import GlueInvalidAttributeError
from django_glue.glue import address as glue_address

if TYPE_CHECKING:
    from collections.abc import Mapping

    from django_glue.access import GlueAccess
    from django_glue.serialization import GlueSerializer
    from django_glue.glue.attributes.presentation import GlueValueAttributePresentation
    from django_glue.glue.base import BaseGlue
    from django_glue.glue.file_arguments import FileArgumentSpec

_NAMESPACE_DEPTH_LIMIT = 20

_PROTOTYPE_SENSITIVE_CLIENT_NAMES = frozenset(
    {
        'constructor',
        'hasOwnProperty',
        'isPrototypeOf',
        'propertyIsEnumerable',
        'prototype',
        'toLocaleString',
        'toString',
        'valueOf',
        '__proto__',
    }
)


class GlueValueRole(StrEnum):
    RECONSTRUCTOR = 'reconstructor'
    EDITABLE_STATE = 'editable_state'
    DERIVED_OUTPUT = 'derived_output'


class GlueAttributeKind(StrEnum):
    VALUE = 'value'
    CALLABLE = 'callable'
    NAMESPACE = 'namespace'
    CHILD = 'child'


def _loaded_glue_classes_by_name() -> dict[str, type[Any]]:
    """Every loaded ``BaseGlue`` subclass by class name, so a return annotation
    imported only under ``TYPE_CHECKING`` still resolves; a name shared by two
    classes is ambiguous and left out."""
    from django_glue.glue.base import BaseGlue  # noqa: PLC0415

    classes: dict[str, type[Any]] = {}
    ambiguous: set[str] = set()
    pending: list[type[Any]] = [BaseGlue]
    while pending:
        for subclass in pending.pop().__subclasses__():
            pending.append(subclass)
            existing = classes.setdefault(subclass.__name__, subclass)
            if existing is not subclass:
                ambiguous.add(subclass.__name__)
    for name in ambiguous:
        classes.pop(name)
    return classes


def _resolve_result_annotation(
    target: Callable[..., Any] | None,
) -> tuple[Any, bool]:
    """
    A callable's resolved return annotation, and whether it is optional: an
    ``X | None`` annotation resolves to ``X``. None when there is no annotation,
    or it is a union of other types.
    """
    if target is None:
        return None, False

    target = inspect.unwrap(target)
    annotation = inspect.signature(target).return_annotation
    if annotation is inspect.Signature.empty:
        return None, False

    with suppress(NameError, TypeError):
        annotation = get_type_hints(
            target,
            globalns=getattr(target, '__globals__', None),
        ).get('return', annotation)

    if isinstance(annotation, str):
        with suppress(NameError, SyntaxError, TypeError):
            annotation = eval(  # noqa: S307
                annotation,
                dict(getattr(target, '__globals__', {})),
                _loaded_glue_classes_by_name(),
            )

    is_nullable = False
    if get_origin(annotation) in {Union, UnionType}:
        arguments = get_args(annotation)
        if len(arguments) != 2 or NoneType not in arguments:
            return None, False
        annotation = next(
            argument
            for argument in arguments
            if argument is not NoneType
        )
        is_nullable = True
    return annotation, is_nullable


def _resolve_glue_result_annotation(
    target: Callable[..., Any] | None,
) -> tuple[type[Any] | None, bool]:
    annotation, is_nullable = _resolve_result_annotation(target)

    from django_glue.glue.base import BaseGlue  # noqa: PLC0415

    if not isinstance(annotation, type) or not issubclass(annotation, BaseGlue):
        return None, False
    return annotation, is_nullable


@dataclass(frozen=True, slots=True, kw_only=True)
class GlueAttribute:
    path: str
    source_name: str
    kind: GlueAttributeKind
    required_access: GlueAccess | Callable[[BaseGlue], GlueAccess]
    value_role: GlueValueRole | None = None
    is_parameter: bool = False
    provider_type: type[Any] | None = None
    serializer: GlueSerializer | None = None
    expected_type: type[Any] | None = None
    is_nullable: bool = False
    is_declared_child: bool = False
    child_key: Callable[[Any], Any] | None = None
    allowed_arguments: tuple[str, ...] = ()
    injected_arguments: tuple[str, ...] = ()
    argument_types: Mapping[str, GlueSerializer] = field(default_factory=dict)
    file_arguments: Mapping[str, FileArgumentSpec] = field(default_factory=dict)
    render_as_html: bool = False
    skip_rerender: bool = False
    getter: Callable[[Any], Any] | None = None
    setter: Callable[[Any, Any], None] | None = None
    callable_target: Callable[[Any], Callable[..., Any]] | None = None
    presentation: GlueValueAttributePresentation | None = None

    def __post_init__(self) -> None:
        self._validate_path()
        self._validate_kind()
        self._validate_binding()

    def _validate_path(self) -> None:
        if not self.path or not self.source_name:
            msg = 'Glue attribute paths and source names cannot be empty.'
            raise ValueError(msg)
        for segment in self.path.split('.'):
            if not segment:
                msg = f'Glue attribute path {self.path!r} has an empty segment.'
                raise ValueError(msg)
            if segment.startswith('$'):
                msg = (
                    f'Glue attribute path {self.path!r} uses reserved client '
                    f'name {segment!r}.'
                )
                raise ValueError(msg)
            if segment in _PROTOTYPE_SENSITIVE_CLIENT_NAMES:
                msg = (
                    f'Glue attribute path {self.path!r} uses prototype-sensitive '
                    f'client name {segment!r}.'
                )
                raise ValueError(msg)

    def _validate_kind(self) -> None:
        if self.kind == GlueAttributeKind.VALUE and self.value_role is None:
            msg = f'Value attribute {self.path!r} requires a value role.'
            raise ValueError(msg)
        if self.kind != GlueAttributeKind.VALUE and self.value_role is not None:
            msg = f'Non-value attribute {self.path!r} cannot declare a value role.'
            raise ValueError(msg)
        if self.kind != GlueAttributeKind.VALUE and self.is_parameter:
            msg = f'Non-value attribute {self.path!r} cannot be a construction parameter.'
            raise ValueError(msg)
        if self.kind == GlueAttributeKind.NAMESPACE and self.provider_type is None:
            msg = f'Namespace attribute {self.path!r} requires a provider type.'
            raise ValueError(msg)
        if self.kind == GlueAttributeKind.CHILD and self.expected_type is None:
            msg = f'Child attribute {self.path!r} requires an expected Glue type.'
            raise ValueError(msg)
        if (
            self.expected_type is not None
            and self.kind not in {GlueAttributeKind.CALLABLE, GlueAttributeKind.CHILD}
        ):
            msg = (
                f'{self.kind.value.capitalize()} attribute {self.path!r} cannot '
                'declare a Glue result type.'
            )
            raise ValueError(msg)
        if self.expected_type is not None:
            from django_glue.glue.base import BaseGlue  # noqa: PLC0415

            if not issubclass(self.expected_type, BaseGlue):
                msg = f'Attribute {self.path!r} expected type must be a BaseGlue subclass.'
                raise ValueError(msg)
        if self.is_nullable and self.expected_type is None:
            msg = f'Attribute {self.path!r} cannot be nullable without a Glue result type.'
            raise ValueError(msg)
        if self.kind == GlueAttributeKind.CHILD and self.value_role is not None:
            msg = f'Child attribute {self.path!r} cannot declare a value role.'
            raise ValueError(msg)
        if self.kind != GlueAttributeKind.CHILD and self.child_key is not None:
            msg = f'Non-child attribute {self.path!r} cannot declare a child key.'
            raise ValueError(msg)
        if self.kind != GlueAttributeKind.CALLABLE and (
            self.allowed_arguments
            or self.injected_arguments
            or self.file_arguments
            or self.render_as_html
            or self.skip_rerender
        ):
            msg = f'Non-callable attribute {self.path!r} cannot declare callable options.'
            raise ValueError(msg)

    def _validate_binding(self) -> None:
        if self.getter is not None and self.kind in {
            GlueAttributeKind.CALLABLE,
            GlueAttributeKind.NAMESPACE,
        }:
            msg = f'{self.kind.value.capitalize()} attribute {self.path!r} cannot declare a getter.'
            raise ValueError(msg)
        if (
            self.setter is not None
            and self.value_role != GlueValueRole.EDITABLE_STATE
        ):
            msg = f'Only editable value attribute {self.path!r} can declare a setter.'
            raise ValueError(msg)
        if (
            self.callable_target is not None
            and self.kind != GlueAttributeKind.CALLABLE
        ):
            msg = f'Non-callable attribute {self.path!r} cannot declare a callable target.'
            raise ValueError(msg)

    def resolve_child_key(self, owner: Any) -> Any:
        if self.child_key is None:
            msg = f'Child attribute {self.path!r} does not declare a key.'
            raise RuntimeError(msg)
        return self.child_key(owner)

    def matches_child_key(self, owner: Any, live_address: str | None) -> bool:
        if self.child_key is None:
            return True
        return glue_address.matches_child_key(
            live_address,
            owner.address,
            self.path,
            self.child_key(owner),
        )


@dataclass(frozen=True, slots=True, kw_only=True)
class BoundGlueAttribute:
    attribute: GlueAttribute
    owner: Any
    provider: Any | None = None

    def schema(self) -> dict[str, Any]:
        if self.attribute.presentation is None:
            return {}
        return dict(self.attribute.presentation.schema())

    def computed_data(self) -> dict[str, Any]:
        if self.attribute.presentation is None:
            return {}
        return dict(self.attribute.presentation.computed_data())

    def get(self) -> Any:
        value = self._read()
        if self.attribute.kind is GlueAttributeKind.VALUE:
            self._wire_form(value)
            self._mark_derived()
        return value

    def wire_value(self) -> Any:
        """A value attribute's value as it is signed and sent."""
        wire_value = self._wire_form(self._read())
        self._mark_derived()
        return wire_value

    def _read(self) -> Any:
        if self.attribute.callable_target is not None:
            return self.attribute.callable_target(self._binding_owner())
        if self.attribute.getter is not None:
            return self.attribute.getter(self._binding_owner())
        return getattr(
            self._resolve_attribute_owner(),
            self.attribute.source_name,
        )

    def _mark_derived(self) -> None:
        if self.attribute.value_role is GlueValueRole.DERIVED_OUTPUT:
            self.owner._derived_paths.add(self.attribute.path)

    def call(self, *args: Any, **kwargs: Any) -> Any:
        if self.attribute.kind != GlueAttributeKind.CALLABLE:
            msg = f'Glue attribute {self.attribute.path!r} is not callable.'
            raise TypeError(msg)
        result = self.get()(*args, **kwargs)
        self._validate_callable_result(result)
        return result

    def _validate_callable_result(self, result: Any) -> None:
        from django_glue.glue.base import BaseGlue  # noqa: PLC0415

        expected_type = self.attribute.expected_type
        if expected_type is None:
            if isinstance(result, BaseGlue):
                msg = (
                    f'Glue callable {self.attribute.path!r} returned a Glue object '
                    'without a Glue-object return annotation.'
                )
                raise TypeError(msg)
            return

        if result is None:
            if self.attribute.is_nullable:
                return
            msg = f'Non-nullable Glue callable {self.attribute.path!r} returned None.'
            raise TypeError(msg)

        if not isinstance(result, expected_type):
            msg = (
                f'Glue callable {self.attribute.path!r} must return an unbound '
                f'{expected_type.__qualname__}, not {type(result).__qualname__}.'
            )
            raise TypeError(msg)
        if result.is_bound:
            msg = f'Glue callable {self.attribute.path!r} returned a bound Glue object.'
            raise ValueError(msg)

    def resolve_child(self) -> BaseGlue | None:
        if self.attribute.kind != GlueAttributeKind.CHILD:
            msg = f'Glue attribute {self.attribute.path!r} is not a child slot.'
            raise TypeError(msg)

        from django_glue.glue.base import BaseGlue  # noqa: PLC0415

        glue_object = self.get()
        if glue_object is None:
            if self.attribute.is_nullable:
                return None
            msg = f'Non-nullable Glue child {self.attribute.path!r} returned None.'
            raise TypeError(msg)

        expected_type = self.attribute.expected_type
        if expected_type is None or not isinstance(glue_object, expected_type):
            expected_name = (
                expected_type.__qualname__
                if expected_type is not None
                else BaseGlue.__qualname__
            )
            msg = (
                f'Glue child {self.attribute.path!r} must return an unbound '
                f'{expected_name}, not {type(glue_object).__qualname__}.'
            )
            raise TypeError(msg)
        if glue_object.is_bound:
            msg = f'Glue child {self.attribute.path!r} returned a bound Glue object.'
            raise ValueError(msg)
        return glue_object

    def apply_update(self, value: Any) -> None:
        if self.attribute.value_role != GlueValueRole.EDITABLE_STATE:
            msg = f'Glue attribute {self.attribute.path!r} does not accept client updates.'
            raise TypeError(msg)
        if self.attribute.setter is not None:
            self.attribute.setter(
                self._binding_owner(),
                value,
            )
            return
        setattr(
            self._resolve_attribute_owner(),
            self.attribute.source_name,
            value,
        )

    def coerce_update(self, value: Any) -> Any:
        return self._serializer().load(value)

    def decode_retained(self, value: Any) -> Any:
        return self._serializer().restore(value)

    def _serializer(self) -> GlueSerializer:
        """The declared serializer, or for an undeclared attribute that of the value it holds."""
        if self.attribute.serializer is not None:
            return self.attribute.serializer
        current = self._read()
        return glue_serializer_registry.resolve(type(current) if current is not None else None)

    def _resolve_attribute_owner(self) -> Any:
        attribute_owner = self._binding_owner()
        for segment in self.attribute.path.split('.')[:-1]:
            attribute_owner = getattr(attribute_owner, segment)
        return attribute_owner

    def _binding_owner(self) -> Any:
        return self.provider if self.provider is not None else self.owner

    def _dump_via_serializer(self, value: Any, *, cause: Exception | None = None) -> Any:
        try:
            return self._serializer().dump(value)
        except GlueSerializerError as error:
            owner_type = type(self._binding_owner())
            value_type = type(value)
            raise GlueInvalidAttributeError(
                attribute=self.attribute.path,
                owner=f'{owner_type.__module__}.{owner_type.__qualname__}',
                value_type=f'{value_type.__module__}.{value_type.__qualname__}',
            ) from (cause if cause is not None else error)

    def _wire_form(self, value: Any) -> Any:
        """
        A value attribute's value as it is signed and sent: itself when the wire
        encoder can already write it, otherwise as its serializer dumps it.
        Dataclass attributes always normalize to plain JSON data so retained
        snapshots and computed values never hold raw dataclass instances.
        """
        from django_glue.glue.base import BaseGlue  # noqa: PLC0415
        from django_glue.message import GlueMessage  # noqa: PLC0415
        from django_glue.response import GlueResponse  # noqa: PLC0415

        contains_dataclass = False
        for _path, item in iter_nested_values(value):
            if isinstance(item, BaseGlue):
                msg = (
                    f'Glue value attribute {self.attribute.path!r} returned a Glue '
                    'object outside an addressed child declaration.'
                )
                raise TypeError(msg)
            if isinstance(item, GlueResponse | GlueMessage):
                msg = (
                    f'Internal Glue object {type(item).__name__} is not serializable '
                    'as an ordinary Glue value.'
                )
                raise TypeError(msg)
            if is_dataclass_instance(item):
                contains_dataclass = True

        if contains_dataclass:
            if self.attribute.serializer is not None:
                dumped = self._dump_via_serializer(value)
                json.dumps(dumped, cls=GlueResponseJSONEncoder)
                return dumped
            try:
                encoded = json.dumps(value, cls=GlueResponseJSONEncoder)
            except TypeError as error:
                dumped = self._dump_via_serializer(value, cause=error)
                json.dumps(dumped, cls=GlueResponseJSONEncoder)
                return dumped
            return json.loads(encoded)

        try:
            json.dumps(value, cls=GlueResponseJSONEncoder)
        except TypeError as error:
            return self._dump_via_serializer(value, cause=error)
        return value

    @classmethod
    def _contains_type(
        cls,
        value: Any,
        expected_type: type[Any],
        visited: set[int] | None = None,
    ) -> bool:
        return any(
            isinstance(item, expected_type)
            for _path, item in iter_nested_values(value, visited=visited)
        )
