"""Canonical addressed-object address construction (state-model.md §8, §10).

An address is a path of segments joined by separators. The top level carries an
opaque segment -- a digest of the object's namespace and name -- so equal names
registered in different apps do not collide. Every child segment is the raw
canonical path or member key, left readable. The wire treats an address as
opaque and never reparses the display spelling, so a client holds it as a token.
"""

from __future__ import annotations

from base64 import urlsafe_b64encode
from hashlib import sha256
import json
from secrets import token_hex
from typing import Any

from django.db.models import Model

from django_glue.encoders import GlueResponseJSONEncoder

_NO_KEY = object()
_HEX_CHARS = frozenset('0123456789abcdef')


def opaque_segment(namespace: str, name: str) -> str:
    """Return the opaque top-level segment for ``name`` in ``namespace``."""
    return urlsafe_b64encode(
        sha256(f'{namespace}\0{name}'.encode()).digest()[:12]
    ).decode().rstrip('=')


def top_level(name: str, namespace: str) -> str:
    """Address of a top-level introduced object: ``name#<opaque segment>``."""
    return f'{name}#{opaque_segment(namespace, name)}'


def child(owner_address: str, path: str) -> str:
    """Address of a named child or relation beneath its owner: ``owner.path``."""
    return f'{owner_address}.{path}'


def _normalize_child_key(value: Any) -> Any:
    if isinstance(value, Model):
        return {'__model__': value._meta.label_lower, 'pk': value.pk}
    if isinstance(value, tuple | list):
        return [_normalize_child_key(entry) for entry in value]
    return value


def _child_key_digest(path: str, key: Any) -> str:
    encoded = json.dumps(
        _normalize_child_key(key),
        sort_keys=True,
        separators=(',', ':'),
        cls=GlueResponseJSONEncoder,
    )
    return sha256(f'{path}\0{encoded}'.encode()).hexdigest()[:16]


def keyed_child(owner_address: str, path: str, key: Any) -> str:
    """Address of a keyed child slot beneath its owner: ``owner["k<hash>:path"]``."""
    return item(owner_address, f'"k{_child_key_digest(path, key)}:{path}"')


def item(collection_address: str, key: str) -> str:
    """Address of a keyed collection item: ``collection[key]``."""
    return f'{collection_address}[{key}]'


def transient(owner_address: str) -> str:
    """Address of a transient callable result beneath its producer.

    The key is an opaque freshly minted string, quoted per the keyed-item
    scheme, so repeated calls introduce distinct addresses.
    """
    return item(owner_address, f'"t{token_hex(8)}"')


def replaced_child(owner_address: str, path: str, *, key: Any = _NO_KEY) -> str:
    """Address of a replaced child slot beneath its owner."""
    if key is _NO_KEY:
        return item(owner_address, f'"r{token_hex(8)}:{path}"')
    return item(owner_address, f'"r{token_hex(8)}:k{_child_key_digest(path, key)}:{path}"')


def matches_child_key(
    live_address: str | None,
    owner_address: str,
    path: str,
    key: Any,
) -> bool:
    """Whether ``live_address`` matches the expected keyed slot for ``(owner_address, path, key)``."""
    if not live_address:
        return False
    digest = _child_key_digest(path, key)
    if live_address == item(owner_address, f'"k{digest}:{path}"'):
        return True
    prefix = f'{owner_address}["r'
    suffix = f':k{digest}:{path}"]'
    if not (live_address.startswith(prefix) and live_address.endswith(suffix)):
        return False
    nonce = live_address[len(prefix):-len(suffix)]
    return len(nonce) == 16 and all(char in _HEX_CHARS for char in nonce)
