from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from django.contrib.messages import Message

from django_glue.enums import MessageLevel

if TYPE_CHECKING:
    from django.http import HttpRequest


def _serialize_message(message: Message) -> dict[str, Any]:
    return {
        'level': message.level,
        'level_tag': message.level_tag,
        'message': str(message.message),
        'tags': message.tags,
    }


def _pop_queued_django_messages(request: HttpRequest, start_index: int) -> list[Message]:
    storage = getattr(request, '_messages', None)
    queued = getattr(storage, '_queued_messages', None)
    if not isinstance(queued, list) or len(queued) <= start_index:
        return []

    added = queued[start_index:]
    del queued[start_index:]
    if hasattr(storage, 'added_new'):
        storage.added_new = bool(queued)
    return added


@dataclass
class GlueMessage(Message):
    Level = MessageLevel

    def __init__(
        self,
        level: MessageLevel,
        message: str,
        extra_tags: str | None = None,
    ) -> None:
        super().__init__(level=level.value, message=message, extra_tags=extra_tags)

    @classmethod
    def debug(cls, message: str, extra_tags: str | None = None) -> GlueMessage:
        return GlueMessage(level=MessageLevel.DEBUG, message=message, extra_tags=extra_tags)

    @classmethod
    def error(cls, message: str, extra_tags: str | None = None) -> GlueMessage:
        return GlueMessage(level=MessageLevel.ERROR, message=message, extra_tags=extra_tags)

    @classmethod
    def info(cls, message: str, extra_tags: str | None = None) -> GlueMessage:
        return GlueMessage(level=MessageLevel.INFO, message=message, extra_tags=extra_tags)

    @classmethod
    def success(cls, message: str, extra_tags: str | None = None) -> GlueMessage:
        return GlueMessage(level=MessageLevel.SUCCESS, message=message, extra_tags=extra_tags)

    @classmethod
    def warning(cls, message: str, extra_tags: str | None = None) -> GlueMessage:
        return GlueMessage(level=MessageLevel.WARNING, message=message, extra_tags=extra_tags)

    def to_dict(self) -> dict[str, Any]:
        return _serialize_message(self)


class GlueMessages:
    """Attach Glue messages to a Glue object or attribute provider."""

    @staticmethod
    def add_message(
        target: Any,
        level: MessageLevel | int,
        message: str,
        extra_tags: str | None = None,
    ) -> GlueMessage:
        """Queue a ``GlueMessage`` on ``target`` (or its ``_glue_event_owner``)."""
        owner = getattr(target, '_glue_event_owner', target)
        pending = getattr(owner, '_pending_messages', None)
        if not isinstance(pending, list):
            msg = f'Cannot attach Glue messages to {type(target).__name__}; expected a Glue object.'
            raise TypeError(msg)

        resolved_level = MessageLevel(level)
        glue_message = GlueMessage(
            level=resolved_level,
            message=message,
            extra_tags=extra_tags,
        )
        pending.append(glue_message)
        return glue_message

    @staticmethod
    def debug(
        target: Any,
        message: str,
        extra_tags: str | None = None,
    ) -> GlueMessage:
        return GlueMessages.add_message(target, MessageLevel.DEBUG, message, extra_tags=extra_tags)

    @staticmethod
    def info(
        target: Any,
        message: str,
        extra_tags: str | None = None,
    ) -> GlueMessage:
        return GlueMessages.add_message(target, MessageLevel.INFO, message, extra_tags=extra_tags)

    @staticmethod
    def success(
        target: Any,
        message: str,
        extra_tags: str | None = None,
    ) -> GlueMessage:
        return GlueMessages.add_message(target, MessageLevel.SUCCESS, message, extra_tags=extra_tags)

    @staticmethod
    def warning(
        target: Any,
        message: str,
        extra_tags: str | None = None,
    ) -> GlueMessage:
        return GlueMessages.add_message(target, MessageLevel.WARNING, message, extra_tags=extra_tags)

    @staticmethod
    def error(
        target: Any,
        message: str,
        extra_tags: str | None = None,
    ) -> GlueMessage:
        return GlueMessages.add_message(target, MessageLevel.ERROR, message, extra_tags=extra_tags)


def queued_django_message_count(request: HttpRequest) -> int:
    """Count queued ``django.contrib.messages`` entries without triggering storage loads."""
    storage = getattr(request, '_messages', None)
    queued = getattr(storage, '_queued_messages', None)
    return len(queued) if isinstance(queued, list) else 0


def drain_queued_django_messages(
    request: HttpRequest,
    start_index: int,
) -> list[dict[str, Any]]:
    """Pop ``django.contrib.messages`` queued since ``start_index`` and serialize them."""
    return [_serialize_message(message) for message in _pop_queued_django_messages(request, start_index)]


def discard_queued_django_messages(request: HttpRequest, start_index: int) -> None:
    """Drop ``django.contrib.messages`` queued since ``start_index`` on failure."""
    _pop_queued_django_messages(request, start_index)
