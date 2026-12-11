from __future__ import annotations

import re
from html import unescape
from typing import TYPE_CHECKING, Any

import pytest
from django.test import RequestFactory
from pydantic import ValidationError

from django_glue import Glue
from django_glue.glue.components import Component
from django_glue.glue.components.root import html_digest, inject_component_root
from django_glue.glue.policy import GluePolicy
from django_glue.resolver.attribute_call.context import AddressedObjectEntry
from django_glue.tests.glue.test_callable_parameters import call_context
from test_project.gorilla.forms import GorillaNameForm

if TYPE_CHECKING:
    from django.http import HttpRequest

    from django_glue.response import GlueResponse


class PlainChildComponent(Component):
    template = 'glue_template_test.html'
    greeting = 'child'


class ConditionalRerenderComponent(Component):
    template = 'glue_component_greeting_test.html'
    label: str = Glue.attr('initial', editable=True)
    session_counter: int = Glue.SessionAttr(0)
    visible: str = 'static'

    @property
    def greeting(self) -> str:
        return f'{self.visible}:{self.label}'

    @Glue.attr(required_access=Glue.Access.CHANGE, skip_rerender=True)
    def quiet_noop(self) -> str:
        return 'ok'

    @Glue.attr(required_access=Glue.Access.CHANGE, skip_rerender=True)
    def request_render_without_retained_change(self) -> str:
        self.request_rerender()
        return 'rerendered'

    @Glue.attr(required_access=Glue.Access.CHANGE)
    def bump_session_without_changing_html(self) -> int:
        self.session_counter += 1
        return self.session_counter

    @Glue.attr(required_access=Glue.Access.CHANGE)
    def update_label(self, value: str) -> str:
        self.label = value
        return value

    @Glue.attr(required_access=Glue.Access.CHANGE)
    def open_child(self, force_rerender: bool = False) -> PlainChildComponent:
        if force_rerender:
            self.request_rerender()
        return PlainChildComponent()

    @Glue.attr(required_access=Glue.Access.CHANGE)
    def redirect_even_if_requested(self) -> GlueResponse:
        self.request_rerender()
        self.label = 'changed-before-redirect'
        return Glue.RedirectResponse('gorilla:list')


class DownloadEffectComponent(Component):
    template = 'glue_template_test.html'
    greeting = 'download'
    emit_download: bool = True

    def _effects_payload(
        self,
        response: GlueResponse,
        introduced: list[dict[str, Any]],
    ) -> dict[str, Any]:
        effects = super()._effects_payload(response, introduced)
        if self.emit_download:
            effects['download'] = {'url': '/report.csv', 'filename': 'report.csv'}
        return effects

    @Glue.attr(required_access=Glue.Access.CHANGE)
    def export(self, force_rerender: bool = False) -> str:
        if force_rerender:
            self.request_rerender()
        return 'exported'


class RenderIntroducesChildComponent(Component):
    template = 'glue_template_test.html'
    greeting = 'host'

    @Glue.attr(required_access=Glue.Access.CHANGE)
    def trigger(self) -> None:
        pass

    @Glue.attr(required_access=Glue.Access.VIEW)
    def render(self) -> GlueResponse:
        from django_glue.glue.context import GlueContextManager  # noqa: PLC0415

        GlueContextManager(self.request).add_glue(PlainChildComponent())
        return super().render()


class OptionalChildRenderComponent(Component):
    template = 'glue_template_test.html'
    greeting = 'host'
    include_child: bool = Glue.attr(default=False, editable=True)

    @Glue.child
    def panel(self) -> PlainChildComponent | None:
        return PlainChildComponent() if self.include_child else None

    @Glue.attr(required_access=Glue.Access.CHANGE)
    def show_panel(self) -> None:
        self.include_child = True


def _call(
    component: Component,
    attribute: str,
    *,
    kwargs: dict[str, Any] | None = None,
    html_hash: str | None = None,
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    next_request = RequestFactory().post('/__dg__/callable_attribute/')
    next_request.session = component.request.session
    context = call_context(component, attribute, kwargs=kwargs or {}).model_copy(
        update={'request': next_request, 'html_hash': html_hash},
    )
    reconstructed = type(component).from_attribute_call_resolver_context(context)
    return reconstructed.process_attribute_call(context)


def test_html_digest_is_deterministic_16_char_hex_and_tracks_changes() -> None:
    digest_a = html_digest('<div>hello</div>')
    digest_b = html_digest('<div>hello</div>')
    digest_c = html_digest('<div>world</div>')

    assert len(digest_a) == 16
    assert re.fullmatch(r'[0-9a-f]{16}', digest_a)
    assert digest_a == digest_b
    assert digest_a != digest_c


def test_inject_component_root_computes_hash_before_injecting_attributes() -> None:
    raw = '<div class="box">content</div>'
    expected = html_digest(raw)

    injected = inject_component_root(raw, 'box#1', 'box.html', [{'address': 'box#1'}])

    match = re.search(r'data-glue-html-hash="([^"]+)"', injected)
    assert match is not None
    assert unescape(match.group(1)) == expected
    assert 'data-glue-address="box#1"' in injected
    assert 'data-glue-objects=' in injected


def test_component_render_stores_last_render_html_hash_and_embeds_attribute(
    mock_request: HttpRequest,
) -> None:
    component = Glue.object(mock_request, ConditionalRerenderComponent())

    response = component.render()

    assert component._last_render_html_hash is not None
    assert f'data-glue-html-hash="{component._last_render_html_hash}"' in response.html


def test_context_models_accept_html_hash_and_enforce_max_length() -> None:
    entry = AddressedObjectEntry(
        address='comp#1',
        policy_token='tok',  # noqa: S106
        html_hash='a' * 64,
    )
    assert entry.html_hash == 'a' * 64

    with pytest.raises(ValidationError):
        AddressedObjectEntry(
            address='comp#1',
            policy_token='tok',  # noqa: S106
            html_hash='a' * 65,
        )


def test_request_rerender_overrides_skip_rerender(mock_request: HttpRequest) -> None:
    component = Glue.object(mock_request, ConditionalRerenderComponent(access=Glue.Access.CHANGE))

    quiet_entry, _ = _call(component, 'quiet_noop')
    assert 'html' not in quiet_entry

    forced_entry, _ = _call(component, 'request_render_without_retained_change')
    assert 'html' in forced_entry
    assert 'html_hash' in forced_entry
    assert 'policy_token' not in forced_entry


def test_request_rerender_overrides_glue_return_skip_unless_redirect(
    mock_request: HttpRequest,
) -> None:
    component = Glue.object(mock_request, ConditionalRerenderComponent(access=Glue.Access.CHANGE))

    skipped_entry, _ = _call(component, 'open_child', kwargs={'force_rerender': False})
    assert 'html' not in skipped_entry

    rerendered_entry, _ = _call(component, 'open_child', kwargs={'force_rerender': True})
    assert 'html' in rerendered_entry
    assert 'html_hash' in rerendered_entry

    redirect_entry, _ = _call(component, 'redirect_even_if_requested')
    assert 'html' not in redirect_entry
    assert 'html_hash' not in redirect_entry
    assert redirect_entry['effects']['redirect']['url'] == '/'


def test_download_effect_skips_rerender_unless_requested(mock_request: HttpRequest) -> None:
    component = Glue.object(mock_request, DownloadEffectComponent(access=Glue.Access.CHANGE))

    skipped_entry, _ = _call(component, 'export', kwargs={'force_rerender': False})
    assert 'html' not in skipped_entry
    assert skipped_entry['effects']['download']['filename'] == 'report.csv'

    rerendered_entry, _ = _call(component, 'export', kwargs={'force_rerender': True})
    assert 'html' in rerendered_entry
    assert 'html_hash' in rerendered_entry


def test_rerender_omits_html_when_html_hash_matches_and_propagates_metadata(
    mock_request: HttpRequest,
) -> None:
    component = Glue.object(mock_request, ConditionalRerenderComponent(access=Glue.Access.CHANGE))
    component.render()
    initial_hash = component._last_render_html_hash
    assert initial_hash is not None

    entry, introduced = _call(
        component,
        'bump_session_without_changing_html',
        html_hash=initial_hash,
    )

    assert introduced == []
    assert 'html' not in entry
    assert 'html_hash' not in entry
    assert entry['computed_data']['values']['session_counter'] == 1


def test_rerender_includes_html_and_new_hash_when_html_changes(
    mock_request: HttpRequest,
) -> None:
    component = Glue.object(mock_request, ConditionalRerenderComponent(access=Glue.Access.CHANGE))
    component.render()
    initial_hash = component._last_render_html_hash

    entry, _ = _call(
        component,
        'update_label',
        kwargs={'value': 'updated'},
        html_hash=initial_hash,
    )

    assert 'html' in entry
    assert 'static:updated' in entry['html']
    assert 'html_hash' in entry
    assert entry['html_hash'] != initial_hash
    assert GluePolicy.from_token(entry['policy_token']).state_snapshot['label'] == 'updated'


def test_rerender_keeps_html_when_hash_matches_but_render_introduced_children(
    mock_request: HttpRequest,
) -> None:
    optional = Glue.object(mock_request, OptionalChildRenderComponent(access=Glue.Access.CHANGE))
    optional.render()
    optional_hash = optional._last_render_html_hash

    optional_entry, optional_introduced = _call(optional, 'show_panel', html_hash=optional_hash)
    assert len(optional_introduced) == 1
    assert 'html' not in optional_entry

    render_intro = Glue.object(
        mock_request,
        RenderIntroducesChildComponent(access=Glue.Access.CHANGE),
    )
    render_intro.render()
    intro_hash = render_intro._last_render_html_hash

    intro_entry, render_introduced = _call(render_intro, 'trigger', html_hash=intro_hash)
    assert len(render_introduced) == 1
    assert 'html' in intro_entry
    assert 'html_hash' in intro_entry


def test_rerender_omits_html_when_writable_child_is_read_in_template_and_hash_matches(
    mock_request: HttpRequest,
) -> None:
    class WritableChildTemplateComponent(Component):
        template = 'glue_component_greeting_test.html'

        @Glue.child(access=Glue.Access.CHANGE)
        def name_form(self) -> GorillaNameForm:
            return GorillaNameForm(initial={'name': 'Koko'})

        @property
        def greeting(self) -> str:
            return str(self.name_form.initial.get('name') or self.name_form.data.get('name') or '')

        @Glue.attr(required_access=Glue.Access.CHANGE)
        def noop(self) -> None:
            pass

    host = Glue.object(mock_request, WritableChildTemplateComponent(access=Glue.Access.CHANGE))
    host.render()
    digest = host._last_render_html_hash
    child_entry = host._serialized_child_entries()[0]

    next_request = RequestFactory().post('/__dg__/callable_attribute/')
    next_request.session = mock_request.session
    ctx = call_context(host, None).model_copy(
        update={
            'request': next_request,
            'html_hash': digest,
            'child_submissions': {'name_form': {'policy_token': child_entry['policy_token'], 'updates': {}}},
        },
    )
    reconstructed = WritableChildTemplateComponent.from_attribute_call_resolver_context(ctx)
    entry, introduced = reconstructed.process_attribute_call(ctx)

    assert 'html' not in entry
    assert 'html_hash' not in entry
    assert any(item['address'] == child_entry['address'] for item in introduced)


@pytest.mark.django_db
def test_adr_044_receiver_omits_html_when_html_hash_matches(mock_request: HttpRequest) -> None:
    import json
    from django_glue.resolver.attribute_call.context import (
        AttributeCall,
        AttributeCallBatchContext,
        ReceiverEntry,
    )
    from django_glue.resolver.attribute_call.resolver import GlueAttributeCallResolver

    class ReceiverSenderComponent(Component):
        template = 'glue_template_test.html'
        greeting = 'sender'
        changed = Glue.event()

        @Glue.attr(required_access=Glue.Access.CHANGE, skip_rerender=True)
        def fire(self) -> str:
            self.changed()
            return 'fired'

    class ReceiverSiblingComponent(Component):
        template = 'glue_component_greeting_test.html'
        greeting = 'unchanged-sibling'

        @Glue.listener(ReceiverSenderComponent.changed, scope=Glue.EventScope.PAGE)
        def on_changed(self) -> None:
            pass

    sender = Glue.object(mock_request, ReceiverSenderComponent(access=Glue.Access.CHANGE))
    sibling = Glue.object(mock_request, ReceiverSiblingComponent())
    sibling.render()
    sibling_hash = sibling._last_render_html_hash

    req = RequestFactory().post('/__dg__/callable_attribute/')
    req.session = mock_request.session
    batch_context = AttributeCallBatchContext.model_construct(
        request=req,
        entries=[
            AddressedObjectEntry(
                address=sender.address,
                policy_token=sender.policy.token,
                call=AttributeCall(attribute='fire', kwargs={}),
                receivers=[
                    ReceiverEntry(
                        address=sibling.address,
                        policy_token=sibling.policy.token,
                        html_hash=sibling_hash,
                    ),
                ],
            ),
        ],
        resolved_origins={},
    )
    response = GlueAttributeCallResolver()._resolve_json_response_from_context(batch_context)
    objects = json.loads(response.content)['objects']
    sibling_entry = next(item for item in objects if item['address'] == sibling.address)
    assert 'html' not in sibling_entry
    assert 'html_hash' not in sibling_entry


def test_direct_render_call_includes_html_hash(mock_request: HttpRequest) -> None:
    component = Glue.object(mock_request, ConditionalRerenderComponent())

    ctx = call_context(component, 'render')
    entry, _ = Component.from_attribute_call_resolver_context(ctx).process_attribute_call(ctx)

    match = re.search(r'data-glue-html-hash="([^"]+)"', entry['html'])
    assert match is not None
    assert entry['html_hash'] == unescape(match.group(1))
