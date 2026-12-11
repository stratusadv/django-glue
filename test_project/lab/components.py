"""
Components sized by their parameters, for measuring what components cost: the
speed page renders and calls them in process, and the stress page mounts them
for the metrics panel to watch.
"""
from __future__ import annotations

import time
from typing import Any

from django.contrib import messages
from django.core.files.uploadedfile import UploadedFile
from django.http import HttpRequest
from django.urls import reverse

from django_glue import Glue
from test_project.gorilla.forms import GorillaNameForm

REACTIVE_LAB_STATE: dict[str, int] = {'tick': 1}


class CardComponent(Glue.Component):
    template = 'lab/component/card.html'

    start: int = Glue.attr(0, parameter=True)
    count: int = Glue.attr(0)
    counted = Glue.event()

    @Glue.attr
    def increment(self) -> int:
        self.count += 1
        self.counted(value=self.count)
        return self.count


class DeckComponent(Glue.Component):
    """A parent whose cards are spawned from its size, so a call can add and drop children."""

    template = 'lab/component/deck.html'

    size: int = Glue.attr(3, parameter=True)
    touches: int = Glue.attr(0)
    cards_counted: int = Glue.attr(0)

    @property
    def keys(self) -> range:
        return range(self.size)

    @Glue.listener(CardComponent.counted)
    def card_counted(self) -> None:
        """A listener hears only descendants, so this is the deck's own cards."""
        self.cards_counted += 1

    @Glue.attr
    def touch(self) -> None:
        """Changes nothing the cards see, so its re-render keeps every card."""
        self.touches += 1

    @Glue.attr
    def grow(self) -> None:
        self.size += 1

    @Glue.attr
    def shrink(self) -> None:
        self.size = max(self.size - 1, 0)

    @Glue.attr
    def open_card(self) -> CardComponent:
        return CardComponent(start=self.size)


class TreeComponent(Glue.Component):
    """A node with ``fanout`` children, ``depth`` levels deep."""

    template = 'lab/component/tree.html'

    depth: int = Glue.attr(0, parameter=True)
    fanout: int = Glue.attr(2, parameter=True)
    touches: int = Glue.attr(0)

    @property
    def branches(self) -> range:
        return range(self.fanout if self.depth > 0 else 0)

    @Glue.attr
    def touch(self) -> None:
        self.touches += 1


class TallyComponent(Glue.Component):
    """Re-renders whenever any card on the page counts: ``rerender_on`` hears the whole page."""

    template = 'lab/component/tally.html'
    rerender_on = (CardComponent.counted,)


class ReactiveStatusComponent(Glue.Component):
    """Exercises polling, html_hash, loading state, file uploads, downloads, and messages."""

    template = 'lab/reactive/status_component.html'

    status: str = Glue.attr('idle', editable=True)
    slow_runs: int = Glue.attr(0)
    pinged = Glue.event()

    @property
    def server_tick(self) -> int:
        return REACTIVE_LAB_STATE['tick']

    @Glue.attr
    def bump_status(self, label: str = 'updated') -> str:
        self.status = label
        self.pinged(label=label)
        return label

    @Glue.attr(skip_rerender=True)
    def quiet_nop(self) -> str:
        return 'nop'

    @Glue.attr(skip_rerender=True)
    def force_render_bump(self) -> int:
        REACTIVE_LAB_STATE['tick'] += 1
        self.request_rerender()
        return REACTIVE_LAB_STATE['tick']

    @Glue.attr
    def slow_action(self) -> str:
        time.sleep(0.15)
        self.slow_runs += 1
        return 'done'

    @Glue.attr
    def upload_doc(self, doc: UploadedFile) -> dict[str, Any]:
        return {
            'name': doc.name,
            'size': doc.size,
            'content': doc.read().decode('utf-8'),
        }

    @Glue.attr
    def download_inline(self) -> Glue.DownloadResponse:
        return Glue.DownloadResponse(
            content='id,val\n1,ok\n',
            filename='inline-export.csv',
            content_type='text/csv',
        )

    @Glue.attr
    def download_url(self) -> Glue.DownloadResponse:
        return Glue.DownloadResponse(
            url=reverse('lab:reactive:download_file'),
            filename='endpoint-export.txt',
        )

    @Glue.attr
    def trigger_messages(self, request: HttpRequest) -> str:
        messages.success(request, 'From Django messages')
        Glue.messages.info(self, 'From Glue shortcut')
        return 'messaged'


class PageEventSiblingComponent(Glue.Component):
    """Reacts to ReactiveStatusComponent.pinged across sibling boundaries via Glue.EventScope.PAGE."""

    template = 'lab/reactive/sibling_component.html'

    heard_count: int = Glue.attr(0)
    last_label: str = Glue.attr('none')

    @Glue.listener(ReactiveStatusComponent.pinged, scope=Glue.EventScope.PAGE)
    def on_pinged(self, event: Glue.ReceivedEvent[ReactiveStatusComponent]) -> None:
        self.heard_count += 1
        self.last_label = str(event.detail.get('label', ''))


class DynamicChildHostComponent(Glue.Component):
    """Hosts dynamic child forms replaced via replace_child() and @Glue.child(key=...)."""

    template = 'lab/reactive/child_host_component.html'

    slot_label: str = Glue.attr('v1', parameter=True)
    swaps: int = Glue.attr(0)
    platform: str = Glue.attr('slack', editable=True)

    @Glue.child
    def child_form(self) -> Glue.Form:
        return Glue.Form(
            GorillaNameForm(initial={'name': f'Child {self.slot_label} #{self.swaps}'}),
        )

    @Glue.child(key='platform')
    def keyed_form(self) -> Glue.Form:
        return Glue.Form(
            GorillaNameForm(initial={'name': f'Keyed {self.platform}'}),
        )

    @Glue.attr
    def swap_child(self, label: str = 'v2') -> str:
        self.swaps += 1
        self.slot_label = label
        self.replace_child('child_form')
        return label
