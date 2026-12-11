from __future__ import annotations

import json
from typing import TYPE_CHECKING, Any

import pytest
from django.test import RequestFactory

from django_glue import Glue, GlueOperation
from django_glue.exceptions import GlueAccessError, GlueAuthorizationError, GlueRequestError
from django_glue.glue.components import Component
from django_glue.glue.listener import GlueEventScope, GlueListener
from django_glue.glue.policy import GluePolicy
from django_glue.resolver.attribute_call.context import (
    AddressedObjectEntry,
    AttributeCall,
    AttributeCallBatchContext,
    ReceiverEntry,
)
from django_glue.resolver.attribute_call.resolver import GlueAttributeCallResolver
from django_glue.tests.glue.test_callable_parameters import call_context
from test_project.gorilla.components import CounterCardComponent
from test_project.gorilla.forms import KeeperNoteForm

if TYPE_CHECKING:
    from django.http import HttpRequest


def _next_request(mock_request: HttpRequest) -> HttpRequest:
    request = RequestFactory().post('/__dg__/callable_attribute/')
    request.session = mock_request.session
    return request


def _receive(
    component: Component,
    events: list[dict[str, Any]],
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    context = call_context(component, '$receive', kwargs={'events': events})
    context.request = _next_request(component.request)
    reconstructed = type(component).from_attribute_call_resolver_context(context)
    return reconstructed.process_attribute_call(context)


class PageEventSenderComponent(Component):
    template = 'glue_template_test.html'
    greeting = 'sender'
    changed = Glue.event()

    @Glue.attr(required_access=Glue.Access.CHANGE, skip_rerender=True)
    def trigger(self, value: str = 'ok') -> str:
        self.changed(value=value)
        return value


class PageListenerComponent(Component):
    template = 'glue_component_greeting_test.html'
    last_value: str = Glue.attr('', editable=True)
    call_count: int = Glue.attr(0, editable=True)

    @property
    def greeting(self) -> str:
        return f'{self.last_value}:{self.call_count}'

    @Glue.listener(PageEventSenderComponent.changed, scope=GlueEventScope.PAGE)
    def on_changed(self, event: Glue.ReceivedEvent[PageEventSenderComponent]) -> None:
        self.last_value = event.detail.get('value', '')
        self.call_count += 1


class FormPageListenerComponent(Component):
    template = 'glue_template_test.html'
    heard_from_form: str = Glue.attr('', editable=True)

    @property
    def greeting(self) -> str:
        return self.heard_from_form

    @Glue.listener(KeeperNoteForm.saved, scope=GlueEventScope.PAGE)
    def on_note_saved(self, event: Glue.ReceivedEvent[Any]) -> None:
        self.heard_from_form = event.source.address


class DualScopeListenerComponent(Component):
    template = 'glue_template_test.html'
    log: list[str] = Glue.attr(default_factory=list, editable=True)

    @property
    def greeting(self) -> str:
        return ','.join(self.log)

    @Glue.listener(CounterCardComponent.counted, scope=GlueEventScope.DESCENDANTS)
    def on_descendant(self) -> None:
        self.log = [*self.log, 'descendant']

    @Glue.listener(CounterCardComponent.counted, scope=GlueEventScope.PAGE)
    def on_page(self) -> None:
        self.log = [*self.log, 'page']


class QuietPageListenerComponent(Component):
    template = 'glue_template_test.html'
    greeting = 'quiet'
    observed: list[str] = []

    @Glue.listener(PageEventSenderComponent.changed, scope=GlueEventScope.PAGE, skip_rerender=True)
    def on_changed_quietly(self, event: Glue.ReceivedEvent[PageEventSenderComponent]) -> None:
        self.observed.append(event.detail.get('value', ''))
        if event.detail.get('rerender'):
            self.request_rerender()


class GuardedPageListenerComponent(Component):
    template = 'glue_template_test.html'
    greeting = 'guarded'

    @Glue.listener(
        PageEventSenderComponent.changed,
        required_access=Glue.Access.CHANGE,
        scope=GlueEventScope.PAGE,
    )
    def on_changed(self) -> None:
        pass


class DeniedPageListenerComponent(PageListenerComponent):
    def is_authorized(self, request: HttpRequest, operation: GlueOperation) -> bool:
        _ = request
        return operation.attribute != 'on_changed'


def test_event_scope_enum_values() -> None:
    assert GlueEventScope.DESCENDANTS == 'descendants'
    assert GlueEventScope.PAGE == 'page'


def test_listener_and_glue_listener_validate_scope() -> None:
    with pytest.raises(TypeError, match='GlueEventScope'):
        Glue.listener(PageEventSenderComponent.changed, scope='page')  # type: ignore[arg-type]

    def handler(self: Any) -> None:
        pass

    with pytest.raises(TypeError, match='GlueEventScope'):
        GlueListener(
            handler,
            (PageEventSenderComponent.changed,),
            required_access=Glue.Access.VIEW,
            skip_rerender=False,
            scope='descendants',  # type: ignore[arg-type]
        )


def test_static_data_publishes_page_listeners_and_descendant_listeners_separately(
    mock_request: HttpRequest,
) -> None:
    page_only = Glue.object(mock_request, PageListenerComponent())
    dual = Glue.object(mock_request, DualScopeListenerComponent())

    page_static = page_only.get_static_data()
    assert page_static['page_listeners'] == [PageEventSenderComponent.changed.identity]
    assert 'listeners' not in page_static

    dual_static = dual.get_static_data()
    assert dual_static['listeners'] == [CounterCardComponent.counted.identity]
    assert dual_static['page_listeners'] == [CounterCardComponent.counted.identity]


def test_reacting_events_routes_page_listeners_regardless_of_ancestry(
    mock_request: HttpRequest,
) -> None:
    page_listener = Glue.object(mock_request, PageListenerComponent())
    sender = Glue.object(mock_request, PageEventSenderComponent())

    reacting = PageListenerComponent.reacting_events(
        page_listener.policy,
        sender.policy,
        [PageEventSenderComponent.changed.identity],
    )

    assert reacting == [PageEventSenderComponent.changed.identity]


def test_page_scoped_listener_receives_event_from_non_descendant_component(
    mock_request: HttpRequest,
) -> None:
    listener = Glue.object(mock_request, PageListenerComponent())
    sender = Glue.object(mock_request, PageEventSenderComponent())

    entry, _ = _receive(
        listener,
        [{
            'event': PageEventSenderComponent.changed.identity,
            'source_token': sender.policy.token,
            'detail': {'value': 'hello'},
        }],
    )

    snapshot = GluePolicy.from_token(entry['policy_token']).state_snapshot
    assert snapshot['last_value'] == 'hello'
    assert snapshot['call_count'] == 1
    assert 'hello:1' in entry['html']


def test_page_scoped_listener_receives_event_from_non_component_glue_object(
    mock_request: HttpRequest,
) -> None:
    listener = Glue.object(mock_request, FormPageListenerComponent())
    form = Glue.form(
        request=mock_request,
        unique_name='keeper_note',
        target=KeeperNoteForm(),
        access=Glue.Access.ADD,
    )

    entry, _ = _receive(
        listener,
        [{
            'event': KeeperNoteForm.saved.identity,
            'source_token': form.policy.token,
            'detail': {},
        }],
    )

    snapshot = GluePolicy.from_token(entry['policy_token']).state_snapshot
    assert snapshot['heard_from_form'] == form.address


def test_dual_scope_component_runs_only_page_listener_for_stranger_and_both_for_descendant(
    mock_request: HttpRequest,
) -> None:
    dual = Glue.object(mock_request, DualScopeListenerComponent())
    stranger = Glue.object(mock_request, CounterCardComponent(start=1))
    descendant_card = CounterCardComponent(start=2)
    descendant_card._ancestors = (dual.address,)
    descendant = Glue.object(mock_request, descendant_card)

    stranger_entry, _ = _receive(
        dual,
        [{
            'event': CounterCardComponent.counted.identity,
            'source_token': stranger.policy.token,
            'detail': {},
        }],
    )
    assert GluePolicy.from_token(stranger_entry['policy_token']).state_snapshot['log'] == ['page']

    descendant_entry, _ = _receive(
        dual,
        [{
            'event': CounterCardComponent.counted.identity,
            'source_token': descendant.policy.token,
            'detail': {},
        }],
    )
    assert GluePolicy.from_token(descendant_entry['policy_token']).state_snapshot['log'] == [
        'descendant',
        'page',
    ]


def test_page_scoped_listener_respects_skip_rerender_and_request_rerender(
    mock_request: HttpRequest,
) -> None:
    QuietPageListenerComponent.observed = []
    listener = Glue.object(mock_request, QuietPageListenerComponent())
    sender = Glue.object(mock_request, PageEventSenderComponent())

    quiet_entry, _ = _receive(
        listener,
        [{
            'event': PageEventSenderComponent.changed.identity,
            'source_token': sender.policy.token,
            'detail': {'value': 'a', 'rerender': False},
        }],
    )
    assert 'html' not in quiet_entry
    assert QuietPageListenerComponent.observed == ['a']

    rerender_entry, _ = _receive(
        listener,
        [{
            'event': PageEventSenderComponent.changed.identity,
            'source_token': sender.policy.token,
            'detail': {'value': 'b', 'rerender': True},
        }],
    )
    assert 'html' in rerender_entry
    assert QuietPageListenerComponent.observed == ['a', 'b']


def test_page_scoped_listener_enforces_required_access_and_is_authorized(
    mock_request: HttpRequest,
) -> None:
    guarded = Glue.object(mock_request, GuardedPageListenerComponent())
    denied = Glue.object(mock_request, DeniedPageListenerComponent())
    sender = Glue.object(mock_request, PageEventSenderComponent())
    event = {
        'event': PageEventSenderComponent.changed.identity,
        'source_token': sender.policy.token,
        'detail': {},
    }

    with pytest.raises(GlueAccessError):
        _receive(guarded, [event])

    with pytest.raises(GlueAuthorizationError, match="attribute 'on_changed'"):
        _receive(denied, [event])


@pytest.mark.django_db
def test_page_scoped_listener_receives_piggybacked_event_via_resolver(
    mock_request: HttpRequest,
) -> None:
    sender = Glue.object(mock_request, PageEventSenderComponent(access=Glue.Access.CHANGE))
    listener = Glue.object(mock_request, PageListenerComponent())

    context = AttributeCallBatchContext.model_construct(
        request=_next_request(mock_request),
        entries=[
            AddressedObjectEntry(
                address=sender.address,
                policy_token=sender.policy.token,
                call=AttributeCall(attribute='trigger', kwargs={'value': 'synced'}),
                receivers=[
                    ReceiverEntry(address=listener.address, policy_token=listener.policy.token),
                ],
            ),
        ],
        resolved_origins={},
    )

    response = GlueAttributeCallResolver()._resolve_json_response_from_context(context)
    objects = json.loads(response.content)['objects']
    receiver_entry = next(item for item in objects if item['address'] == listener.address)
    assert 'synced:1' in receiver_entry['html']


def test_receive_rejects_unhandled_event_even_with_page_listeners_present(
    mock_request: HttpRequest,
) -> None:
    listener = Glue.object(mock_request, PageListenerComponent())
    card = Glue.object(mock_request, CounterCardComponent(start=1))

    with pytest.raises(GlueRequestError, match='neither re-renders on nor listens for'):
        _receive(
            listener,
            [{
                'event': CounterCardComponent.counted.identity,
                'source_token': card.policy.token,
                'detail': {},
            }],
        )
