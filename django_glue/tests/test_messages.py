from __future__ import annotations

import json
from typing import TYPE_CHECKING, Any

import pytest
from django import forms
from django.contrib import messages as django_messages
from django.contrib.messages.storage.fallback import FallbackStorage

from django_glue import Glue
from django_glue.access import GlueAccess
from django_glue.enums import MessageLevel
from django_glue.glue.components import Component
from django_glue.message import (
    GlueMessage,
    GlueMessages,
    discard_queued_django_messages,
    drain_queued_django_messages,
    queued_django_message_count,
)
from django_glue.resolver.attribute_call.resolver import GlueAttributeCallResolver
from django_glue.response import GlueResponse
from django_glue.tests.conftest import MockSession

if TYPE_CHECKING:
    from django.test import RequestFactory


class _DummyMessageOwner:
    def __init__(self) -> None:
        self._pending_messages: list[GlueMessage] = []


class _DummyChildForm(forms.Form):
    name = forms.CharField()


class MessageProbeComponent(Component):
    template = 'glue_template_test.html'

    @Glue.attr(skip_rerender=True)
    def send_glue_messages(self) -> str:
        GlueMessages.info(self, 'First notice')
        GlueMessages.success(self, 'Saved cleanly', extra_tags='banner')
        return 'ok'

    @Glue.attr(skip_rerender=True)
    def send_mixed_messages(self) -> GlueResponse:
        GlueMessages.warning(self, 'Queued warning')
        django_messages.info(self.request, 'Django info message')
        return GlueResponse(
            result='done',
            messages=[GlueMessage.error('Response error')],
        )

    @Glue.attr(required_access=GlueAccess.DELETE, skip_rerender=True)
    def restricted_action(self) -> str:
        return 'restricted'


class FailingProbeComponent(Component):
    template = 'glue_template_test.html'

    @Glue.attr(skip_rerender=True)
    def queue_django_and_raise_glue_error(self) -> str:
        from django_glue.exceptions import GlueRequestError, GlueRequestErrorCode  # noqa: PLC0415

        django_messages.error(self.request, 'Should not leak')
        raise GlueRequestError(
            code=GlueRequestErrorCode.INVALID_KWARGS,
            message='Boom',
        )


def _post_resolver(
    request_factory: RequestFactory,
    entries: list[dict[str, Any]],
    *,
    session: MockSession,
    with_message_storage: bool = False,
) -> tuple[Any, dict[str, Any]]:
    request = request_factory.post(
        '/__dg__/callable_attribute/',
        data={'objects': json.dumps(entries)},
    )
    request.session = session
    if with_message_storage:
        request._messages = FallbackStorage(request)
    response = GlueAttributeCallResolver.as_view()(request)
    return request, json.loads(response.content)


# ---------------------------------------------------------------------------
# Unit tests: GlueMessages & Django message drain helpers
# ---------------------------------------------------------------------------


def test_glue_messages_methods_queue_messages_on_owner() -> None:
    owner = _DummyMessageOwner()

    debug_msg = GlueMessages.debug(owner, 'debug text')
    info_msg = GlueMessages.info(owner, 'info text')
    success_msg = GlueMessages.success(owner, 'success text', extra_tags='toast')
    warning_msg = GlueMessages.warning(owner, 'warning text')
    error_msg = GlueMessages.error(owner, 'error text')

    assert owner._pending_messages == [
        debug_msg,
        info_msg,
        success_msg,
        warning_msg,
        error_msg,
    ]
    assert [msg.level for msg in owner._pending_messages] == [
        MessageLevel.DEBUG.value,
        MessageLevel.INFO.value,
        MessageLevel.SUCCESS.value,
        MessageLevel.WARNING.value,
        MessageLevel.ERROR.value,
    ]
    assert success_msg.to_dict()['tags'] == 'toast success'


def test_glue_messages_add_accepts_int_level_and_rejects_invalid_level() -> None:
    owner = _DummyMessageOwner()

    added = GlueMessages.add_message(owner, MessageLevel.WARNING.value, 'careful', extra_tags='ui')

    assert added.level == MessageLevel.WARNING.value
    assert added.extra_tags == 'ui'

    with pytest.raises(ValueError, match='MessageLevel'):
        GlueMessages.add_message(owner, 999, 'invalid')


def test_glue_messages_resolves_glue_event_owner() -> None:
    owner = _DummyMessageOwner()
    form = _DummyChildForm()
    form._glue_event_owner = owner

    msg = GlueMessages.success(form, 'Saved via form')

    assert owner._pending_messages == [msg]


@pytest.mark.parametrize(
    'non_glue_target',
    [object(), 'plain string', {}, _DummyChildForm()],
)
def test_glue_messages_rejects_non_glue_target(non_glue_target: Any) -> None:
    with pytest.raises(TypeError, match='expected a Glue object'):
        GlueMessages.info(non_glue_target, 'nope')


def test_queued_django_message_count_returns_zero_without_storage(
    mock_request: Any,
) -> None:
    assert queued_django_message_count(mock_request) == 0


def test_queued_django_message_count_does_not_load_storage_or_mark_used(
    request_factory: RequestFactory,
) -> None:
    class StrictStorage:
        def __init__(self) -> None:
            self._queued_messages = ['queued-1', 'queued-2']
            self.used = False

        @property
        def _loaded_messages(self) -> list[Any]:
            pytest.fail('_loaded_messages must not be touched')

    request = request_factory.get('/')
    storage = StrictStorage()
    request._messages = storage

    assert queued_django_message_count(request) == 2
    assert storage.used is False


def test_drain_and_discard_queued_django_messages_slice_cleanly(
    request_factory: RequestFactory,
) -> None:
    request = request_factory.get('/')
    request.session = MockSession()
    storage = FallbackStorage(request)
    request._messages = storage

    django_messages.info(request, 'Earlier request message')
    start = queued_django_message_count(request)
    assert start == 1

    django_messages.success(request, 'During call', extra_tags='saved')
    drained = drain_queued_django_messages(request, start)

    assert drained == [
        {
            'level': MessageLevel.SUCCESS.value,
            'level_tag': 'success',
            'message': 'During call',
            'tags': 'saved success',
        },
    ]
    assert queued_django_message_count(request) == 1
    assert storage.added_new is True
    assert drain_queued_django_messages(request, 1) == []

    django_messages.error(request, 'Failed call message')
    discard_queued_django_messages(request, 1)

    assert queued_django_message_count(request) == 1
    assert storage.added_new is True

    discard_queued_django_messages(request, 0)
    assert queued_django_message_count(request) == 0
    assert storage.added_new is False


# ---------------------------------------------------------------------------
# End-to-end resolver tests (wired in Wave B)
# ---------------------------------------------------------------------------


def test_resolver_includes_glue_messages_in_effects(
    request_factory: RequestFactory,
    mock_request: Any,
) -> None:
    component = Glue.object(mock_request, MessageProbeComponent(access=GlueAccess.CHANGE))
    _, payload = _post_resolver(
        request_factory,
        [
            {
                'address': component.address,
                'policy_token': component.policy.token,
                'call': {'attribute': 'send_glue_messages', 'kwargs': {}},
            },
        ],
        session=mock_request.session,
    )

    entry = payload['objects'][0]
    assert entry['result'] == 'ok'
    assert [msg['message'] for msg in entry['effects']['messages']] == [
        'First notice',
        'Saved cleanly',
    ]
    assert entry['effects']['messages'][1]['tags'] == 'banner success'


def test_resolver_combines_glue_messages_response_messages_and_django_messages(
    request_factory: RequestFactory,
    mock_request: Any,
) -> None:
    component = Glue.object(mock_request, MessageProbeComponent(access=GlueAccess.CHANGE))
    request, payload = _post_resolver(
        request_factory,
        [
            {
                'address': component.address,
                'policy_token': component.policy.token,
                'call': {'attribute': 'send_mixed_messages', 'kwargs': {}},
            },
        ],
        session=mock_request.session,
        with_message_storage=True,
    )

    entry = payload['objects'][0]
    messages = entry['effects']['messages']
    assert entry['result'] == 'done'
    assert [msg['message'] for msg in messages] == [
        'Queued warning',
        'Response error',
        'Django info message',
    ]
    assert queued_django_message_count(request) == 0


def test_resolver_discards_django_messages_on_failed_entry_in_batch(
    request_factory: RequestFactory,
    mock_request: Any,
) -> None:
    good = Glue.object(mock_request, MessageProbeComponent(name='good', access=GlueAccess.CHANGE))
    bad = Glue.object(mock_request, FailingProbeComponent(name='bad', access=GlueAccess.CHANGE))

    request, payload = _post_resolver(
        request_factory,
        [
            {
                'address': good.address,
                'policy_token': good.policy.token,
                'call': {'attribute': 'send_glue_messages', 'kwargs': {}},
            },
            {
                'address': bad.address,
                'policy_token': bad.policy.token,
                'call': {'attribute': 'queue_django_and_raise_glue_error', 'kwargs': {}},
            },
        ],
        session=mock_request.session,
        with_message_storage=True,
    )

    good_entry, bad_entry = payload['objects']
    assert [msg['message'] for msg in good_entry['effects']['messages']] == [
        'First notice',
        'Saved cleanly',
    ]
    assert 'error' in bad_entry
    assert queued_django_message_count(request) == 0
