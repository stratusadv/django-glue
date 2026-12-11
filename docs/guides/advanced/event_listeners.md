# Declared events

A Glue object can emit a named outcome from an authorized action. Declare the
event on its class and emit it while handling the action:

```python
from django_glue import Glue


class EntryEditor(Glue.Component):
    template = 'entry/editor.html'
    saved = Glue.event()

    @Glue.attr
    def save(self):
        entry = save_entry()
        self.saved(pk=entry.pk)
        return entry.pk
```

The event appears in that address's `effects.events` only when the action
succeeds. Its detail must be serializable. `$address` is reserved for the source
address and cannot be supplied by the action.

When no client needs a stable name, fire the event by name instead of declaring
one: `Glue.event(self, 'saved', {'pk': entry.pk})`. It validates the name the
same way a declaration does and lands in the same `effects.events` channel.

Subscribe to the source proxy with `$on(name, callback)`:

```javascript
const stop = editor.$on('saved', event => {
    console.log(event.detail.pk)
})

stop()
```

`$on()` rejects names the object did not declare and returns an unsubscribe
function. Disposal removes its listeners. Each event is delivered after the
response has reconciled the source state and introduced objects.

When the source is a rendered component, Glue also dispatches a bubbling DOM
`CustomEvent` from its current root. Its `detail` contains the declared values
and `$address`; `event.source` is the source proxy. Ordinary Alpine or DOM
listeners can observe it:

```html
<div @saved="console.log($event.detail.pk)">
    {% glue_component 'entry-editor' entry_id=entry.pk key=entry.pk %}
</div>
```

The `{% glue_component %}` tag takes Django expressions for parameters, `key`,
and `access`. Event handlers belong on ordinary markup or on the source proxy.
An ancestor DOM listener sees bubbling events from every descendant, so inspect
`$event.detail.$address` when it needs a specific child. `$on()` is always
source-scoped, including for non-rendered models, forms, and querysets.

## Raising an event from the browser

`$dispatch(name, detail)` raises one of an object's declared events without a
call to the server, for an outcome the browser already knows, such as a prompt
being cancelled:

```html
<button type="button" @click="component.$dispatch('cancelled')">Cancel</button>
```

It reaches everything a fired event reaches: the object's `$on()` listeners,
the bubbling DOM event from a component's root, and any mounted component that
re-renders on or listens for the event. Only the last of those makes a request,
and only when such a component exists. `$dispatch()` returns a promise that
settles once those components have responded.

It is not Alpine's `$dispatch`, which it is named after and which is still
available inside a component:

| | Alpine's `$dispatch('saved')` | Glue's `component.$dispatch('saved')` |
|---|---|---|
| Event name | Any | One the object declares |
| `$on()` listeners | Not called | Called |
| DOM event | From the current element | From the component's root |
| Components that react on the server | Not told | Told |

Because the browser can raise an event, a listener on the server must not take
one as proof that an action happened. The server checks that the source is an
object the user holds and that the receiver listens for the event, and nothing
more. A listener that acts on an event reads what it needs from the database.

## Reacting to a child's event on the server

A component that shows something its children change declares which of their
events re-render it, instead of wiring `$refresh()` into its template:

```python
class TransactionReviewComponent(Glue.Component):
    template = 'banking/component/transaction_review.html'
    rerender_on = (
        TransactionRowComponent.confirmed,
        TransactionRowComponent.merchant_rule_created,
    )
```

When a row stamped in this component's template emits `confirmed`, the client
delivers the event to this component, which re-renders. The row keeps its place
in that render and updates itself from its own response, which waits until this
component's render has arrived, so the page changes once.

- **List the declared events, not their names.**
  `TransactionRowComponent.confirmed` fails at import if the row does not declare
  it, and a subclass of the row still matches.
- **`rerender_on` hears the event from anywhere on the page.** Any mounted
  component that lists the event re-renders, whether it is the source's parent,
  an ancestor further up, or a sibling such as a summary panel next to the
  rows. A call to an object that declares events names the mounted components
  that react to one, and the server re-renders those its call wakes in the
  call's own response, so a save and the list it updates take one request
  (ADR 044). A browser test should wait for the re-rendered component, not for
  a `$receive` request, which no longer follows the call.
- **The source can be any Glue object.** A form, model or queryset that declares
  an event reaches `rerender_on` too, so a summary can re-render when a form
  saves:

  ```python
  class TaskForm(forms.ModelForm):
      saved = Glue.event()
      ...

  class TaskSummaryComponent(Glue.Component):
      template = 'tasks/component/summary.html'
      rerender_on = (TaskForm.saved,)
  ```

To run code when a descendant's event arrives, decorate a method with
`Glue.listener`. A listener only hears its descendants: a component stamped in
its template, stamped inside one of those, or returned by one of their
callables, wherever its host mounts it on the page. Only components are
descendants, so a listener never hears a form's or model's event; list that in
`rerender_on` instead. The component re-renders after it, like after any component
callable; pass `skip_rerender=True` to opt out, though a listener that changes a
retained value re-renders anyway. `required_access=` works as it does on
`Glue.attr`. Take the event to learn which child changed: `event.source` is the
emitting component, rebuilt from its signed token, with its parameters and
scope. Type it with `Glue.ReceivedEvent[...]`:

```python
@Glue.listener(TransactionRowComponent.confirmed)
def row_confirmed(self, event: Glue.ReceivedEvent[TransactionRowComponent]) -> None:
    self.last_confirmed_merchant = event.source.transaction.merchant
```

By default, `@Glue.listener(...)` uses `scope=Glue.EventScope.DESCENDANTS` and
only hears components mounted inside its subtree or returned by its descendants'
callables. Pass `scope=Glue.EventScope.PAGE` to opt into listening to a mounted
sibling or elsewhere-mounted component anywhere on the page; when the emitter is
mounted, the server answers the sibling in the same response via ADR 044:

```python
@Glue.listener(FilterPanelComponent.changed, scope=Glue.EventScope.PAGE)
def filter_changed(self, event: Glue.ReceivedEvent[FilterPanelComponent]) -> None:
    self.selected_category = event.detail.get('category', '')
```

`event.detail` is the payload the client relayed and is untrusted, like callable
arguments. Read what you need from `event.source` or the database.

A re-render redraws the component's own markup, not the children it stamps: a
child still mounted on the page is kept as it is, with its state. So a child
that shows data another component changes must declare `rerender_on` for the
events that change it, or it shows what it last rendered. See
[keeping children](../components.md#a-parents-re-render-keeps-its-children).

Reactive loading state is built in (`proxy.$loading`, `proxy.$calling.save`,
and `Glue.$loading`), and transport/network failures surface as structured
errors testable with `Glue.errors.isGlueTransportError(error)`.
