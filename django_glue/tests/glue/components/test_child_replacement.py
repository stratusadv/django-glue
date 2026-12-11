from __future__ import annotations

import re
from typing import TYPE_CHECKING, Any

from django import forms

from django_glue import Glue, GlueOperation
from django_glue.glue import address
from django_glue.glue.children import GlueChildBinder
from django_glue.glue.components import Component
from django_glue.glue.policy import GluePolicy
from django_glue.tests.glue.test_callable_parameters import call_context
from test_project.fight.forms import ContactPromoterForm
from test_project.gorilla.forms import SkillForm

if TYPE_CHECKING:
    from django.http import HttpRequest


class SimpleChildComponent(Component):
    template = 'glue_template_test.html'
    greeting = 'simple'


class DeniedReplacementChildComponent(SimpleChildComponent):
    def is_authorized(self, request: HttpRequest, operation: GlueOperation) -> bool:
        _ = request, operation
        return False


class BinderSlotComponent(Component):
    template = 'glue_template_test.html'
    greeting = 'owner'
    child_factory: Any = None
    nullable_factory: Any = None
    denied_factory: Any = None

    def __init__(self, **kwargs: Any) -> None:
        super().__init__(**kwargs)
        self.child_calls = 0
        self.nullable_calls = 0
        self.child_factory = SimpleChildComponent
        self.nullable_factory = SimpleChildComponent
        self.denied_factory = DeniedReplacementChildComponent

    @Glue.child
    def slot(self) -> SimpleChildComponent:
        self.child_calls += 1
        return self.child_factory()

    @Glue.child
    def maybe(self) -> SimpleChildComponent | None:
        self.nullable_calls += 1
        return None if self.nullable_factory is None else self.nullable_factory()

    @Glue.child
    def guarded(self) -> SimpleChildComponent:
        return self.denied_factory()


class NoteForm(forms.Form):
    title = forms.CharField()


class NoteRowFormSet(Glue.FormSet):
    form_class = SkillForm
    min_num = 1


class ReplaceableChildrenHost(Component):
    template = 'glue_component_greeting_test.html'
    title_seed: str = Glue.attr('First', editable=True)
    show_optional: bool = Glue.attr(default=True, editable=True)

    @property
    def greeting(self) -> str:
        note = self.note
        note_title = note.initial.get('title', '') if note is not None else ''
        return f'{self.title_seed}:{note_title}'

    @Glue.child
    def note(self) -> Glue.Form:
        return Glue.form(
            target=NoteForm(initial={'title': self.title_seed}),
            access=Glue.Access.CHANGE,
        )

    @Glue.child
    def readonly_note(self) -> Glue.Form:
        return Glue.form(
            target=NoteForm(initial={'title': 'Locked'}),
            access=Glue.Access.VIEW,
        )

    @Glue.child
    def optional_contact(self) -> Glue.Form | None:
        if not self.show_optional:
            return None
        return Glue.form(target=ContactPromoterForm(), access=Glue.Access.CHANGE)

    @Glue.child
    def skills(self) -> Glue.FormSet:
        return NoteRowFormSet(initial=[{'name': self.title_seed}], access=Glue.Access.CHANGE)


def _child_tokens(component: Component) -> dict[str, str]:
    return {
        entry['address']: entry['policy_token']
        for entry in component._serialized_child_entries()
    }


def test_replaced_child_address_uses_r_prefixed_quoted_item_key() -> None:
    addr_a = address.replaced_child('host#abc', 'filters')
    addr_b = address.replaced_child('host#abc', 'filters')

    assert re.fullmatch(r'host#abc\["r[0-9a-f]{16}:filters"\]', addr_a)
    assert not addr_a.startswith('host#abc.filters')
    assert addr_a != addr_b


def test_binder_replaces_non_nullable_and_nullable_slots_without_touching_live_slots(
    mock_request: HttpRequest,
) -> None:
    component = Glue.object(mock_request, BinderSlotComponent())
    component.denied_factory = SimpleChildComponent
    live = {
        'slot': f'{component.address}.slot',
        'maybe': f'{component.address}.maybe',
        'guarded': f'{component.address}.guarded',
    }

    bound = GlueChildBinder(component, component._attribute_registry).bind(
        live_children=live,
        replaced=('slot',),
    )
    by_path = {item.path: item for item in bound}

    assert component.child_calls == 1
    assert component.nullable_calls == 1
    assert by_path['slot'].glue_object is not None
    assert re.fullmatch(
        rf'{re.escape(component.address)}\["r[0-9a-f]{{16}}:slot"\]',
        by_path['slot'].address,
    )
    # Non-replaced live children keep their existing addresses without re-introduction.
    assert by_path['maybe'].address == live['maybe']
    assert by_path['maybe'].glue_object is None
    assert by_path['guarded'].address == live['guarded']
    assert by_path['guarded'].glue_object is None


def test_binder_keeps_previously_replaced_nullable_child_when_not_replaced(
    mock_request: HttpRequest,
) -> None:
    component = Glue.object(mock_request, BinderSlotComponent())
    replaced_addr = address.replaced_child(component.address, 'maybe')
    live = {
        'slot': f'{component.address}.slot',
        'maybe': replaced_addr,
        'guarded': f'{component.address}.guarded',
    }

    bound = GlueChildBinder(component, component._attribute_registry).bind(live_children=live)
    by_path = {item.path: item for item in bound}

    assert by_path['maybe'].address == replaced_addr
    assert by_path['maybe'].glue_object is None


def test_binder_returns_empty_when_replaced_nullable_returns_none_or_unauthorized(
    mock_request: HttpRequest,
) -> None:
    component = Glue.object(mock_request, BinderSlotComponent())
    component.nullable_factory = None
    live = {
        'slot': f'{component.address}.slot',
        'maybe': f'{component.address}.maybe',
        'guarded': f'{component.address}.guarded',
    }

    bound = GlueChildBinder(component, component._attribute_registry).bind(
        live_children=live,
        replaced=('maybe', 'guarded'),
    )
    by_path = {item.path: item for item in bound}

    assert 'maybe' not in by_path
    assert 'guarded' not in by_path
    assert by_path['slot'].address == live['slot']


def test_rerendered_drops_stale_submissions_and_forwards_replaced_children(
    mock_request: HttpRequest,
) -> None:
    host = Glue.object(mock_request, ReplaceableChildrenHost(access=Glue.Access.CHANGE))
    tokens = _child_tokens(host)
    old_note_addr = host.policy.children['note']
    old_readonly_addr = host.policy.children['readonly_note']
    old_optional_addr = host.policy.children['optional_contact']
    skills_addr = host.policy.children['skills']
    skills_token = tokens[skills_addr]
    [row_key] = GluePolicy.from_token(skills_token).children
    row_addr = GluePolicy.from_token(skills_token).children[row_key]

    context = call_context(host, 'render').model_copy(
        update={
            'child_submissions': {
                'note': {'policy_token': tokens[old_note_addr], 'updates': {'title': 'Stale'}},
                'readonly_note': {'policy_token': tokens[old_readonly_addr], 'updates': {}},
                'optional_contact': {'policy_token': tokens[old_optional_addr], 'updates': {}},
                'skills': {
                    'policy_token': skills_token,
                    'updates': {},
                    'forms': {
                        row_key: {'policy_token': tokens[row_addr], 'updates': {'name': 'Jab'}},
                    },
                },
            },
        },
    )
    rebuilt = ReplaceableChildrenHost.from_attribute_call_resolver_context(context)
    rebuilt.title_seed = 'Second'
    rebuilt.show_optional = False
    rebuilt._replaced_children = {'note', 'readonly_note', 'optional_contact'}
    rebuilt.__dict__['_bound_children'] = rebuilt._bind_children(
        live_children=host.policy.children,
    )
    introduced = rebuilt._serialized_child_entries()

    # Replaced note gets a fresh r-prefixed address, optional_contact is removed.
    new_note_addr = rebuilt.policy.children['note']
    assert new_note_addr != old_note_addr
    assert '["r' in new_note_addr
    assert 'optional_contact' not in rebuilt.policy.children

    next_submissions = rebuilt._next_render_child_submissions(context)
    assert 'optional_contact' not in next_submissions
    # VIEW-only replaced child is not forwarded as a writable submission.
    assert 'readonly_note' not in next_submissions
    # Non-replaced live slot preserves its valid submission.
    assert next_submissions['skills']['policy_token'] == skills_token
    # Newly replaced writable slot carries its fresh successor token, not the stale one.
    forwarded_note_policy = GluePolicy.from_token(next_submissions['note']['policy_token'])
    assert forwarded_note_policy.address == new_note_addr
    assert next_submissions['note']['updates'] == {}

    entry, _ = rebuilt._rerendered(
        {
            'address': rebuilt.address,
            'policy_token': rebuilt.policy.token,
            'result': None,
            'effects': {'messages': []},
        },
        introduced,
        context,
    )
    assert 'Second:Second' in entry['html']
    assert GluePolicy.from_token(entry['policy_token']).children['note'] == new_note_addr


def test_next_render_child_submissions_preserves_live_submissions_and_replaces_selected(
    mock_request: HttpRequest,
) -> None:
    host = Glue.object(mock_request, ReplaceableChildrenHost(access=Glue.Access.CHANGE))
    tokens = _child_tokens(host)
    context = call_context(host, 'render').model_copy(
        update={
            'child_submissions': {
                'note': {'policy_token': 'not-a-valid-token', 'updates': {}},
                'optional_contact': {'policy_token': tokens[host.policy.children['optional_contact']], 'updates': {}},
                'skills': {'policy_token': tokens[host.policy.children['skills']], 'updates': {}},
            },
        },
    )
    rebuilt = ReplaceableChildrenHost.from_attribute_call_resolver_context(context)
    rebuilt.title_seed = 'ReplacedSet'
    rebuilt.show_optional = False
    rebuilt._replaced_children = {'skills'}
    rebuilt.__dict__['_bound_children'] = rebuilt._bind_children(
        live_children=host.policy.children,
    )
    rebuilt._serialized_child_entries()

    next_submissions = rebuilt._next_render_child_submissions(context)

    # Unreplaced live slots keep their submission so _submitted_child validates it.
    assert next_submissions['note'] == {'policy_token': 'not-a-valid-token', 'updates': {}}
    # Removed nullable slot is dropped.
    assert 'optional_contact' not in next_submissions
    assert 'skills' in next_submissions
    assert 'forms' in next_submissions['skills']
    skills_policy = GluePolicy.from_token(next_submissions['skills']['policy_token'])
    assert skills_policy.address == rebuilt.policy.children['skills']


def test_replace_child_via_callable_rebinds_slot_and_preserves_unreplaced_children(
    request_factory: Any,
    mock_request: HttpRequest,
) -> None:
    import json
    from django_glue.resolver.attribute_call.resolver import GlueAttributeCallResolver

    class DynamicHost(ReplaceableChildrenHost):
        @Glue.attr(required_access=Glue.Access.CHANGE)
        def switch_title(self, new_title: str) -> str:
            self.title_seed = new_title
            self.replace_child('note')
            # Reading self.note after replace_child sees the newly initialized child.
            return self.note.initial['title']

    host = Glue.object(mock_request, DynamicHost(access=Glue.Access.CHANGE))
    tokens = _child_tokens(host)
    old_note_addr = host.policy.children['note']

    request = request_factory.post(
        '/__dg__/callable_attribute/',
        data={
            'objects': json.dumps([
                {
                    'address': host.address,
                    'policy_token': host.policy.token,
                    'updates': {},
                    'call': {'attribute': 'switch_title', 'kwargs': {'new_title': 'Updated'}},
                    'child_submissions': {
                        'note': {'policy_token': tokens[old_note_addr], 'updates': {'title': 'OldDraft'}},
                    },
                },
            ]),
        },
    )
    request.session = mock_request.session
    response = GlueAttributeCallResolver.as_view()(request)
    assert response.status_code == 200
    payload = json.loads(response.content)
    host_entry = payload['objects'][0]

    assert host_entry['result'] == 'Updated'
    assert 'Updated:Updated' in host_entry['html']
    new_note_addr = GluePolicy.from_token(host_entry['policy_token']).children['note']
    assert new_note_addr != old_note_addr
    introduced_addrs = {item['address'] for item in payload['objects'][1:]}
    assert new_note_addr in introduced_addrs


def test_keyed_child_addresses_and_matching_rules() -> None:
    addr_str = address.keyed_child('host#abc', 'config_form', '1')
    addr_int = address.keyed_child('host#abc', 'config_form', 1)
    assert re.fullmatch(r'host#abc\["k[0-9a-f]{16}:config_form"\]', addr_str)
    assert addr_str != addr_int
    assert address.matches_child_key(addr_str, 'host#abc', 'config_form', '1') is True
    assert address.matches_child_key(addr_str, 'host#abc', 'config_form', 1) is False
    assert address.matches_child_key('host#abc.config_form', 'host#abc', 'config_form', '1') is False

    tuple_addr = address.keyed_child('host#abc', 'config_form', ('slack', 42))
    assert address.matches_child_key(tuple_addr, 'host#abc', 'config_form', ('slack', 42)) is True
    assert address.matches_child_key(tuple_addr, 'host#abc', 'config_form', ('slack', 43)) is False

    skill_a = SkillForm.Meta.model(pk=11, name='A')
    skill_b = SkillForm.Meta.model(pk=12, name='B')
    model_addr = address.keyed_child('host#abc', 'config_form', skill_a)
    assert address.matches_child_key(model_addr, 'host#abc', 'config_form', skill_a) is True
    assert address.matches_child_key(model_addr, 'host#abc', 'config_form', skill_b) is False

    replaced_keyed = address.replaced_child('host#abc', 'config_form', key='slack')
    assert re.fullmatch(r'host#abc\["r[0-9a-f]{16}:k[0-9a-f]{16}:config_form"\]', replaced_keyed)
    assert address.matches_child_key(replaced_keyed, 'host#abc', 'config_form', 'slack') is True
    assert address.matches_child_key(replaced_keyed, 'host#abc', 'config_form', 'github') is False


def test_keyed_child_decorator_rejects_invalid_keys() -> None:
    import pytest

    for bad_path in ('', 'bad-name', 'a..b', '1invalid'):
        with pytest.raises(ValueError, match='key path'):
            class _BadPathHost(Component):
                template = 'glue_template_test.html'

                @Glue.child(key=bad_path)
                def child_form(self) -> NoteForm:
                    return NoteForm()

    with pytest.raises(ValueError, match='tuple key cannot be empty'):
        class _EmptyTupleHost(Component):
            template = 'glue_template_test.html'

            @Glue.child(key=())
            def child_form(self) -> NoteForm:
                return NoteForm()

    with pytest.raises(TypeError, match='tuple key entries'):
        class _BadTupleHost(Component):
            template = 'glue_template_test.html'

            @Glue.child(key=(123,))  # type: ignore[arg-type]
            def child_form(self) -> NoteForm:
                return NoteForm()

    with pytest.raises(TypeError, match='key must be'):
        class _BadTypeHost(Component):
            template = 'glue_template_test.html'

            @Glue.child(key=123)  # type: ignore[arg-type]
            def child_form(self) -> NoteForm:
                return NoteForm()


def test_keyed_child_keeps_live_child_until_key_changes_for_bare_glue_and_nullable_forms(
    mock_request: HttpRequest,
) -> None:
    class _MetaBox:
        def __init__(self, code: str) -> None:
            self.code = code

    class KeyedHost(Component):
        template = 'glue_component_greeting_test.html'
        platform: str = Glue.attr('slack', editable=True)
        mode: str = Glue.attr('oauth', editable=True)
        enabled: bool = Glue.attr(default=True, editable=True)

        def __init__(self, **kwargs: Any) -> None:
            super().__init__(**kwargs)
            self.bare_calls = 0

        @property
        def meta(self) -> _MetaBox:
            return _MetaBox(self.platform)

        @property
        def greeting(self) -> str:
            return f'{self.platform}:{self.bare_form.initial.get("title", "")}'

        @Glue.child(key='meta.code', access=Glue.Access.CHANGE)
        def bare_form(self) -> NoteForm:
            self.bare_calls += 1
            return NoteForm(initial={'title': f'Bare:{self.platform}'})

        @Glue.child(key=('platform', 'mode'))
        def tuple_form(self) -> Glue.Form:
            return Glue.form(
                target=NoteForm(initial={'title': f'{self.platform}:{self.mode}'}),
                access=Glue.Access.CHANGE,
            )

        @Glue.child(key=lambda self: (self.platform, self.enabled))
        def nullable_form(self) -> Glue.Form | None:
            if not self.enabled:
                return None
            return Glue.form(
                target=NoteForm(initial={'title': f'Nullable:{self.platform}'}),
                access=Glue.Access.CHANGE,
            )

    host = Glue.object(mock_request, KeyedHost(access=Glue.Access.CHANGE))
    assert '["k' in host.policy.children['bare_form']
    assert '["k' in host.policy.children['tuple_form']
    assert '["k' in host.policy.children['nullable_form']
    assert host.bare_calls == 1

    same_key_bound = GlueChildBinder(host, host._attribute_registry).bind(
        live_children=host.policy.children,
    )
    same_by_path = {item.path: item for item in same_key_bound}
    assert host.bare_calls == 1
    assert same_by_path['bare_form'].glue_object is None
    assert same_by_path['tuple_form'].glue_object is None
    assert same_by_path['bare_form'].address == host.policy.children['bare_form']

    host.platform = 'github'
    host.enabled = False
    changed_bound = GlueChildBinder(host, host._attribute_registry).bind(
        live_children=host.policy.children,
    )
    changed_by_path = {item.path: item for item in changed_bound}
    assert host.bare_calls == 2
    assert changed_by_path['bare_form'].glue_object is not None
    assert changed_by_path['bare_form'].address != host.policy.children['bare_form']
    assert changed_by_path['tuple_form'].address != host.policy.children['tuple_form']
    assert 'nullable_form' not in changed_by_path


def test_keyed_child_auto_replaces_on_key_change_without_replace_child_and_supports_replace_child(
    request_factory: Any,
    mock_request: HttpRequest,
) -> None:
    import json
    from django_glue.resolver.attribute_call.resolver import GlueAttributeCallResolver

    class AutoSwapHost(Component):
        template = 'glue_component_greeting_test.html'
        platform: str = Glue.attr('slack', editable=True)

        @property
        def greeting(self) -> str:
            return f'{self.platform}:{self.config_form.initial.get("title", "")}'

        @Glue.child(key='platform')
        def config_form(self) -> Glue.Form:
            return Glue.form(
                target=NoteForm(initial={'title': f'Form:{self.platform}'}),
                access=Glue.Access.CHANGE,
            )

        @Glue.attr(required_access=Glue.Access.CHANGE)
        def read_then_switch_platform(self, platform: str) -> tuple[str, str]:
            before = self.config_form.cleaned_data.get('title') if self.config_form.is_valid() else ''
            self.platform = platform
            after = self.config_form.initial['title']
            return before, after

        @Glue.attr(required_access=Glue.Access.CHANGE)
        def reset_same_platform(self) -> str:
            self.replace_child('config_form')
            return self.config_form.initial['title']

    host = Glue.object(mock_request, AutoSwapHost(access=Glue.Access.CHANGE))
    tokens = _child_tokens(host)
    slack_addr = host.policy.children['config_form']

    def post_call(target_entry: dict[str, Any]) -> dict[str, Any]:
        req = request_factory.post(
            '/__dg__/callable_attribute/',
            data={'objects': json.dumps([target_entry])},
        )
        req.session = mock_request.session
        resp = GlueAttributeCallResolver.as_view()(req)
        assert resp.status_code == 200
        return json.loads(resp.content)

    # 1) Editable key change on a plain refresh auto-rebinds the child and drops stale draft.
    refresh_payload = post_call({
        'address': host.address,
        'policy_token': host.policy.token,
        'updates': {'platform': 'github'},
        'child_submissions': {
            'config_form': {'policy_token': tokens[slack_addr], 'updates': {'title': 'StaleDraft'}},
        },
    })
    host_entry = refresh_payload['objects'][0]
    github_addr = GluePolicy.from_token(host_entry['policy_token']).children['config_form']
    assert github_addr != slack_addr
    assert 'github:Form:github' in host_entry['html']
    introduced = {entry['address']: entry for entry in refresh_payload['objects'][1:]}
    assert github_addr in introduced
    assert slack_addr not in introduced

    # 2) Imperative replace_child() on a keyed child mints r-nonce:k-hash address that stays stable on same key.
    reset_payload = post_call({
        'address': host.address,
        'policy_token': host_entry['policy_token'],
        'updates': {},
        'call': {'attribute': 'reset_same_platform', 'kwargs': {}},
        'child_submissions': {
            'config_form': {
                'policy_token': introduced[github_addr]['policy_token'],
                'updates': {'title': 'DirtyGithub'},
            },
        },
    })
    reset_host_entry = reset_payload['objects'][0]
    reset_addr = GluePolicy.from_token(reset_host_entry['policy_token']).children['config_form']
    assert reset_addr != github_addr
    assert address.matches_child_key(reset_addr, host.address, 'config_form', 'github') is True
    assert '["r' in reset_addr
    reset_token = next(
        entry['policy_token'] for entry in reset_payload['objects'][1:] if entry['address'] == reset_addr
    )

    # Unchanged key preserves the replaced r-nonce:k-hash slot.
    keep_payload = post_call({
        'address': host.address,
        'policy_token': reset_host_entry['policy_token'],
        'updates': {},
        'child_submissions': {
            'config_form': {'policy_token': reset_token, 'updates': {'title': 'KeptReset'}},
        },
    })
    assert 'policy_token' not in keep_payload['objects'][0]

    # 3) Callable reads old child, then mutates key attribute -> rebinds seamlessly and omits old child from introduced.
    switch_payload = post_call({
        'address': host.address,
        'policy_token': reset_host_entry['policy_token'],
        'updates': {},
        'call': {'attribute': 'read_then_switch_platform', 'kwargs': {'platform': 'linear'}},
        'child_submissions': {
            'config_form': {'policy_token': reset_token, 'updates': {'title': 'LinearPreDraft'}},
        },
    })
    switch_entry = switch_payload['objects'][0]
    assert switch_entry['result'] == ['LinearPreDraft', 'Form:linear']
    linear_addr = GluePolicy.from_token(switch_entry['policy_token']).children['config_form']
    assert linear_addr != reset_addr
    assert 'linear:Form:linear' in switch_entry['html']
    assert {e['address'] for e in switch_payload['objects'][1:]} >= {linear_addr}
    assert reset_addr not in {e['address'] for e in switch_payload['objects'][1:]}


def test_keyed_and_replaced_child_initialized_once_and_nullable_teardown(
    request_factory: Any,
    mock_request: HttpRequest,
) -> None:
    import json
    from django_glue.resolver.attribute_call.resolver import GlueAttributeCallResolver

    class SingleInitHost(ReplaceableChildrenHost):
        platform: str = Glue.attr('slack')
        init_count = 0

        @Glue.child(key='platform')
        def config_form(self) -> NoteForm:
            type(self).init_count += 1
            return NoteForm(initial={'title': f'Form:{self.platform}'})

        @Glue.attr(required_access=Glue.Access.CHANGE)
        def switch_and_error(self, platform: str) -> str:
            self.platform = platform
            self.config_form.add_error('title', 'Validated once')
            return str(self.config_form.errors.get('title'))

        @Glue.attr(required_access=Glue.Access.CHANGE)
        def reset_and_error(self) -> str:
            self.replace_child('config_form')
            self.config_form.add_error('title', 'Replaced error')
            return str(self.config_form.errors.get('title'))

        @Glue.attr(required_access=Glue.Access.CHANGE)
        def drop_optional(self) -> bool:
            # Read while live, then disable nullable child -> must tear down in _bind_children.
            _ = self.optional_contact
            self.show_optional = False
            return True

    def post_call(target_entry: dict[str, Any]) -> dict[str, Any]:
        req = request_factory.post(
            '/__dg__/callable_attribute/',
            data={'objects': json.dumps([target_entry])},
        )
        req.session = mock_request.session
        resp = GlueAttributeCallResolver.as_view()(req)
        assert resp.status_code == 200
        return json.loads(resp.content)

    host = Glue.object(mock_request, SingleInitHost(access=Glue.Access.CHANGE))
    tokens = _child_tokens(host)

    # 1) Key change + add_error runs config_form factory once and preserves errors on wire.
    SingleInitHost.init_count = 0
    switch_payload = post_call({
        'address': host.address,
        'policy_token': host.policy.token,
        'updates': {},
        'call': {'attribute': 'switch_and_error', 'kwargs': {'platform': 'github'}},
    })
    assert SingleInitHost.init_count == 1
    host_entry = switch_payload['objects'][0]
    github_addr = GluePolicy.from_token(host_entry['policy_token']).children['config_form']
    github_entry = next(e for e in switch_payload['objects'] if e['address'] == github_addr)
    assert github_entry['computed_data']['value_attributes']['title']['errors'] == ['Validated once']

    # 2) replace_child + add_error runs factory once and preserves errors on wire.
    SingleInitHost.init_count = 0
    reset_payload = post_call({
        'address': host.address,
        'policy_token': host_entry['policy_token'],
        'updates': {},
        'call': {'attribute': 'reset_and_error', 'kwargs': {}},
    })
    assert SingleInitHost.init_count == 1
    reset_entry = reset_payload['objects'][0]
    reset_addr = GluePolicy.from_token(reset_entry['policy_token']).children['config_form']
    reset_child_entry = next(e for e in reset_payload['objects'] if e['address'] == reset_addr)
    assert reset_child_entry['computed_data']['value_attributes']['title']['errors'] == ['Replaced error']

    # 3) Nullable child read then disabled mid-call still tears down cleanly.
    drop_payload = post_call({
        'address': host.address,
        'policy_token': reset_entry['policy_token'],
        'updates': {},
        'call': {'attribute': 'drop_optional', 'kwargs': {}},
        'child_submissions': {
            'optional_contact': {
                'policy_token': tokens[host.policy.children['optional_contact']],
                'updates': {},
            },
        },
    })
    drop_children = GluePolicy.from_token(drop_payload['objects'][0]['policy_token']).children
    assert 'optional_contact' not in drop_children

    # 4) reintroduce naming a None nullable slot must not raise KeyError (returns 200).
    reintroduce_none = post_call({
        'address': host.address,
        'policy_token': drop_payload['objects'][0]['policy_token'],
        'updates': {},
        'reintroduce': ['optional_contact'],
    })
    assert len(reintroduce_none['objects']) == 1

