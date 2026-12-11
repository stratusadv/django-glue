from __future__ import annotations

import inspect
import json
from abc import ABC, abstractmethod
from dataclasses import replace
from functools import cached_property
from typing import TYPE_CHECKING, Any, Callable, Self

from django.core.exceptions import PermissionDenied
from django.http import HttpRequest
from django.http.response import HttpResponseBase

from django_glue.access import GlueAccess
from django_glue.conf import settings as glue_settings
from django_glue.constants import DJANGO_GLUE_ORIGIN_REQUEST_ATTR_KEY
from django_glue.serialization import GlueSerializerError
from django_glue.encoders import GlueResponseJSONEncoder
from django_glue.exceptions import (
    GlueAccessError,
    GlueAuthorizationError,
    GlueCalledNonCallableAttributeError,
    GlueComponentRegistrationError,
    GlueMissingAttributeError,
    GlueRequestError,
    GlueRequestErrorCode,
)
from django_glue.glue import address
from django_glue.glue.attributes.collector import GlueAttributeCollector
from django_glue.glue.attributes.attribute import GlueAttributeKind, GlueValueRole
from django_glue.glue.attributes.registry import GlueAttributeRegistry
from django_glue.glue.children import GlueChildBinder
from django_glue.glue.context import GlueObjectEntry
from django_glue.glue.event import declared_events
from django_glue.glue.file_arguments import CALL_KWARGS_FILE_PREFIX
from django_glue.glue.operation import GlueOperation, GlueOperationKind
from django_glue.glue.policy import GluePolicy
from django_glue.response import GlueResponse

if TYPE_CHECKING:
    from collections.abc import Iterable, Mapping

    from django.utils.datastructures import MultiValueDict

    from django_glue.glue.attributes.attribute import (
        BoundGlueAttribute,
        GlueAttribute,
    )
    from django_glue.glue.attributes.presentation import GlueValueAttributePresentation
    from django_glue.glue.children import BoundGlueChild
    from django_glue.message import GlueMessage
    from django_glue.resolver.attribute_call.context import AttributeCallRequestContext


class BaseGlue(ABC):
    """Native Glue runtime object that can serialize and handle attribute requests."""

    namespace: str

    def __init__(
        self,
        *,
        name: str | None = None,
        access: GlueAccess,
    ) -> None:
        self.name = name or self.namespace
        self.access = access
        self.request: HttpRequest | None = None
        self._address: str | None = None
        self._derived_paths: set[str] = set()
        self._disposed = False
        self._pending_events: list[dict[str, Any]] = []
        self._pending_messages: list[GlueMessage] = []
        self._replaced_children: set[str] = set()
        self._uploaded_files: MultiValueDict[str, Any] | None = None

    @property
    def _request_files(self) -> MultiValueDict[str, Any] | None:
        """Uploaded files scoped to this object, falling back to ``request.FILES``."""
        if self._uploaded_files is not None:
            return self._uploaded_files
        if self.request is not None:
            return self.request.FILES
        return None

    @property
    def is_bound(self) -> bool:
        """True if this glue object is bound to a request context."""
        return self.request is not None

    def dispose(self) -> None:
        """Mark this object as authoritatively removed (state-model.md §6).

        The response to the current attribute call carries ``effects.dispose``
        for this address, and the client tears the proxy tree down.
        """
        self._disposed = True

    @cached_property
    def policy(self) -> GluePolicy:
        """Signed client-held policy for this request-bound Glue object."""
        if not self.is_bound:
            msg = (
                f"Cannot generate policy for unbound GlueObject '{self.name}'. "
                'Bind to a request first.'
            )
            raise RuntimeError(msg)

        return GluePolicy.from_glue_object(glue_object=self)

    @property
    def address(self) -> str:
        """The stable, opaque wire address for this object (state-model.md §10).

        Assigned at introduction or by the introducing owner's child binder. It is
        never derived from parameter values, so a parameter transition (e.g. a
        ``target_pk`` that advances after a save) does not rewrite it.
        """
        if self._address is None:
            self._address = self._derive_address()
        return self._address

    def _derive_address(self) -> str:
        return address.top_level(self.name, self.namespace)

    @property
    def entry(self) -> GlueObjectEntry:
        """A complete first snapshot (state-model.md §10 "Page load")."""
        return GlueObjectEntry(
            address=self.address,
            policy_token=self.policy.token,
            static_data=self.get_static_data(),
            computed_data=self.get_computed_data(include_all=True),
        )

    def _serialized_child_entries(self) -> list[dict[str, Any]]:
        serialized: list[dict[str, Any]] = []
        seen: set[str] = set()

        def add_children(owner: BaseGlue) -> None:
            for child in owner._bound_children:
                if child.glue_object is None or child.address in seen:
                    continue

                seen.add(child.address)
                child.glue_object._address = child.address
                serialized.append(child.glue_object.entry.model_dump())
                add_children(child.glue_object)

        add_children(self)
        return serialized

    @cached_property
    def _attribute_registry(self) -> GlueAttributeRegistry:
        attributes, attribute_providers = self._collect_attributes()
        return GlueAttributeRegistry(
            attributes,
            attribute_providers=attribute_providers,
        )

    def _collect_attributes(
        self,
    ) -> tuple[tuple[GlueAttribute, ...], dict[str, Any]]:
        provider_attributes, provider_bindings = GlueAttributeCollector.collect_from_providers(
            self.get_attribute_providers()
        )
        extra_attributes, extra_bindings = GlueAttributeCollector.collect_extra_attributes(
            self.get_extra_attributes()
        )
        presentations = self.get_value_attribute_presentations()
        attributes = (
            GlueAttributeCollector.collect(type(self))
            + provider_attributes
            + extra_attributes
        )
        return (
            tuple(
                replace(
                    attribute,
                    presentation=presentations.get(attribute.path)
                    or self._presentation_from_serializer(attribute),
                )
                if attribute.kind == GlueAttributeKind.VALUE
                else attribute
                for attribute in attributes
            ),
            provider_bindings | extra_bindings,
        )

    def _presentation_from_serializer(
        self,
        attribute: GlueAttribute,
    ) -> GlueValueAttributePresentation | None:
        """The presentation a value attribute's own serializer gives of it, if it gives one."""
        if attribute.serializer is None:
            return None
        path = attribute.path
        return attribute.serializer.presentation(
            read=lambda: self._bound_attributes[path].get(),
            editable=attribute.value_role is GlueValueRole.EDITABLE_STATE,
        )

    @cached_property
    def _bound_attributes(self) -> dict[str, BoundGlueAttribute]:
        return {
            bound.attribute.path: bound
            for bound in self._attribute_registry.bind(self)
        }

    @cached_property
    def _bound_children(self) -> tuple[BoundGlueChild, ...]:
        return self._bind_children()

    @property
    def children(self) -> dict[str, str]:
        """Shallow signed map from canonical child paths to addresses (state-model.md §10).

        Carries no child policy or state; the child is an independently addressed,
        independently introduced object.
        """
        return {child.path: child.address for child in self._bound_children}

    def get_extra_attributes(
        self,
    ) -> Iterable[tuple[Any, Mapping[str, Any]]]:
        return ()

    def get_value_attribute_presentations(self) -> Mapping[str, GlueValueAttributePresentation]:
        return {}

    def _bind_children(
        self,
        *,
        live_children: Mapping[str, str] | None = None,
        reintroduce: Iterable[str] = (),
    ) -> tuple[BoundGlueChild, ...]:
        return GlueChildBinder(
            self,
            self._attribute_registry,
        ).bind(
            live_children=live_children,
            reintroduce=reintroduce,
            replaced=self._replaced_children,
        )

    def replace_child(self, path: str) -> None:
        """Mark a declared ``@Glue.child`` slot to be rebound at a fresh address after this call."""
        bound = self._bound_attributes.get(path)
        if bound is None or bound.attribute.kind is not GlueAttributeKind.CHILD:
            msg = f'{path!r} is not a declared child slot on {self.name}.'
            raise ValueError(msg)
        self._replaced_children.add(path)

    @property
    def attributes(self) -> dict[str, BoundGlueAttribute]:
        return self._bound_attributes

    @property
    def attribute_providers(self) -> Iterable[Any]:
        """Objects whose @Attribute-decorated attributes are exposed through this GlueObject."""
        return self.get_attribute_providers()

    def get_attribute_providers(self) -> Iterable[Any]:
        return ()

    @classmethod
    def event_declaring_classes(cls, policy: GluePolicy) -> tuple[type, ...]:
        """
        The classes that declare the events an object rebuilt from ``policy``
        can emit, the Glue class it is rebuilt as first, without rebuilding it
        (ADR 039). They are the classes of the object and its attribute
        providers, which a subclass with providers names from its identity.
        """
        _ = policy
        return (cls,)

    @classmethod
    def reacting_events(
        cls,
        policy: GluePolicy,
        source_policy: GluePolicy,
        identities: Iterable[str],
    ) -> list[str]:
        """
        The events among ``identities``, emitted by the object signed as
        ``source_policy``, that an object rebuilt from ``policy`` reacts to,
        without rebuilding it (ADR 044). An object that reacts to none answers
        an empty list; a class that reacts to events says which.
        """
        _ = policy, source_policy, identities
        return []

    def is_authorized(
        self,
        request: HttpRequest,
        operation: GlueOperation,
    ) -> bool:
        _ = request, operation
        return True

    def _authorize(self, request: HttpRequest, operation: GlueOperation) -> None:
        """
        Raise ``GlueAuthorizationError`` unless ``is_authorized()`` answers
        ``True``. A view decorator on ``is_authorized()`` answers a denial with
        a response or by raising ``PermissionDenied`` (ADR 033); the error
        keeps the response.
        """
        try:
            answer = self.is_authorized(request, operation)
        except PermissionDenied as error:
            raise GlueAuthorizationError(object_name=self.name, operation=operation) from error
        if answer is True:
            return
        if answer is False:
            raise GlueAuthorizationError(object_name=self.name, operation=operation)
        if isinstance(answer, HttpResponseBase):
            raise GlueAuthorizationError(
                object_name=self.name,
                operation=operation,
                response=answer,
            )
        msg = (
            f'{type(self).__name__}.is_authorized() must return True or False, '
            f'not {type(answer).__name__}.'
        )
        raise TypeError(msg)

    def cap_access(self, ceiling: GlueAccess) -> None:
        """Lower this object's access to ``ceiling`` when it exceeds it
        (state-model.md §10: an introduced capability cannot exceed the
        caller's)."""
        if not ceiling.has_access(self.access):
            self.access = ceiling

    def introduce(self, request: HttpRequest) -> None:
        operation = GlueOperation(
            kind=GlueOperationKind.INTRODUCE,
            attribute=None,
            required_access=self.access,
        )
        self._authorize(request, operation)
        self.request = request

    def _require_authorization(self, operation: GlueOperation) -> None:
        if self.request is None:
            msg = f"Cannot authorize unbound Glue object '{self.name}'."
            raise RuntimeError(msg)

        self._authorize(self.request, operation)

    def _resolve_required_access(
        self,
        required_access: GlueAccess | Callable[[BaseGlue], GlueAccess],
    ) -> GlueAccess:
        """Resolve a declared required access against this glue object.

        A declaration may be a plain ``GlueAccess`` or a callable receiving
        the reconstructed glue object, so the required access can be chosen
        from the signed target identity (state-model.md §3) rather than from
        client input.
        """
        if callable(required_access):
            return required_access(self)
        return required_access

    @property
    def identity(self) -> dict[str, Any]:
        """Object-specific target identity for the policy. Families that
        reconstruct from configuration (model class, target PK, encoded
        query) override ``get_identity()``."""
        return self.get_identity()

    def get_identity(self) -> dict[str, Any]:
        return {}

    def get_capability(self) -> dict[str, Any]:
        return {
            'callables': {
                attribute.path: {'allowed_arguments': attribute.allowed_arguments}
                for attribute in self._attribute_registry
                if attribute.kind == GlueAttributeKind.CALLABLE
            },
        }

    @cached_property
    def state(self) -> dict[str, Any]:
        """Build mutable state from attributes."""
        return self.get_state()

    def get_state(self) -> dict[str, Any]:
        return {
            path: self._get_attribute_state(bound)
            for path, bound in self._bound_attributes.items()
            if bound.attribute.kind == GlueAttributeKind.VALUE
        }

    def _get_attribute_state(self, bound: BoundGlueAttribute) -> Any:
        return {
            'value': bound.wire_value(),
            **bound.computed_data(),
        }

    def get_static_data(self) -> dict[str, Any]:
        """
        Client-visible static data (state-model.md §10 "Responses omit what
        did not change"): value attribute presentations with ``value_path``
        state-path mappings, addressed-child kind/nullable slots, and callable
        argument shapes. Down-only and client-forgets: stable across calls for
        an unchanged object, omitted from the response when it did not change,
        and never sent back to the server.
        """
        value_attributes: dict[str, Any] = {}
        children: dict[str, Any] = {}
        callables: dict[str, Any] = {}
        for path, bound in self._bound_attributes.items():
            attribute = bound.attribute
            if attribute.kind is GlueAttributeKind.VALUE:
                if attribute.presentation is None:
                    value_attributes[path] = {
                        'value_path': path,
                        'editable': attribute.value_role is GlueValueRole.EDITABLE_STATE,
                    }
                else:
                    value_attributes[path] = {'value_path': path, **bound.schema()}
            elif attribute.kind is GlueAttributeKind.CHILD:
                children[path] = {
                    'kind': attribute.expected_type.namespace,
                    'nullable': attribute.is_nullable,
                }
            elif attribute.kind is GlueAttributeKind.CALLABLE:
                callables[path] = {
                    'allowed_arguments': list(attribute.allowed_arguments),
                    'returns_glue': attribute.expected_type is not None,
                }
        static_data: dict[str, Any] = {}
        if value_attributes:
            static_data['value_attributes'] = value_attributes
        if children:
            static_data['children'] = children
        if callables:
            static_data['callables'] = callables
        declarations = [
            (name, declaration)
            for provider in (self, *self.get_attribute_providers())
            for name, declaration in declared_events(type(provider))
        ]
        names = [name for name, _declaration in declarations]
        if len(names) != len(set(names)):
            raise GlueComponentRegistrationError('Glue event names must be unique on an address.')
        events = names
        if events:
            static_data['events'] = events
            # The identity of each event, which the client uses to route it to
            # the components that re-render on it (ADR 024, ADR 039).
            static_data['event_ids'] = {name: declaration.identity for name, declaration in declarations}
        return static_data

    def get_computed_data(self, *, include_all: bool = False) -> dict[str, Any]:
        """
        Complete current down-only output (state-model.md §5, §10): re-derived
        values under ``values``, and re-derived presentation output under
        ``value_attributes``, both keyed by attribute path.

        Only output re-derived this request is included — "an adapter that
        did not re-derive its downward output omits the key entirely," so
        omission means the client's previous value stands, and a section with
        nothing in it is omitted. ``include_all`` is the introduction surface,
        where every value is fresh by construction.
        """
        values: dict[str, Any] = {}
        value_attributes: dict[str, Any] = {}
        for path, bound in self._bound_attributes.items():
            attribute = bound.attribute
            if attribute.kind is not GlueAttributeKind.VALUE:
                continue
            if attribute.value_role is GlueValueRole.DERIVED_OUTPUT:
                if include_all or path in self._derived_paths:
                    values[path] = bound.wire_value()
            elif attribute.presentation is not None:
                if include_all or path in self._derived_paths:
                    presentation_output = bound.computed_data()
                    if presentation_output:
                        value_attributes[path] = presentation_output
        computed: dict[str, Any] = {}
        if values:
            computed['values'] = values
        if value_attributes:
            computed['value_attributes'] = value_attributes
        return computed

    @staticmethod
    def _retained_values_equal(
        incoming: GluePolicy,
        successor: GluePolicy,
    ) -> bool:
        """Whether the successor's retained values match the verified incoming
        token (state-model.md §10 "Responses omit what did not change").

        ``created_at`` is temporal and ``token`` is the signature over the
        rest, so both are excluded; the subject fields stay in the comparison
        — they are constant for a verified request, so any divergence there
        means the token must be reissued. Values are normalized through the
        library's own encoder, matching how identity data is round-tripped.
        """
        exclude = {'created_at', 'token'}
        incoming_dump = json.loads(
            json.dumps(incoming.model_dump(exclude=exclude), cls=GlueResponseJSONEncoder)
        )
        successor_dump = json.loads(
            json.dumps(successor.model_dump(exclude=exclude), cls=GlueResponseJSONEncoder)
        )
        return incoming_dump == successor_dump

    @classmethod
    def from_attribute_call_resolver_context(
        cls,
        context: AttributeCallRequestContext
    ) -> Self:
        glue_object = cls._reconstruct_from_policy(context.target_glue_policy)
        glue_object._authorize_reconstruction(context)

        return glue_object

    def _authorize_reconstruction(self, context: AttributeCallRequestContext) -> None:
        """
        Bind a reconstructed object to its request and address, then authorize
        the interaction as a whole (state-model.md §3, "Reconstruction").
        """
        self.request = context.request
        self._address = context.target_glue_policy.address
        self._uploaded_files = context.uploaded_files
        # Objects this call introduces are issued under this object's origin (ADR 035).
        origin = context.target_glue_policy.origin
        self.request.__dict__[DJANGO_GLUE_ORIGIN_REQUEST_ATTR_KEY] = origin

        bound = self._bound_attributes.get(context.target_attribute_name)
        required_access = (
            self._resolve_required_access(bound.attribute.required_access)
            if bound is not None
            else GlueAccess.VIEW
        )
        self._require_authorization(GlueOperation(
            kind=context.operation_kind,
            attribute=None,
            required_access=required_access,
        ))

    @classmethod
    @abstractmethod
    def _reconstruct_from_policy(cls, policy: GluePolicy) -> Self:
        """Reconstruct a GlueObject from a signed policy."""
        raise NotImplementedError

    def _get_retained_state(self) -> dict[str, Any]:
        """
        Non-parameterized retained state signed into the successor policy
        token's ``state_snapshot``: internal reconstructors plus the family's
        acknowledged editable state (state-model.md §5, §10).
        """
        retained: dict[str, Any] = {}

        for path, bound in self._bound_attributes.items():
            attribute = bound.attribute
            if (
                attribute.kind is GlueAttributeKind.VALUE
                and attribute.value_role is GlueValueRole.RECONSTRUCTOR
            ):
                retained[path] = bound.wire_value()

        return retained

    def _admit_updates(
        self,
        policy: GluePolicy,
        updates: dict[str, Any] | None,
    ) -> dict[str, Any]:
        """Protocol admission for client updates (state-model.md §10, stage 1).

        Checks the current declaration, the signed capability, payload shape
        and resource limits. A violation fails the request before the action
        runs, so no successor token is issued.
        """
        if not updates:
            return {}
        if not isinstance(updates, dict):
            raise GlueRequestError(
                code=GlueRequestErrorCode.INVALID_UPDATES,
                message='"updates" must be a JSON object.',
            )
        if len(updates) > glue_settings.DJANGO_GLUE_MAX_UPDATES:
            raise GlueRequestError(
                code=GlueRequestErrorCode.INVALID_UPDATES,
                message='Too many updates in one request.',
                details={'limit': glue_settings.DJANGO_GLUE_MAX_UPDATES},
            )
        if len(json.dumps(updates).encode('utf-8')) > glue_settings.DJANGO_GLUE_MAX_UPDATES_ENCODED_BYTES:
            raise GlueRequestError(
                code=GlueRequestErrorCode.INVALID_UPDATES,
                message='Updates exceed the encoded size limit.',
                details={'limit': glue_settings.DJANGO_GLUE_MAX_UPDATES_ENCODED_BYTES},
            )

        signed_attributes = {
            entry for entry in policy.attributes if isinstance(entry, str)
        }
        admitted: dict[str, Any] = {}
        for path, value in updates.items():
            bound = self._bound_attributes.get(path)
            if bound is None:
                raise GlueRequestError(
                    code=GlueRequestErrorCode.INVALID_UPDATES,
                    message='Update targets an unknown attribute.',
                    details={'attribute': path},
                )
            attribute = bound.attribute
            if (
                attribute.kind != GlueAttributeKind.VALUE
                or attribute.value_role != GlueValueRole.EDITABLE_STATE
            ):
                raise GlueRequestError(
                    code=GlueRequestErrorCode.INVALID_UPDATES,
                    message='Update targets a non-editable attribute.',
                    details={'attribute': path},
                )
            if path not in signed_attributes:
                raise GlueRequestError(
                    code=GlueRequestErrorCode.INVALID_UPDATES,
                    message='Update is not admitted by the signed capability.',
                    details={'attribute': path},
                )
            try:
                admitted[path] = bound.coerce_update(value)
            except GlueSerializerError as error:
                raise GlueRequestError(
                    code=GlueRequestErrorCode.INVALID_UPDATES,
                    message='Update value could not be coerced.',
                    details={'attribute': path},
                ) from error
        return admitted

    def _load_client_state(self, state: dict[str, Any]) -> None:
        """Apply retained state (signed snapshot plus admitted updates) to this
        Glue object (state-model.md §10)."""
        for path, bound in self._bound_attributes.items():
            if bound.attribute.value_role != GlueValueRole.EDITABLE_STATE:
                continue
            if path not in state:
                continue
            bound.apply_update(state[path])
            self._derived_paths.add(path)

    def _invalidate_attributes(self) -> None:
        """Discard discovered attributes after target state hydration."""
        self.__dict__.pop('attributes', None)
        self.__dict__.pop('_attribute_registry', None)
        self.__dict__.pop('_bound_attributes', None)
        self.__dict__.pop('policy', None)
        self._invalidate_state()

    def _invalidate_state(self) -> None:
        self.__dict__.pop('state', None)

    def _admit_reintroduce(self, policy: GluePolicy, reintroduce: list[str]) -> None:
        """Admission for a client-supplied ``reintroduce`` list (state-model.md
        §10 "Reintroducing an expired child"). Ordinary untrusted input: the
        only effect it can cause is running a slot factory the owner already
        declared, so a path that is not a declared child slot fails admission."""
        if not reintroduce:
            return
        declared = {
            bound.attribute.path
            for bound in self._bound_attributes.values()
            if bound.attribute.kind is GlueAttributeKind.CHILD
        }
        unknown = [path for path in reintroduce if path not in declared]
        if unknown:
            raise GlueRequestError(
                code=GlueRequestErrorCode.INVALID_REINTRODUCE,
                message='reintroduce names a path that is not a declared child slot.',
                details={'paths': unknown},
            )

    def _refreshed_output(self) -> dict[str, Any]:
        """All downward output, re-derived for a refresh (state-model.md §6)."""
        return self.get_computed_data(include_all=True)

    def _refresh_entry(
        self,
        policy: GluePolicy,
        computed_data: dict[str, Any],
    ) -> dict[str, Any]:
        """The addressed entry of a call-less request — a refresh, optionally
        reintroducing children (state-model.md §6, §10): no result or effects,
        the omitted-when-unchanged token, and all downward output re-derived."""
        entry: dict[str, Any] = {'address': self.address}
        if not self._retained_values_equal(policy, self.policy):
            entry['policy_token'] = self.policy.token
        if computed_data:
            entry['computed_data'] = computed_data
        entry['result'] = None
        entry['effects'] = {'messages': []}
        return entry

    def _hydrate(self, policy: GluePolicy, raw_updates: Any) -> None:
        """Restore the token's canonical editable draft and apply the admitted
        client ``updates`` over it (state-model.md §5)."""
        updates = self._admit_updates(policy, raw_updates)
        for path in updates:
            required_access = self._resolve_required_access(
                self._bound_attributes[path].attribute.required_access,
            )
            # The signed access gates an update as it gates a call.
            if not policy.access.has_access(required_access):
                raise GlueAccessError(
                    attribute=path,
                    required_access=required_access.value,
                    current_access=policy.access.value,
                )
            self._require_authorization(GlueOperation(
                kind=GlueOperationKind.UPDATE,
                attribute=path,
                required_access=required_access,
            ))
        retained_draft = {
            path: value
            for path, value in self._retained_draft(policy).items()
            if path not in updates
        }
        self._load_client_state({**retained_draft, **updates})
        self._invalidate_attributes()

    def _hydrate_submission(
        self,
        context: AttributeCallRequestContext,
        submission: Mapping[str, Any],
    ) -> None:
        """Apply what the browser submitted for this object as its owner's child."""
        self._hydrate(context.target_glue_policy, context.target_glue_updates)

    def _submission_entries(self) -> list[dict[str, Any]]:
        """This object's response entries after its owner read it as a submitted child."""
        return [self.entry.model_dump()]

    def _successor_submission(self) -> dict[str, Any]:
        """
        What the re-render after a call submits for this object as its owner's
        child, once the call read it: its successor token, with no further
        changes (ADR 049).
        """
        return {'policy_token': self.policy.token, 'updates': {}}

    def _retained_draft(self, policy: GluePolicy) -> dict[str, Any]:
        """The acknowledged editable draft the verified token carries: every
        signed editable-state value."""
        return {
            path: bound.decode_retained(policy.state_snapshot[path])
            for path, bound in self._bound_attributes.items()
            if (
                bound.attribute.value_role == GlueValueRole.EDITABLE_STATE
                and path in policy.state_snapshot
            )
        }

    def _introduced_entries(
        self,
        policy: GluePolicy,
        reintroduce: list[str],
    ) -> list[dict[str, Any]]:
        """The children that ride this response: every child whose
        path/address binding changed, or — when the map is otherwise
        unchanged — exactly the children the request reintroduced at their
        existing addresses (state-model.md §10 slot-resolution table)."""
        if self.children != policy.children:
            return self._serialized_child_entries()
        if not reintroduce:
            return []
        reintroduced_addresses = {
            policy.children[path]
            for path in reintroduce
            if path in policy.children
        }
        return [
            child_entry
            for child_entry in self._serialized_child_entries()
            if child_entry['address'] in reintroduced_addresses
        ]

    def process_attribute_call(
        self,
        call_context: AttributeCallRequestContext
    ) -> tuple[dict[str, Any], list[dict[str, Any]]]:
        """Perform a callable attribute request against a resolved target.

        Returns the addressed response entry (``address`` plus
        omitted-when-unchanged ``policy_token`` / ``static_data`` /
        ``computed_data``, ``result``, and ``effects``) and the entries of
        the children it newly introduced (state-model.md §10). A callable
        returning a Glue object has a wire ``result`` that is the object's
        address; its entry rides along when the object is not already a
        live or introduced child.

        Children bind against the incoming token's live set so a live,
        non-participating child carries forward without running its factory,
        and a child named in ``reintroduce`` is re-run at its existing
        address (state-model.md §10 slot-resolution table). Binding happens
        after the call runs, so children the call added or removed are
        reflected in the successor token.
        """
        policy = call_context.target_glue_policy
        self._admit_reintroduce(policy, call_context.reintroduce)

        if call_context.target_attribute_name is None:
            self._hydrate(policy, call_context.target_glue_updates)
            computed_data = self._refreshed_output()
            self.__dict__['_bound_children'] = self._bind_children(
                live_children=policy.children,
                reintroduce=call_context.reintroduce,
            )
            return (
                self._refresh_entry(policy, computed_data),
                self._introduced_entries(policy, call_context.reintroduce),
            )

        bound_attribute = self._bound_attributes.get(call_context.target_attribute_name)
        if bound_attribute is None:
            raise GlueMissingAttributeError(call_context.target_attribute_name, self.name)

        attribute = bound_attribute.attribute
        if attribute.kind != GlueAttributeKind.CALLABLE:
            raise GlueCalledNonCallableAttributeError(call_context.target_attribute_name, self.name)

        required_access = self._resolve_required_access(attribute.required_access)
        if not call_context.target_glue_policy.access.has_access(required_access):
            raise GlueAccessError(
                attribute=call_context.target_attribute_name,
                required_access=required_access.value,
                current_access=call_context.target_glue_policy.access.value,
            )

        signed_callable = call_context.target_glue_policy.capability.callables.get(
            call_context.target_attribute_name
        )
        if signed_callable is None:
            raise GlueMissingAttributeError(
                call_context.target_attribute_name,
                call_context.target_glue_policy.name
            )

        supplied_arguments = set(call_context.target_attribute_call_kwargs)
        admitted_arguments = (
            set(attribute.allowed_arguments)
            & set(signed_callable.allowed_arguments)
        )
        invalid_arguments = supplied_arguments - admitted_arguments
        if invalid_arguments:
            raise GlueRequestError(
                code=GlueRequestErrorCode.INVALID_KWARGS,
                message='Callable arguments are not admitted by the signed capability.',
                details={
                    'attribute': attribute.path,
                    'arguments': sorted(invalid_arguments),
                },
            )
        if call_context.allow_uploaded_files and call_context.allow_callable_files:
            uploaded_file_arguments = {
                key.removeprefix(CALL_KWARGS_FILE_PREFIX)
                for key in call_context.uploaded_files
                if key.startswith(CALL_KWARGS_FILE_PREFIX)
            }
            invalid_file_arguments = uploaded_file_arguments - (
                admitted_arguments & set(attribute.file_arguments)
            )
            if invalid_file_arguments:
                raise GlueRequestError(
                    code=GlueRequestErrorCode.INVALID_KWARGS,
                    message='Uploaded file argument is not admitted by this callable.',
                    details={
                        'attribute': attribute.path,
                        'argument': sorted(invalid_file_arguments)[0],
                    },
                )

        self._require_authorization(GlueOperation(
            kind=GlueOperationKind.CALL,
            attribute=call_context.target_attribute_name,
            required_access=required_access,
        ))

        def invoke() -> Any:
            hydrated_attribute = self._bound_attributes[call_context.target_attribute_name]
            return hydrated_attribute.call(
                **self._resolve_callable_arguments(hydrated_attribute, call_context)
            )

        return self._run_call(call_context, invoke, render_as_html=attribute.render_as_html)

    def _run_call(
        self,
        call_context: AttributeCallRequestContext,
        invoke: Callable[[], Any],
        *,
        render_as_html: bool = False,
    ) -> tuple[dict[str, Any], list[dict[str, Any]]]:
        """Hydrate, run an admitted and authorized call, and build its entry.

        ``invoke`` runs after hydration, against the hydrated object.
        """
        policy = call_context.target_glue_policy
        incoming_static_data = self.get_static_data()
        self._hydrate(policy, call_context.target_glue_updates)
        call_result = invoke()

        self.__dict__['_bound_children'] = self._bind_children(
            live_children=policy.children,
            reintroduce=call_context.reintroduce,
        )

        static_data = self.get_static_data()
        entry: dict[str, Any] = {'address': self.address}
        if not self._retained_values_equal(policy, self.policy):
            entry['policy_token'] = self.policy.token
        if static_data != incoming_static_data:
            entry['static_data'] = static_data
        computed_data = self.get_computed_data()
        if computed_data:
            entry['computed_data'] = computed_data

        introduced = self._introduced_entries(policy, call_context.reintroduce)

        response = GlueResponse.from_result(
            call_result,
            render_as_html=render_as_html,
        )
        introduced.extend(response.objects)
        result = response.result
        if isinstance(result, BaseGlue):
            if (
                result.address not in policy.children.values()
                and result.address not in {
                    introduced_entry['address'] for introduced_entry in introduced
                }
            ):
                self._introduce_result(result)
                introduced.extend(result._result_entries())
            result = result.address
        else:
            GlueResponse._reject_glue_objects(result)
        entry['result'] = result
        if response.html is not None:
            entry['html'] = response.html
        entry['effects'] = self._effects_payload(response, introduced)
        return entry, introduced

    def _introduce_result(self, result: BaseGlue) -> None:
        """Introduce a Glue object this object's callable returned, as its owner."""
        result._address = address.transient(self.address)
        result.cap_access(self.access)
        result.introduce(self.request)

    def _result_entries(self) -> list[dict[str, Any]]:
        """What a call that returns this object sends: its entry, then its children's."""
        return [self.entry.model_dump(), *self._serialized_child_entries()]

    def _effects_payload(
        self,
        response: GlueResponse,
        introduced: list[dict[str, Any]],
    ) -> dict[str, Any]:
        """Build the response entry's ``effects`` channel (state-model.md §6).

        ``dispose`` carries the responding address when it was marked disposed,
        plus any owned addresses the callable named; naming an address the
        object does not own fails the entry. ``redirect`` and ``dispose`` are
        omitted when empty.
        """
        dispose = list(response.dispose or [])
        if self._disposed and self.address not in dispose:
            dispose.append(self.address)
        owned = {
            self.address,
            *self.children.values(),
            *(introduced_entry['address'] for introduced_entry in introduced),
        }
        unknown = [item for item in dispose if item not in owned]
        if unknown:
            raise GlueRequestError(
                code=GlueRequestErrorCode.INVALID_DISPOSE,
                message='effects.dispose names an address the responding object does not own.',
                details={'addresses': unknown},
            )
        effects: dict[str, Any] = {
            'messages': [
                message.to_dict()
                for message in (*self._pending_messages, *response.messages)
            ],
        }
        if response.redirect is not None:
            effects['redirect'] = response.redirect
        if response.download is not None:
            effects['download'] = response.download
        if dispose:
            effects['dispose'] = dispose
        if self._pending_events:
            effects['events'] = self._pending_events
        return effects

    @staticmethod
    def _resolve_callable_arguments(
        bound: BoundGlueAttribute,
        call_context: AttributeCallRequestContext,
    ) -> dict[str, Any]:
        attribute = bound.attribute
        target = bound.get()
        signature = inspect.signature(inspect.unwrap(target))
        supplied = call_context.target_attribute_call_kwargs
        resolved: dict[str, Any] = {}

        for name, parameter in signature.parameters.items():
            if name in attribute.injected_arguments:
                resolved[name] = call_context.request
            elif name in attribute.file_arguments:
                files = (
                    list(call_context.uploaded_files.getlist(f'{CALL_KWARGS_FILE_PREFIX}{name}'))
                    if call_context.allow_uploaded_files and call_context.allow_callable_files
                    else []
                )
                should_pass, bound_value = attribute.file_arguments[name].bind(
                    attribute_path=attribute.path,
                    argument_name=name,
                    supplied=supplied,
                    files=files,
                    has_default=parameter.default is not inspect.Parameter.empty,
                )
                if should_pass:
                    resolved[name] = bound_value
            elif name in supplied:
                if name not in attribute.argument_types:
                    resolved[name] = supplied[name]
                    continue
                try:
                    resolved[name] = attribute.argument_types[name].load(supplied[name])
                except GlueSerializerError as error:
                    raise GlueRequestError(
                        code=GlueRequestErrorCode.INVALID_KWARGS,
                        message='Argument value could not be coerced.',
                        details={'attribute': attribute.path, 'argument': name},
                    ) from error
            elif parameter.kind in {
                inspect.Parameter.VAR_POSITIONAL,
                inspect.Parameter.VAR_KEYWORD,
            }:
                continue
            elif parameter.default is inspect.Parameter.empty:
                raise GlueRequestError(
                    code=GlueRequestErrorCode.INVALID_KWARGS,
                    message='A required argument is missing.',
                    details={'attribute': attribute.path, 'argument': name},
                )

        return resolved
