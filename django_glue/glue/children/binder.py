from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

from django_glue.glue import address
from django_glue.glue.attributes.attribute import GlueAttributeKind
from django_glue.exceptions import GlueAuthorizationError

if TYPE_CHECKING:
    from collections.abc import Iterable, Mapping

    from django_glue.glue.attributes.attribute import BoundGlueAttribute
    from django_glue.glue.attributes.registry import GlueAttributeRegistry
    from django_glue.glue.base import BaseGlue


@dataclass(frozen=True, slots=True, kw_only=True)
class BoundGlueChild:
    path: str
    address: str
    glue_object: BaseGlue | None = None


class GlueChildBinder:
    def __init__(
        self,
        owner: BaseGlue,
        attribute_registry: GlueAttributeRegistry,
    ) -> None:
        self.owner = owner
        self.attribute_registry = attribute_registry

    def bind(
        self,
        *,
        live_children: Mapping[str, str] | None = None,
        reintroduce: Iterable[str] = (),
        replaced: Iterable[str] = (),
    ) -> tuple[BoundGlueChild, ...]:
        if not self.owner.is_bound:
            msg = f"Cannot bind children for unbound Glue object '{self.owner.name}'."
            raise RuntimeError(msg)

        live_children = live_children or {}
        reintroduce = frozenset(reintroduce)
        replaced = frozenset(replaced)
        return tuple(
            child
            for bound in self.attribute_registry.bind(self.owner)
            if bound.attribute.kind == GlueAttributeKind.CHILD
            for child in self._bind_attribute(
                bound,
                live_address=live_children.get(bound.attribute.path),
                reintroduce=bound.attribute.path in reintroduce,
                replace=bound.attribute.path in replaced,
            )
        )

    def _bind_attribute(
        self,
        bound: BoundGlueAttribute,
        *,
        live_address: str | None,
        reintroduce: bool,
        replace: bool = False,
    ) -> tuple[BoundGlueChild, ...]:
        attribute = bound.attribute
        has_key = attribute.child_key is not None
        key_value = attribute.resolve_child_key(self.owner) if has_key else None
        key_matches = (
            address.matches_child_key(live_address, self.owner.address, attribute.path, key_value)
            if has_key
            else True
        )
        if (
            not replace
            and live_address is not None
            and key_matches
            and not attribute.is_nullable
            and not reintroduce
        ):
            return (
                BoundGlueChild(
                    path=attribute.path,
                    address=live_address,
                ),
            )

        glue_object = bound.resolve_child()
        if glue_object is None:
            return ()

        if replace:
            resolved_address = (
                address.replaced_child(
                    owner_address=self.owner.address,
                    path=attribute.path,
                    key=key_value,
                )
                if has_key
                else address.replaced_child(
                    owner_address=self.owner.address,
                    path=attribute.path,
                )
            )
            return self._introduce_child(attribute.path, resolved_address, glue_object)

        if live_address is not None and key_matches and not reintroduce:
            return (
                BoundGlueChild(
                    path=attribute.path,
                    address=live_address,
                ),
            )

        if reintroduce and live_address and key_matches:
            resolved_address = live_address
        elif has_key:
            resolved_address = address.keyed_child(
                owner_address=self.owner.address,
                path=attribute.path,
                key=key_value,
            )
        else:
            resolved_address = address.child(
                owner_address=self.owner.address,
                path=attribute.path,
            )
        return self._introduce_child(attribute.path, resolved_address, glue_object)

    def _introduce_child(
        self,
        path: str,
        resolved_address: str,
        glue_object: BaseGlue,
    ) -> tuple[BoundGlueChild, ...]:
        try:
            glue_object.introduce(self.owner.request)
        except GlueAuthorizationError:
            return ()
        return (
            BoundGlueChild(
                path=path,
                address=resolved_address,
                glue_object=glue_object,
            ),
        )
