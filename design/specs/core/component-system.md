# Component System

Status: Accepted living design; implemented on the django-glue state-model
branch. Portal consumer migration to that branch remains a separate gate.

Date: 2026-09-10

## Context

Django Glue began with signed, stateless policies, declared attributes, a
namespace registry, and server-authored HTML. The state-model refactor gives
those pieces addressed children and the flat `objects` response envelope.

The time-entry dashboard in stratusadv-portal first proved the ViewModel half
of a component system with a registered Glue object and `next_week()` command.
It now lives at `app/time_tracker/components/time_entry_dashboard.py` and is
stamped by the portal dashboard page. Its browser E2Es cover keyed week
navigation and the add-entry modal on the portal's component branch.

The original composition problems motivating this design were:

- Child identity is a hand-written global string
  (`f'time_entry_day_{date:%Y_%m_%d}'`, `f'{self.name}.entries.new'`). The
  `entries.new` name collided with the parent's `entries` collection and
  forced `updates_client_state=False` on `TimeEntryDayGlue.new_entry`.
- Template inputs are Django context variables holding the *text* of a
  JavaScript identifier (`glue_form='glueForm'`). A one-character difference silently
  breaks reactivity; a library rename shipped a broken modal.
- Invalidation is a stringly-typed window event (`refresh-week-view`) that
  rebuilds the whole week for a one-field edit.
- There is no mount/hydration signal; E2E tests carry
  `wait_for_timeout(300)` for the Alpine binding race.
- Server-rendered HTML was applied by replacement (HTML results,
  `GlueView`, `GlueTemplateProxy`), which destroys Alpine scopes and local UI
  state.

Tetra, django-unicorn, django-components, and Lit were evaluated and rejected
(see Rejected Alternatives). References are split by concern, because the two
frameworks differ in the constraint that matters here.

**Blazor** is the reference for **composition**: parameters flowing down, events
flowing up, and keys chosen at the render site.

**Livewire** is the reference for **state and mechanism**: server-driven
components over Alpine with morphing, and how values survive a round trip.

The split is not stylistic. Blazor Server keeps a component alive in a stateful
circuit, so its answers assume private fields persist between interactions. Glue
rebuilds from a signed token on every request and has no circuit — so where
Blazor says "hold it in a private field," glue would silently lose it. Livewire
is stateless per request exactly as glue is, which makes it the sound reference
wherever state crosses the wire. See [`state-model.md`](state-model.md).

## Decision

### 1. The component system lives in django-glue

Glue owns the component system end to end. Glue objects receive **template
paths only**; glue never holds template definitions, markup, or styling. That
keeps presentation with the consuming project and django-spire while Glue owns
only the rendering contract.

### 2. Alpine.js is a dependency of glue's client

Glue's JavaScript client may call `Alpine.reactive`, `Alpine.morph`,
`Alpine.data`, `Alpine.addScopeToNode`, and hook Alpine's lifecycle. The
Python side remains framework-free.

This retires the layering rule *"Glue core must not reference any frontend
framework."* Glue was already designed around Alpine — per-access proxy
construction, `_mergeState`, and GLUE-93 are all reasoned in Alpine's terms —
while being forbidden from using Alpine's affordances.

Glue bundles Alpine and its morph plugin at matching, pinned versions (currently
3.15.12). `client_js/src/alpine.ts` is the only client module that references
`Alpine`. Consuming projects remove their separate Alpine core and morph
scripts. Optional plugins remain project-owned and register against
`window.Alpine`, the runtime exposed by Glue.

`{% django_glue_init %}` exposes Alpine and constructs `GlueClient` during page
parsing. Glue starts Alpine at `DOMContentLoaded`, after deferred plugin scripts
have registered. Existing `alpine:init` handlers run before the DOM mounts;
inline `Glue.onMessage` setup remains synchronous. Glue objects can already be
used during parsing: `Alpine.reactive(instance)` does not require DOM startup.
Alpine returns the same proxy for the same object, so each registered name resolves to one live instance
(`Glue.model.gorilla === Glue.model.gorilla`), and `loadManifests()` patches
that instance in place, so references held in `x-data` observe re-rendered
state. Loading another Alpine core runtime is an installation error; Glue
detects an existing runtime at installation and a replaced runtime at startup.

Application-specific client-only UI state belongs directly to Alpine. Values
such as `open`, `activeTab`, hover state, and temporary widget state are
declared in `x-data`; components do not duplicate them as Python declarations
or place them in policy tokens. They survive while their Alpine scope survives
the morph and reset when that scope is intentionally destroyed.

Glue's client separately owns transport state such as whether an address or
trigger is loading, has a pending call, or encountered a transport error. It
may expose that state to Alpine through client-side bindings, but it is runtime
metadata rather than component state and never participates in server
reconstruction. A value becomes Glue state only when the server owns it or
will consume it on a later request. A one-off local value may instead be passed
as an untrusted callable argument and validated normally.

### 3. A component is a `BaseGlue` subclass that owns a template path

```python
class TimeEntryDay(Glue.Component):
    template = 'time_tracker/component/day.html'
```

- The template path is declared on the class, with a constructor override.
- The render context is the component instance, as `component`. The first
  render also receives the page context the component added to
  `self.context_data` in `__post_init__()`
  ([ADR 030](../../decisions/030-component-post-init.md)).
- **Rendering is state-first.** A component is server-rendered at mount.
  Steady-state updates flow through state and Alpine bindings, exactly as the
  dashboard works today. `render()` exists for mount and for dynamic insertion
  (modals, fragments, and structural change such as a new week).
- **State synchronization is not rendering.** Responses carry a successor
  policy token and addressed `computed_data` as defined by `state-model.md` §5
  and §10. The client assembles and reconciles their values into the existing
  reactive object; it does not replace the object or infer data from rendered
  HTML.
- **Components do not introduce a state engine for client-facing state.**
  Retained, editable, and derived state uses the same signed parameters and
  state snapshots, editable-update admission and domain validation, unsigned
  response data, effects, and client reconciliation as `ModelGlue`,
  `FormGlue`, `QuerySetGlue`, and the other existing families. Component
  behavior is a composition layer over `BaseGlue`, not a replacement for its
  established entrypoints. Server-side scratch state that never crosses the
  wire is a separate opt-in store (see "Server-side component state" below and
  [ADR 031](../../decisions/031-component-session.md)).
- **Calls are ordered per address.** The client advances one component's token
  and canonical data before sending its next call, while unrelated component
  addresses may proceed concurrently. Cross-tab freshness is supplied by the
  state model's opt-in authoritative version contract, not by component
  instance semantics.
- **Call arguments use the shared capability pipeline.** A component method's
  signed capability positively lists its client-supplied arguments. Parameters
  classified as server-injected from the current annotation are excluded, and
  a client collision is rejected before the method runs.

### 4. Components are closed systems controlled through their parameters

A component's internals are determined by the parameters it is constructed
with, its own state, and data it derives. Parents do not reach in and assign
child state (`day_glue.entries = ...` goes away).

The state roles, construction exposure, and their transport are owned by
`state-model.md`; the component boundary gives them their composition meaning:

- `Glue.attr(parameter=True)` is a reconstructor supplied from outside the
  component and accepted by its generated constructor;
- `Glue.attr(x)` is an internal reconstructor and is not a parent input;
- `Glue.attr(x, parameter=True, editable=True)` is editable state that can be
  supplied at construction and subsequently updated through its admitted,
  untrusted client channel;
- `Glue.attr(x, editable=True)` is internal draft state whose client updates
  are admitted against its signed canonical baseline and revalidated before
  domain use; and
- `@Glue.property` is derived output, recomputed rather than accepted from a
  parent or hydrated from the client.

`parameter=True` is not a role. It independently exposes either a reconstructor
or editable-state declaration to initial construction. `editable=True` selects
the editable-state role; omitting it selects the reconstructor role.

`identity=True` and the earlier optional-parameter category are removed. The
signed policy token's `target.parameters`, `state_snapshot`, and shallow
`children` map give the framework everything it will consume on the next
request without treating derived output, child policy, or schema as component
memory.

```python
class TimeEntryDay(Glue.Component):
    template = 'time_tracker/component/day.html'

    date: datetime.date = Glue.attr(parameter=True)
    user_id: int = Glue.attr(parameter=True)
    note: str = Glue.attr('', parameter=True, editable=True)

    @cached_property
    def _entries(self):
        return TimeEntry.objects.filter(user_id=self.user_id, period=self.date)

    @Glue.property
    def total_hours(self):
        return sum(entry.allocated_hours for entry in self._entries)
```

#### A form field types a value attribute

A value attribute's type is its type hint, or the `value_type` it is declared
with, which overrides the hint. A Django form field is such a type (ADR 051):
the field validates and converts the value, and describes it to the browser,
as it would inside a form.

```python
class CustomerListComponent(Glue.Component):
    sort = Glue.ComponentField(forms.TypedChoiceField(
        choices=SortChoices.choices,
        coerce=SortChoices,
        initial=SortChoices.NAME,
    ))
```

- `Glue.ComponentField(field)` declares it, and the field says all of it: its `initial`
  is the default, called when it is a callable, and the value is editable
  unless the field is `disabled`. A required field with no `initial` is
  refused, since the value would start as one the field refuses.
- The attribute holds what `field.clean()` returns. The browser and the token
  hold what `field.prepare_value()` makes of it, and a value loaded from either
  is cleaned again. The default is held cleaned too.
- A value the field refuses is refused as an update, as a type hint's
  validation refuses one. The attribute reports no errors of its own: a value
  a user may get wrong belongs in a form held as state, whose errors are shown.
- The attribute's presentation is the field's description, `field_schema()`
  with its widget. The component proxy's `$fields` holds every value
  attribute's presentation, so `component.$fields.sort` is it, and Spire's
  field includes bind `glue_field='component.sort'`.
- A field over a queryset, a file field and a password field whose widget does
  not render its value are refused when the class is defined.
- A field inside a form is declared by its `BoundField` and keeps
  `FormFieldSerializer`, which holds the value raw until the form cleans it.
  A bare field resolves to `FieldAttributeSerializer`.

A form held as state stays for a group of fields validated together.

#### The parameter contract

Parameters are the only way in, from a template or from Python. The
constructor is generated from the declarations, so the hand-written `__init__`
that `TimeEntryDashboardGlue` carries today goes away.

```python
TimeEntryDay(date=d, user_id=5)                # ok
TimeEntryDay(date=d, user_id=5, note='draft')  # ok: editable parameter
TimeEntryDay(date=d, user_id=5, total_hours=8) # error: not a parameter
TimeEntryDay(date=d)                           # error: requires 'user_id'
```

Parameter delivery is explicit and non-reactive by default, following
Livewire's independent-island model. A template or Python construction site
names every supplied parameter. Intermediate components must forward a value
when a deeper child requires it; descendants do not search their ancestor tree
for an ambient provider. Moving a component therefore cannot silently change
which provider satisfies its construction contract.

Once stamped, a child owns its signed parameter value. A later change to the
expression that originally supplied it does not automatically update the
already-mounted child. A future explicit reactive-parameter binding may
selectively batch the independently signed parent and child entries, but ordinary
parameters create no subscription or implicit whole-subtree invalidation.

Request-scoped dependencies such as the current request, authenticated user,
and server services use Glue's server-injection path rather than masquerading
as component parameters. An identifier such as `employee_id` remains a
parameter when it genuinely selects what object the child represents. Declared
as a model parameter with an initializer method, that parameter accepts the loaded instance at
construction, signs only its key, and resolves the key through the method on
later requests
([ADR 021](../../decisions/021-component-parameter-initializers.md)).

#### `Glue.child` declares a configured Glue-object child

A `@Glue.child` method on any addressed Glue object initializes a configured
`BaseGlue` object
([ADR 034](../../decisions/034-glue-child-and-child-submissions.md)). It
defines a stable named child relationship and is encoded as a reference to that
child's address; a `@Glue.property` value remains down-only derived data.
Components use this for composition, but the same mechanism lets a `ModelGlue`
expose a configured form, a custom object expose a queryset, or any other Glue
family introduce an addressed child without rendering HTML:

```python
class ChatPanel(Glue.Component):
    @Glue.child
    def chats(self) -> Glue.QuerySet:
        return Glue.queryset(
            target=Chat.objects.by_user(self.request.user).active(),
            fields=['id', 'name'],
            access=Glue.Access.DELETE,
        )
```

The non-registering `Glue.model`, `Glue.form`, `Glue.queryset`, and
`Glue.formset` shortcut forms are the public construction path. A custom
`BaseGlue` is constructed directly. The existing
`Glue.object(request, glue)` shortcut only registers an already-configured page
root; it does not construct a child.

A method may instead return a Django value of a type a Glue object is
registered for, and Glue wraps it in that Glue object under the child's name
([ADR 050](../../decisions/050-a-child-is-declared-and-read-as-its-django-value.md)).
`@Glue.child`, written bare or with arguments, takes the options of that Glue
object: a form is wrapped in a `FormGlue`, which takes `access` and `editable`
as `Glue.form` does. With no `access`, a bare child has its owner's access, so
it can do no more than the user its owner serves; a child that must do more
says so. A child that returns a Glue object keeps the access it was given, and
is declared with no options, because a setting has one place:

```python
class JournalEntryListComponent(QuerySetScrollComponent):
    @Glue.child(access=Glue.Access.CHANGE)
    def filters(self) -> JournalEntryFilterForm:
        return JournalEntryFilterForm(company=self.request.company)
```

Each Glue object that can be returned bare registers, in the child type
registry, the Django type it wraps, the options it takes, and what reading the
child returns. The child descriptor asks the registry and never names a kind
of Glue object. Only forms are registered. A model or queryset child is
declared with `Glue.model(...)` or `Glue.queryset(...)` until one registers,
and its registration must refuse a child given neither `fields` nor `exclude`,
because Glue can't choose which columns to sign and send. A formset is already
declared as its own Glue class (`Glue.FormSet`). Any other raw Django object is
an error, because no field, operation, query, or access capability has been
configured for it.

The return annotation is part of the declaration: it compiles the child slot,
expected Glue family, and nullability into schema. `Glue.child` refuses, when
the class is defined, a method with no annotation, one whose annotation names
neither a Glue object nor a registered Django type, and an option the
annotation's Glue object doesn't take. Glue requires the runtime result to
match, and refuses a returned Glue object under a decorator with options. A
`@Glue.property` is
ordinary derived data and fails loudly if it unexpectedly returns `BaseGlue`; a
normal Python `@property` remains entirely server-internal.

A `@Glue.property` whose return annotation names a Glue object still declares
the same child slot and emits a `DeprecationWarning`. It is the spelling
`Glue.child` replaces, and it stops declaring a child in django-glue 2.0.

The component owns the relationship and the child lifecycle, not the child's
state. `chat-panel.chats` has its own policy, state snapshot, request queue, and
reconciliation. A later component response may repeat the stable reference but
must not replace or advance an already-live child's independently evolved
policy or editable draft. Component disposal recursively disposes the child.

Nesting creates no implicit reactive dependency. Alpine may bind directly to
the child proxy for immediate UI reactivity. After a persisted child mutation,
composition code may explicitly await `component.$refresh()` or subscribe to a
declared child event and refresh. If retained component state must change, it
does so through an explicit component callable. If the child mutation and
component transition must be atomic, one component callable owns the complete
operation. Glue never copies child draft state into the parent or automatically
refreshes an owner on every child update.

#### A component callable reads its writable children

One component callable can own a complete operation over several children
because a component's call carries them
([ADR 034](../../decisions/034-glue-child-and-child-submissions.md)). Every
`Glue.child` of the component whose access is above `VIEW` is submitted with
each call the component makes: the child's own signed token and its unsaved
changes, and for a formset its rows. Glue reconstructs the child from that
token with the changes applied, and every read in the call returns the same
value.

Reading a form child returns the Django form, however the child was declared
([ADR 050](../../decisions/050-a-child-is-declared-and-read-as-its-django-value.md)):
the form bound to the submitted values or, with nothing submitted, to its
initial values, built with its `initial` and the arguments Glue keeps for it
([ADR 041](../../decisions/041-formset-rows-take-form-kwargs.md)). Django
validates it only when the component asks, and the child's response entry
presents the errors of that form, as a `validate()` call's are presented.
The `FormGlue` stays the child's island, which Glue's binding, calls,
submissions and successors use; application code never sees it, and changing
the form in Python changes no token. A child of a kind no Glue object is
registered for, such as a formset, reads as its Glue object:

```python
class InvoiceBuilderComponent(Glue.Component):
    @Glue.child(access=Glue.Access.ADD)
    def header_form(self) -> InvoiceHeaderForm:
        return InvoiceHeaderForm()

    @Glue.child
    def lines_form(self) -> InvoiceLineFormSet:
        return InvoiceLineFormSet(access=Glue.Access.ADD)

    @Glue.attr(required_access=Glue.Access.ADD)
    def send_invoice(self) -> Glue.Response | None:
        if not all_valid([self.header_form, self.lines_form]):
            return None
        ...
```

The child still owns its state. The component holds no copy of the draft; it
reads the child through the child's own token for the length of one call, and
each child the call read returns its own response entry, so a form's errors
reach its fields in the same response. A child the call does not read is not
reconstructed and not checked. The wire shape and admission rules are in
`state-model.md` (§Child submissions).

When owner state changes invalidating the structure of a `@Glue.child` slot
(for example switching to a different dynamic form schema), declare
`@Glue.child(key=...)` (attribute path, tuple of paths, or callable) for
automatic key-driven swaps (`owner["k<hash>:path"]`), or call
`self.replace_child(path)` inside a callable for imperative swaps/resets
(`owner["r<hex>:path"]` or `owner["r<hex>:k<hash>:path"]`). `_GlueChildDescriptor`
separates server slot initialization from reading so Glue mints the fresh
address after the call, skips forwarding stale submissions for that slot, updates
`record.reactiveChildren` reactively on the client, and disposes the superseded
child.

A child declared with `Glue.property`, a child with `VIEW` access, a queryset's
rows and the children of a child are not submitted. A refresh and the
re-render after a call carry children as a call does
([ADR 049](../../decisions/049-a-component-sees-its-children-on-every-path.md)).
When nothing was submitted for a slot, the component's first read of it in a
request runs the initializer, and every later read in that request returns the
same value.

#### Post-init

`__post_init__(request, **kwargs)` is the single initial-introduction hook for
a component ([ADR 030](../../decisions/030-component-post-init.md)). Glue calls
it after the generated constructor has assigned declared parameters and state
defaults, and after the component has been authorized for the current request
and bound to it, but before issuing its first policy token and rendering its
initial HTML. It is where an application validates the component and sets it
up.

```python
class EntryEditor(Glue.Component):
    entry_id: int = Glue.attr(parameter=True)
    draft_title: str = Glue.attr('')

    def __post_init__(self, request):
        self.draft_title = Entry.objects.values_list('title', flat=True).get(
            pk=self.entry_id,
        )
```

The hook may do four things:

- **Assign retained state.** A value a later action reads must be assigned to
  a declared attribute, because a later action runs on an instance rebuilt
  from the token, on which the hook did not run.
- **Fill a defaulted parameter from the request.** The first token signs the
  value the hook leaves, so a hook guards with the default to keep a value a
  parent stamped.
- **Set the access level.** The component is first authorized at the level it
  was constructed with, `VIEW` when none was given. When the hook assigns a
  different `self.access`, Glue caps it at the access of the component whose
  callable returned this one, if any, and authorizes the `introduce` operation
  again at the new level. A denial unbinds the component and is handled as an
  initial denial is.
- **Add page context.** Values added to `self.context_data` join the context of
  the view template around a component a URL view serves, such as its page
  title and breadcrumbs. They are not signed and not kept, and the component's
  own template never sees them, on its first render or any other: it is drawn
  again after calls from the token, so what it shows comes from the component,
  its attributes, properties, and cached properties, and its only context
  variable is `component`. A component rebuilt for a later action starts with
  an empty `context_data`, and a callable or listener that changes it fails.

**Init-only values.** A value passed to the constructor under a name that is
not a declared parameter is an init-only value: Glue holds it until
introduction and passes it to the keyword of `__post_init__` with that name.
URL captures, `as_view()` arguments, template-tag arguments, and a constructor
call all supply them the same way. An init-only value is not signed and does
not exist after the hook returns. A name that is neither a declared parameter
nor a keyword of the class's `__post_init__` fails construction as an unknown
parameter; a hook that takes `**kwargs` accepts any name. A template tag hashes
the init-only values it stamps into the child's address with the parameters and
access (ADR 025), so they must be JSON-serializable there.

```python
class GorillaCard(Glue.Component):
    name: str = Glue.attr('')

    def __post_init__(self, request, pk: int):
        self.name = Gorilla.objects.values_list('name', flat=True).get(pk=pk)
```

`mount()` is deprecated in 1.2.0 and will be removed in a future version. An
overridden `mount()` still runs, before `__post_init__`, and warns.

Glue does not call `__post_init__()` when reconstructing an object from a
verified token, advancing its token after an action, or rendering a parent that
retains the already-mounted child. It runs again only when a component is
genuinely introduced again: after removal, on a new page load, or when an
expired child is reintroduced through its owner (`state-model.md` §10).
Consequently it is suitable for producing initial retained state, but not for
exactly-once durable side effects: browsers can reload and initial responses
can be retried.

Reintroduction reruns the factory and authorizes the result from scratch, so it
also reruns `__post_init__()`: retained state the client cannot edit restarts
from the hook's output, while the client's editable draft, Alpine scope, and
request queue survive at the same address and the draft is resubmitted as
ordinary `updates`. Recovering retained state from the expired token instead
would honor a token past its fixed lifetime (ADR 013). Livewire makes the same
trade at its equivalent boundary: its snapshot carries no expiry, its only
time bound is the session, and a 419 "page expired" ends in a reload that
remounts every component; reintroduction is the narrower form of that reload.

Introduction is one framework step for every Glue family, not a component
special case: `introduce(request)` authorizes the `introduce` operation and
binds the object to the request, and `Component` extends it by calling
`__post_init__()`. Page roots, child slots, callable results, and reintroduced
children all introduce through it. A denied page root is an error, a denied
callable result fails its entry with `not_authorized`, and a denied child is
omitted and stays unbound.

The generated `__init__` remains framework-owned and may run during server
reconstruction. Glue does not bypass normal Python construction with
`__new__`, and developer code does not use `__init__` as a hidden setup hook.
Database-derived values that need no retained continuity remain
`@Glue.property` rather than being copied into state by `__post_init__()`.

#### Hydration is framework-owned

Components expose no public `hydrate()`, `dehydrate()`, or per-request `boot()`
hook. On every interaction Glue verifies the token, reconstructs the target
from signed parameters, consults `is_authorized()`, restores `state_snapshot`,
admits editable updates, consults `is_authorized()` again for the attribute being
invoked, invokes the authorized callable, recomputes derived output, and issues
the successor token in a fixed order. Application code cannot interpose on that
security boundary.

`is_authorized()` is the one application-supplied step in that sequence and is not
an exception to the rule. It is a pure predicate: it answers yes or no, cannot
mutate the object, cannot observe or alter editable updates, and cannot change
the order around it. The rejected hooks were rejected for letting application
code *act* inside signed reconstruction; a predicate that can only decline is a
different thing.

A parameter initializer is the other permitted step
([ADR 021](../../decisions/021-component-parameter-initializers.md)). It is a
value provider: Glue calls it at a fixed point with the signed key, and it returns
the model instance for that key without assigning to `self`, writing to the
database, or changing the order around it. It supplies one parameter's value; it
does not act on the component.

Custom value representation belongs in the shared serializer registry rather
than lifecycle methods. Work needed for a specific interaction belongs in its
callable, while repeatable output remains a `@Glue.property`. These paths apply
equally to components and the established Glue-object families without giving
components a second reconstruction mechanism.

Request access has two complementary contracts, not one:

- **`self.request` is the bound-object contract.** Every `BaseGlue` is bound to
  the current request before `__post_init__()`, before any property is derived,
  and before any callable runs. `@Glue.property` and adapter configuration read `self.request` directly — a property has no parameters to
  inject into, so this is the only available path and it is public API.
- **Server injection is the callable-argument contract.** A callable declares
  `request: HttpRequest` (or another registered injected type) and receives it as
  an argument that the client cannot supply or override. Injection exists to make
  a callable's dependencies visible in its signature and to close the
  client-collision hole, not to be the only way to reach the request.

Both resolve to the same request object. Neither is a lifecycle hook: reading the
request does not let application code interpose on reconstruction order, which is
what the rejected `hydrate()` / `boot()` hooks would have done. An unbound object
raises on `self.request` rather than returning `None`, so a configuration mistake
fails at the point of use.

Reconstruction supplies every parameterized value through the same constructor
contract, then restores non-parameterized reconstructors and editable drafts
from the verified token's `state_snapshot`. Editable updates are admitted only
for declarations in the editable-state role, whether or not they are also
parameters. A canonical editable draft may still be invalid for an action;
signing establishes continuity, not domain validity. Derived properties are
evaluated from that state and current authoritative sources. A component may
advance any of its retained values; the client may advance only editable state.

Shared derivation follows ownership rather than transport. Work that must be
coherent or memoized together stays on one addressed object and uses ordinary
private Python memoization there; independently addressed children derive from
their own signed parameters. Template partials or keyed Alpine regions may
split presentation without inventing child authorities. A construction site that
already holds the row a child represents may hand it over through a model
parameter ([ADR 021](../../decisions/021-component-parameter-initializers.md)):
the child's signed parameter is still the row's key, and every later request
resolves it through the child's initializer. A model parameter whose
initializer's key annotation admits `None` may instead be left out for a row
that does not exist yet: the signed key is null, the initializer builds the row
on every request, and once the component saves it the new key is signed
([ADR 029](../../decisions/029-draft-model-parameters.md)). That handoff is construction input,
not a cache; nothing outlives the render, and no child reads another object's
state. A form is not handed over this way; it is a child built from the
component's parameters. A row that only displays data, or whose actions the owning
component can perform by key, stays a partial of the owner; a per-row component is
for a row that needs its own actions, isolated re-rendering, or its own
authorization.

#### Server-side component state (ComponentSession)

The token is the only store for state the client sees. Some component state
sees no client at all: a rate-limit counter, a multi-step flow's position, a
per-user scratch value. Holding it in a private field loses it on the first
reconstruction (§2), and signing it into the token makes it client-visible,
grows every response, and re-signs the token on every change
([ADR 013](../../decisions/013-policy-token-lifetime.md),
[ADR 025](../../decisions/025-parent-renders-keep-mounted-children.md)).

`Component.session` is the one store for that state, and it is opt-in
([ADR 031](../../decisions/031-component-session.md)):

- **One session entry per user, per component class.** The session is a
  mutable mapping over one entry in the request's session, scoped by the
  component class's `module.qualname`. All instances of the class share the
  entry within one user's session; state shared across users belongs in the
  database or the cache.
- **Persistence rides on Django.** Setting or deleting a key marks the
  session modified, and Django saves a modified session when the request
  completes, so a request that writes nothing saves nothing. A value mutated
  in place is saved only once it is assigned back to its key. A call that
  raises does not roll back a session write it made before failing.
- **A declared value may live there.** `Glue.SessionAttr(default)`, a shortcut
  for `Glue.attr(default, session=True)`, declares a value stored in the
  session under its own name, as its declaration's serializer dumps it, and
  read back as the serializer restores it: a dataclass, an enum or a date is
  kept as plain data and comes back as itself, and a value stored in a shape
  the declaration no longer reads is its default. It is sent down as `computed_data`, like a
  `Glue.property`, and is never retained in the token, so the session is its
  only copy and the client cannot write it. A callable changes it by
  assignment. It is shared by every instance of the class. The value reaches
  the client with the callable's own re-render; a callable that does not
  re-render sends the session attributes whose keys it set or deleted, by
  assignment or through `self.session`, without rendering the markup.
- **Nothing else in it crosses the wire.** Apart from a declared session
  attribute's value, the session is not part of the policy token,
  `static_data`, or `computed_data`, and nothing in it is an admitted update.
  The client cannot write it, and the reconstruction pipeline above is
  unchanged: the token remains the only authority for client-facing state.

### 5. Components are stamped with a Django template tag

The public composition syntax is the `{% glue_component %}` tag:

```django
{% load django_glue %}
{% for date in component.dates %}
    {% glue_component 'time_tracker/time_entry_day' date=date user_id=component.user_id key=date %}
{% endfor %}
```

The first positional expression names the component to stamp, as a snake_case
path (see "Tag names" below).
Named expressions resolve through Django's `FilterExpression`, retaining Python
types without an HTML attribute parser. `key` and `access` are reserved; all
other named expressions must be declared parameters. The tag is self-closing in
Django template syntax; slots remain deferred. The tag lives in the existing
`django_glue` template library, so no custom `DjangoTemplates` backend, HTML
element scanner, or `<glue:... />` grammar is part of the target design.

The render context supplies the composing component. A stamp inside a Django
loop requires a stable explicit key; `forloop.counter` and
`forloop.counter0` are rejected. A key must be an immutable supported scalar
or non-empty tuple of those values, canonicalized with type information.
Duplicate target/key pairs under one parent fail. The key determines a stable
child address under the composing parent on the addressed wire, while the
component class's registered identifier determines reconstruction. Changing
the public tag name does not replace that signed identifier.

Server-resolved parameters are sampled at introduction and signed. There is no
implicit subscription to the expression that supplied one. The tag has no
Alpine-bound parameter spelling, no `lazy` or `defer` mount mode, and no
stamp-level event handlers: every stamped component mounts during the server
render that stamps it, and event handling belongs on ordinary markup or on the
source proxy (see "Declared events communicate semantic outcomes"). Client-
evaluated parameters and delayed mounting would each need their own design;
neither is part of this one.

#### Tag names

The tag is a **snake_case path**: an optional directory prefix, then the
component name, separated by slashes. The last segment names the class
(`TimeEntryDayComponent`, else `TimeEntryDay`). The segments before it are a
directory that holds a `components` module or package, then every directory
inside that package (ADR 032):

```django
{% glue_component 'time_entry_day' date=date user_id=user.pk key=date %}
{% glue_component 'time_tracker/time_entry_day' date=date user_id=user.pk key=date %}
{% glue_component 'time_tracker/modals/time_entry_form' entry=entry.pk %}
```

The first addresses `TimeEntryDay(Component)` in `<location>/components`; the
second addresses the same class in `<location>/time_tracker/components`. The
third has two readings: `<location>/time_tracker/modals/components`, and the
`modals` directory inside `<location>/time_tracker/components`. Every reading
is looked up. A tag that two readings resolve to different classes is ambiguous
and fails with `GlueComponentRegistrationError`, naming both.

The class is matched by name in the package a reading names: its own namespace
and its direct modules. **The file it lives in does not matter**, but a
directory does: a package inside the one a reading names is not searched,
because its name belongs in the tag. A nested directory needs no `__init__.py`.
The class is imported and resolved lazily on first use, never at startup.

The tag may instead be the class's **dotted path**, its `module.qualname`:

```django
{% glue_component 'app.time_tracker.components.modals.forms.TimeEntryFormComponent' entry=entry.pk %}
```

A dotted path names one class, anywhere the project can import it from, and is
resolved the way reconstruction resolves the signed `component_id`. It is not
looked up in `DIRS` or the installed apps, so a project cannot override it, and
the name must be a `Component` subclass.

The locations are configured the way Django configures template lookup
(ADR 027):

```python
DJANGO_GLUE_COMPONENTS = {
    'DIRS': [BASE_DIR / 'app'],
    'APP_DIRS': True,
}
```

- `DIRS` is a list of directories, searched in order. It defaults to
  `[settings.BASE_DIR]`.
- `APP_DIRS` defaults to `True`. When on, the tag's directory is also read as a
  dotted package path (`django_spire/comment` is `django_spire.comment`), and
  that package is searched when it is an installed app or lies inside one.
- Every `DIRS` entry is searched before any installed app. A location with no
  `components` module is skipped. For each reading of the tag, the first
  location that defines the class wins, so a project overrides a library's
  component by defining the same class at the same tag path under one of its
  `DIRS`.
- When no location defines the class, resolution fails with
  `GlueComponentRegistrationError`, naming every module searched.

The system check `django_glue.E004` rejects the removed
`DJANGO_GLUE_COMPONENTS_ROOT` setting, and `django_glue.E005` rejects a
malformed `DJANGO_GLUE_COMPONENTS`.

A path's names are lowercase snake_case segments; the directory is a
slash-separated import path of such segments. A tag that is neither such a path
nor a dotted path is refused. Because the tag *is* the address, the class name
is fixed by it: `time_entry_day` can only be `TimeEntryDay(Component)`.
Reconstruction is independent of the tag — it still resolves from the signed
`component_id` (`module.qualname`) — so moving or renaming the tag does not
change a component's signed identity, only where the next stamp finds the
class. There is no startup discovery and no cross-class tag collision to check:
two directories may both define `TimeEntryDayComponent`, addressed by their
distinct paths.

The tag supports only resolvable components with a single root element. Slots,
paired tags, and dynamic component-class selection are separate extensions.

#### Components as URL views

A component class may be the target of a Django URL pattern:

```python
path('cards/<int:start>/', CounterCard.as_view(), name='card-fragment')
path('cards/<int:start>/page/', CounterCard.as_view(
    view_template='gorilla/page/card.html',
), name='card-page')
```

`as_view()` serves safe HTTP requests through Django's ordinary URL and
middleware path. Named URL captures supply declared component parameters;
constructor defaults passed to `as_view()` supply parameters not captured by
the route. A capture or argument that is not a declared parameter is an
init-only value for `__post_init__()`.

A page whose parameters, access, or page context depend on the request derives
them in `__post_init__(request)`
([ADR 030](../../decisions/030-component-post-init.md)): it fills defaulted
parameters, assigns `self.access`, and adds to `self.context_data`. The
constructor call `as_view()` makes is the only construction contract.
`get_view_kwargs()`, which returned constructor kwargs as a dict, and
`as_page()`, which responded with a component a view had constructed (ADR 023),
are removed in 1.2.0. A class that still defines `get_view_kwargs()` fails when
it is defined.

The component is introduced once before rendering, with the same signed root
address and child entries as a template-tag stamp. Unknown or missing
parameters retain the component's normal constructor errors, and an
authorization denial at introduction responds 403.

A component's view template comes from its `view_template` class attribute,
and `as_view(view_template=...)` overrides it for one URL, in the way Django's
`as_view()` keyword arguments override class attributes. Without a view
template, the response is the component's declared template as an HTML
fragment, including its addressed root. With one, the response is the view
template, rendered with the component and its `context_data` in its context:
the view template contains the component, and the no-argument
`{% glue_component %}` tag marks where it renders, using its declared template.
Outside a component view, that tag form raises an error. A view template
includes `{% django_glue_init %}` to boot the client. `view_template` was named
`layout_template` in 1.1; a class that still defines `layout_template` fails
when it is defined.

A view template does not replace the component's `template`. The component
always renders with its declared template, so later `render()` calls return
the same component fragment rather than a whole page. `template=` is
deliberately not an `as_view()` argument: a per-view override of the
component's own template would have to survive reconstruction from the signed
identity, which is not designed.
Either route remains compatible with `Glue.view` content negotiation and its
ordinary middleware checks.

Django view decorators may guard the URL, as with any other view. That guard
applies to page retrieval; later addressed component calls use their own
endpoint. A rule a project's middleware enforces by URL reaches those calls
through the middleware's `process_glue_call` hook, which runs for each called
object against the path that issued it (ADR 035). The component's `access=`
value caps the signed operations, while
`is_authorized(request, operation)` enforces current application permission at
introduction and on later calls. An `is_authorized()` denial during direct URL
rendering becomes Django's HTTP 403 response.

A view decorator may instead be placed on `is_authorized()` with Django's
`method_decorator`, so that one declaration guards the page load, a stamp and
every later call (ADR 033). A decorator that stops the request answers with a
response or raises `PermissionDenied`; either is a denial. During direct URL
rendering a denial that carries a response returns that response, which is how
`login_required` redirects to the login page, and any other denial is the 403.

#### Keys

A key identifies a child among its siblings and **is chosen where the child is
rendered**, not declared by the component, as with Blazor's `@key` and React's
`key`. Uniqueness only means something relative to a parent: the same
`TimeEntryDay` is unique by `date` under a single-user dashboard and by
`(user_id, date)` under a team grid.

```django
{% for cell in component.cells %}
    {% glue_component 'time_tracker/time_entry_day' date=cell.date user_id=cell.user_id key=cell.key %}
{% endfor %}
```

`key=` is an ordinary Django filter expression, and its resolved Python value
is the key: the scalar type survives, and a composite key is a tuple the
render context supplies (here `cell.key` is `(user_id, date)`). Django's
template language has no tuple literal, so composite keys come from the
context rather than from a key grammar; literal scalar keys remain available
for fixed variants.

- In Python, an addressed collection adapter declares the key for its items,
  so it is still the collection choosing, not the item. Querysets and formsets
  provide their own keyed addressed collections. A `Glue.attr(...)` list holds
  ordinary serializable data unless its items are meant to be proxies: a list
  holding Glue objects, or a declaration naming a `glue_factory` that turns
  raw items such as model instances into Glue objects, becomes an addressed
  `SequenceGlue`. A list mixing Glue objects with raw items and no factory is
  an error, never plain data.
- A server-authored stamp inside a Django loop supplies `key=`.
- The component target and canonical key are baked into the child's
  address at stamp time, and the address is signed as the policy name. The same
  key may be used by different child targets under one parent; two instances
  of the same target and key are the same logical child.
- Server-authored parameter changes do not change that address. For example, a
  form child keeps its temporary key when `target_pk` advances after creation;
  only a later parent render can explicitly replace it under another key.
- A key must stay the same for the same logical child across renders. A loop
  index is never a key.

Resolved keys must be immutable, key-safe scalar values supported by Glue's
serializer registry, or non-empty tuples of those values. Glue canonicalizes
the typed value rather than calling `str()`, so integer `1`, string `"1"`, and
composite `(1, "2")` cannot collide. Mutable containers, Glue objects, Django
models, forms, and querysets are not keys.

An address is a path whose segments are unique only among siblings. Its debug
form may look like `dashboard.TimeEntryDay[(184,2026-09-09)].entries[471]`;
the wire representation is opaque and never reparses that display spelling. A
component with no same-target sibling needs no explicit key. Multiple instances
of the same target under one parent require distinct keys even outside a loop.

Missing and bad keys fail loudly rather than degrading to positional matching:

- A server stamp rendered under a Django `forloop` without `key=` is an error.
- Duplicate target/key pairs under one parent are an error.
- A direct `forloop.counter` or `forloop.counter0` key is rejected.

#### Composition mechanisms

Three shapes are kept, for different jobs:

- **Callable namespace** — an explicit `Glue.namespace(...)` marker creates a
  stable dotted client path such as `user.services.processor.send()`. The complete
  callable path belongs to the owner's schema and capability and targets the
  owner's own policy; the intermediate namespace objects have no state, address,
  policy, or lifecycle. The marker wraps the ordinary class attribute a project
  already writes and forwards its descriptor untouched, so binding stays the
  provider's business and existing service declarations need no rewrite. A
  provider needing construction arguments is declared as an annotated function
  instead, the same "annotation declares, body produces" shape a child-producing
  `@Glue.property` uses. Either way it is declared wherever `@Glue.attr` attributes
  already are — on a Django model or queryset class, at the `Glue.model(...)`
  configuration boundary, or on a `BaseGlue` subclass. `Glue.attr(...)` remains
  state-and-callable only and cannot declare a namespace.
- **Named child** — a typed property on any addressed Glue object, or equivalent
  built-in adapter declaration, returns a configured Glue object at a fixed
  path such as `entry.form`. The introduced object has its own address, token,
  state, and lifecycle. The owner's signed `children` map carries its address,
  never its policy or state.
- **Keyed collection** — dynamic membership, add/remove/reorder, as an ordered
  stable-key list resolving independently addressed children rather
  than a positional manifest array (`SequenceGlue` currently names items
  `f'{name}.{index}'`). The canonical transport and admission rules are defined
  in `state-model.md` §8.

### 6. Replaced HTML is morphed with Alpine.morph

Server-rendered HTML that replaces existing content is always applied with
`Alpine.morph`; glue never replaces DOM any other way. Insertion
(`renderInsertAdjacentHtml*`) stays plain insertion, and state changes reach
the DOM through Alpine's bindings without glue writing nodes. Morph boundaries
are component boundaries, and addresses supply the node keys.

When a response contains both `computed_data` and HTML, the successor token and
`computed_data` are assembled and reconciled first, and the HTML is morphed
second. The state model preserves editable values changed after the request was
sent; morphing preserves the corresponding DOM nodes, Alpine scopes, focus, and
caret. Neither mechanism substitutes for the other.

Conditional re-rendering and polling build on this boundary:

- Rendered roots carry `data-glue-html-hash` computed from the raw template HTML
  before root attribute injection. Mounted refreshes and action re-renders send
  the current `html_hash`; when unchanged and no new children were introduced,
  the server omits `html`. Callables marked `skip_rerender=True` may request a
  re-render dynamically via `Component.request_rerender()`.
- After a component applies updated HTML, it notifies `component.$onRender(cb)`
  subscribers and dispatches a non-bubbling `glue:rendered` DOM `CustomEvent`
  on `$el` (omitted when the server skipped sending `html`).
- `proxy.$poll(intervalMs, options)` and `x-glue-poll` schedule non-overlapping
  `setTimeout` refreshes with `silent: true` by default, pausing on hidden tab
  or offline state and catching up on resume.

- A component template has a **single root element**.
- Subtrees owned by third-party JavaScript (ECharts, flatpickr, Bootstrap
  widgets) opt out with an ignore attribute.
- Wholesale reorder of a collection goes through keyed `x-for`, not server
  re-render, because morphing does not reliably relocate nodes on a full
  reversal.

### 7. Glue objects are independent addressed islands

Every addressed Glue object owns the policy token for its own canonical address. A child
token does not embed its parent's token, ancestor state, or sibling state, and
a parent token does not embed child policies. An owner token carries only a
shallow signed `children` map from canonical paths to addresses, allowing the
client to preserve, replace, or remove relationships authoritatively. The
independently addressed children still own their own policies and state
snapshots.

This follows Livewire's useful boundary: nested components are independent
islands, ordinary interactions submit only the target snapshot, and reactive
parent/child work selectively bundles independent component messages. Glue
generalizes that boundary from UI components to every addressed Glue object.

Livewire's islands are its nested components. Its form objects are not
islands: each is a property in its component's state, and its counterpart in
Glue is ADR 042's form held as state, built from its values alone. A child
form is an island, with its own token and access, that its owner sees on every
path (ADR 049): a call, the re-render after it, and a refresh each carry the
child the user changed, and its owner reads it there as a call does.

This is the shared Glue-object transport contract, not a component-only state
mechanism. A component, `ModelGlue`, `FormGlue`, `QuerySetGlue`, `FormSetGlue`,
`SequenceGlue`, `FunctionGlue`, or custom `BaseGlue` object is one independently
addressed object. Nesting affects composition and client lookup, not ownership of
the signed state. Leaves such as form fields remain part of their owning
object’s token unless they are themselves exposed as nested Glue objects.

The same composition path therefore applies when no UI component participates.
A `ModelGlue` may introduce a configured `FormGlue` at `model.form`; a
`QuerySetGlue` may introduce keyed `ModelGlue` rows; a `FormSetGlue` may
introduce keyed `FormGlue` objects; and a custom `BaseGlue` may return any
configured Glue family from a `@Glue.child`. Components add HTML rendering and
mount lifecycle, not a privileged object-composition mechanism.

Client syntax remains intentionally fluent across the boundary. For example,
`model.services.increment_age()` may call the complete namespaced attribute
`services.increment_age` through the model token, while `model.form.save()`
calls the local attribute `save` through the child form token. The object-graph
facade hides that routing distinction but never merges the two capabilities.
The server-side attribute registry, signed child references, and client address
registry—not dotted spelling—determine the target.

The default interaction sends only the target object's address, token, updates,
and optional call. Parent calls initiated from a child are addressed to the
already-mounted parent proxy and use the parent's token directly; the child
does not grant or reconstruct parent authority. Likewise, a queryset operation
uses the queryset's token, while an operation on an independently introduced
row or form uses that object's token.

When an interaction genuinely affects several addressed objects, the client
may batch their independent request entries in one HTTP request and the server
returns one successor entry per affected address. This supports independent
refreshes and established Glue-family composition without an ancestor-token
stack. Each token is verified against its own target and current authorization.
Batching changes transport coordination only; it does not merge capabilities,
state snapshots, proxy identities, request queues, or causal histories.

A child save followed by a parent refresh is therefore two causally ordered
requests. The child result or declared event may tell composition code to issue
`parent.$refresh()` with the parent's own token after the save response is
applied. Merely placing both operations in one batch does not guarantee that
the refresh observes the save. If the transition must be atomic, one
authorized callable owns the complete operation. The server neither discovers
the client dependency graph nor manufactures parent authority from the child
token.

#### Refresh is an addressed Glue-object operation

Every addressed Glue object exposes `$refresh()`. It sends an ordinary request
for that address with its current policy token and **no** editable updates, and
invokes no application callable. The server reconstructs and reauthorizes the
object through its normal adapter, recomputes its current downward output, issues
a successor token, and the client applies the ordinary three-way reconciliation.
Refresh is therefore shared by components, models, forms, querysets, formsets,
sequences, functions, and custom objects rather than being a component lifecycle
hook.

`$refresh({includeChanges: true})` additionally admits the address's pending editable
updates before re-deriving. Keeping that opt-in is what makes refresh safe as the
polling primitive: a polled form must not push a half-typed draft on every tick
and have each response acknowledge it as canonical. The full contract is in
[`state-model.md`](state-model.md#6-effects-and-fragments-are-separate-channels).

The adapter determines what returning to its authoritative source means. A
model refetches and reauthorizes its row before reapplying its retained draft
overlay; a form reconstructs its bound form without discarding admitted raw
values; and a queryset reruns its query. A mounted component recomputes its
properties, renders its template, and morphs its root as part of `$refresh()`;
an unmounted component still returns the rendered HTML for a host to mount.
Application code does not invoke `render()` to reconcile a component after a
mutation. The reconciliation rules in `state-model.md` §5 preserve edits made
while the refresh is in flight. Refresh never means reset.

A successful callable on a component re-renders that component in its own
response, from a fresh instance reconstructed from the successor token, so an
action needs no follow-up `$refresh()`
([ADR 022](../../decisions/022-component-callables-re-render-by-default.md)). A
callable whose declared result is a Glue object does not re-render its component,
and `skip_rerender=True` opts any other callable out, unless the callable changed
one of the component's retained values. A callable whose response redirects
never re-renders, even when it changed a retained value, because the browser is
leaving the page
([ADR 037](../../decisions/037-a-redirecting-call-does-not-re-render.md)). Only
the component whose callable ran re-renders; its owner and other components
refresh as described below.

Glue does not attempt to infer a dependency graph from a model save. Arbitrary
query predicates and computed properties make that both incomplete and
surprising. Composition code names the live proxies whose views are now stale
and calls them directly:

```javascript
await entry.form.save()
await Promise.all([day.$refresh(), dashboard.$refresh()])
```

The client deduplicates refreshes by canonical address and queues each behind
that address's in-flight work. A missing or disposed target is ignored, and
independent refresh entries scheduled together may be selectively batched in one
HTTP exchange. There are no server-authored refresh targets, wildcard paths,
inferred ORM subscribers, or global window-event names in the initial
contract.

#### Declared events communicate semantic outcomes

Any addressed Glue object may declare a one-shot server-to-client event. The
declaration uses the same public shortcut style as other Glue features:

```python
class EntryEditor(Glue.Component):
    saved = Glue.event()

    def save(self):
        entry = save_entry(...)
        self.saved(pk=entry.pk)
        return entry.pk
```

Invoking the event descriptor does not dispatch globally or run application
code on the server. It appends a semantic event to the current successful
response entry's `effects.events`. Only declared events may be emitted; their
names appear in schema so component stamping and client subscription can reject
unknown names. Event detail accepts ordinary serializable output values. A
configured Glue object instead travels through the callable `result` channel,
where its address and lifecycle ownership are defined.

Because a rendered component bridges its declared events to real bubbling DOM
events, event names are constrained in two ways:

- **Names that collide with standard DOM events are rejected at schema
  compilation.** A component declaring `change`, `input`, `submit`, `error`,
  `click`, `load` or any other event in the standard set would dispatch something
  indistinguishable from the native event to every ancestor listener on the page,
  including third-party widget code and spire's own form handling. The check runs
  against a published list when the class is defined, so the failure is a
  definition error rather than a runtime surprise.
- **Every bridged event carries its source address.** The `CustomEvent`'s
  `detail` includes a reserved `$address` alongside the declared detail, and the
  event also exposes the source proxy directly. An ancestor `@saved` listener
  filters on that address rather than on node identity, because a component's
  root element can be replaced by a morph while its address is stable — filtering
  on `event.target` would break exactly when the design's morph-preservation
  guarantees are doing their job. The reserved key is documented and rejected as a
  declared detail name.

The `{% glue_component %}` tag accepts typed parameters, `key`, and `access`.
It does not parse Alpine event handlers. A composing template may listen for a
child's bubbling DOM event on ordinary markup, or application code may subscribe
to the exact child proxy with `$on()`. The event detail carries the source
address so a DOM listener can filter multiple children under one ancestor.

The event source is the response entry's canonical address and active client
generation. Every Glue proxy provides a source-scoped listener independent of
whether it renders HTML:

```javascript
const stop = entryEditor.$on('saved', event => {
    console.log(event.detail.pk)
    dashboard.$refresh()
})
```

`$on()` returns an unsubscribe function and source disposal removes all of its
listeners. A rendered component additionally dispatches a real bubbling
`CustomEvent` with the same name and detail from its current root. This is the
Alpine-facing delivery path: `@saved`, `x-on:saved`, `$event.detail`, `.once`,
`.stop`, and an explicitly chosen `.window` listener retain their ordinary
browser meanings. Glue does not maintain a second global event bus or dispatch
directly to a named component.

A source-scoped `$on()` handler is bound to the exact child's source even when a
descendant emits an event with the same name. General ancestor DOM listeners
receive normal bubbling semantics and may inspect the address in event detail.
A model, form, queryset, or other non-rendered Glue object has no canonical DOM
root and therefore exposes the same event only through `$on()`. The
source-scoped proxy event is the universal contract; the component DOM event is
its browser integration.

A component that depends on another object's changes declares it on its
class (ADR 024, ADR 025, ADR 039): `rerender_on = (OtherComponent.event,
SomeForm.saved, ...)` re-renders it when any mounted Glue object, a component,
form, model or queryset, emits one of those events, and
`@Glue.listener(ChildComponent.event)` runs a method first, for events from its
component descendants by default (`scope=GlueEventScope.DESCENDANTS`), or across
mounted siblings anywhere on the page when opted in with
`scope=GlueEventScope.PAGE` (`static_data.page_listeners`). Every Glue object's `static_data.event_ids` maps
each event it declares, on its class or an attribute provider's, to the
event's identity. A component's signed identity records its ancestor chain: the
component whose template stamped it or whose callable returned it, then that
component's chain; no other Glue object has one. When any object's response
carries an event, the client
calls the built-in `$receive` callable on each mounted component whose
`static_data.rerender_on` names the event's identity, and on each mounted
ancestor whose `static_data.listeners` does, passing the event, its detail, and
the source's current token. A call names, as its `receivers`, the mounted
objects that would react to an event its object declares, and the server
answers them in the call's own response from the events the call emitted
([ADR 044](../../decisions/044-a-call-answers-the-receivers-of-its-events.md));
the deliveries left over travel in one request. The server verifies that the source token is genuine and that its
class, or an attribute provider's class its identity names, declares the event,
runs the matching listeners only when the source
names the receiving component among its ancestors, and re-renders the
component when an event is in its `rerender_on` or a listener that ran does not
skip rendering. The source's own morph waits for those calls, so the source and
the components reacting to it change together. Listener routing follows the
signed ancestry, not the DOM, so it does not depend on bubbling or on where a
host mounts a returned component.

A component's re-render after page load keeps the stamped children the client
reports mounted (ADR 025): the tag emits a `<template data-glue-keep>`
placeholder, and the client keeps the live child, with its state. A child's
address includes a hash of the parameters and access its stamp passes, so a
child stamped differently renders fresh. A stamp marked `rerender_with_parent`
always renders, for a child that is a plain view of its parent's data.

Components expose their DOM relationship without requiring a global string
name. Within a component template Alpine's `$glue` magic resolves the current
component proxy. Plain JavaScript can resolve the nearest component from an
element and then use the same proxy API:

```javascript
const editor = Glue.from(document.querySelector('#entry-editor'))
editor.$on('saved', event => console.log(event.detail.pk))
await editor.save()
```

`component.$el` returns its current root, while `Glue.from(element)` walks to
the nearest addressed component root. Root association follows the component
address across morphs, and both lookup forms fail after disposal rather than
returning a stale incarnation.

Events are delivered after the complete originating response has been applied,
so a handler observes the successor state, introduced result objects, and any
completed morph. A handler that calls or refreshes another Glue object uses
that object's own token. If the response fails, queued events are discarded;
if the response is lost, they are not retried as durable messages.

Client code can construct a browser event with the same name, so observing a
DOM event is never proof that a server action succeeded. This does not weaken
server authority: any callable reached by an event handler still admits and
validates its arguments and checks its own policy. Glue event declarations
control what the server may emit, not what JavaScript may do within its own
page.

This does not preserve the old `before` / `after` / `error` listener system.
Those hooks observe client transport by callable name and have no consumers;
declared events are semantic outputs chosen by server code. Built-in adapters
may declare documented events where the meaning is unambiguous—for example a
successful form or model `saved` event—but Glue does not synthesize an event
from every callable name or validation failure.

#### Shared derivation follows ownership

Request batching and shared derivation are separate concerns. Batching reduces
HTTP overhead; it does not create a cross-address evaluation context, pass a
parent's derived output into a child, or make one object's result depend on
whether another unit happened to share its request. Every bundled unit must
reconstruct and derive the same result it would have produced alone.

The rule is **compute together, own together**. When several displayed regions
require one coherent or expensive read, one addressed Glue object owns that
read and exposes the resulting values through several `@Glue.property`
declarations. A private `cached_property` shares the work within that Python
object for the current request. Template partials and keyed Alpine regions may
divide its presentation without becoming independent components merely because
they are visually separate.

Applied to the time-entry dashboard, the dashboard owns `user_id` and
`week_of`, constructs one cached `TimeEntryPeriod`, and derives both the weekly
summary and keyed day data from it. Day cards are presentation regions unless
they genuinely need independent server state or lifecycle. Creating a form can
remain an authorized dashboard callable that accepts a date and returns a
configured transient `ModelGlue`. After save, one `dashboard.$refresh()`
recomputes the coherent week rather than separately querying a dashboard and a
day component.

An independently addressed child instead receives the minimum signed
parameters needed to reconstruct itself and performs its own derivation. That
independence has a real cost and should be chosen for independent interaction,
lifecycle, or loading—not as a template-partial mechanism. If unrelated
addresses need application-wide caching, they use an ordinary application
service or Django cache with explicit freshness semantics. Glue does not add a
request-scoped `derive`, provider, or cross-object memo API whose behavior
would change when the client bundles requests.

The signed `children` map records semantic ownership and lifecycle. DOM-node
associations remain local client-registry bookkeeping and never enter the
policy. Collection membership or order that the server consumes separately
continues to follow the state model's signing test.

#### Disposal follows address ownership

Disposal is a client lifecycle, not a Python component hook. Every live address
has exactly one lifecycle owner: the page owns top-level Glue objects, and an
addressed object owns each nested object it introduces. JavaScript references
to a proxy do not become owners. Introducing one already-live address under a
different owner is an error.

An address is disposed when its component root is removed during a morph, its
owner authoritatively removes it from a keyed collection or successor
`children` map, an `effects.dispose` entry removes a nonvisual object, or the
page unloads. Disposal recursively removes the addresses that object owns,
including transient callable results, whose ownership the client registry records
at registration rather than reading from a signed map. This ownership
contract applies to components, forms, models, querysets, formsets, sequences,
functions, and custom Glue objects; only components additionally own DOM and
Alpine cleanup.

Each client registry entry carries a local, monotonically increasing
generation for that address. A request captures the registry entry and its
generation. Its response entry is applied only if that exact generation is
still active. Disposal cancels queued calls, aborts a single-address in-flight
request where possible, runs Alpine and registered client cleanup, recursively
disposes owned addresses, and removes the entry from the active registry. A
shared batched request is not aborted; response entries for disposed generations
are discarded individually.

Existing references to the disposed proxy become tombstones and reject later
calls rather than silently targeting a future object. Reintroducing the same
canonical address creates a new proxy generation and calls `__post_init__()`
again.
This prevents an old response from patching a new client incarnation at the
same address without weakening the one-live-proxy-per-address invariant.

There is no server-side `dispose()` hook. A browser cannot reliably notify the
server when a node or tab disappears, and no server resource may depend on
such notification for correctness. Durable cleanup uses an explicit callable
and ordinary transaction. Client disposal also does not revoke an otherwise
valid signed token; replay and server-side invalidation remain the separate
token-freshness concern in `state-model.md`.

### 8. Callable results may introduce configured Glue objects

An authorized callable may directly return one already-configured `BaseGlue`
object as a transient child; it is not limited to returning `Glue.Component`.
Its Glue-object return annotation declares that result shape. The response
pipeline binds the object to the current request, gives it an opaque transient
key beneath the caller's address, caps its capability by the caller's effective
capability and current authorization, issues its independent policy, and
encodes the callable result as a reference that the client resolves to the
registered reactive proxy.

The public `Glue.model`, `Glue.form`, `Glue.queryset`, and `Glue.formset`
shortcuts remain the preferred way to construct and configure such results;
custom `BaseGlue` types are constructed directly. In a callable-result context
the response pipeline supplies lifecycle ownership and the final address;
application code does not flatten or splice transport entries as
`TimeEntryDayGlue._build_time_entry_payload` does today.
Direct adapter construction remains an advanced/internal path rather than the
documented default.

The family shortcuts therefore support two contexts: their established
request-and-name form registers a page-owned object from a view, while their
non-registering construction form omits those values and returns a configured,
unbound object for a child property or callable return. The generic
`Glue.object(request, glue)` helper remains root registration only. Binding an
unbound object as a result supplies the request, generated transient address,
and owner.

```python
class TimeEntryDay(Glue.Component):
    @Glue.attr(required_access=Glue.Access.ADD)
    def new_entry(self, request: HttpRequest) -> ModelGlue:
        entry = TimeEntry(period=self.date, user=request.user)

        return Glue.model(
            target=entry,
            access=Glue.Access.ADD,
            fields=['id', 'period', 'project', 'allocated_hours'],
            form=TimeEntryForm,
        )
```

Creation uses the dedicated `ADD` level from ADR 009. The unsaved model may be
edited and saved as a creation draft, but an ADD-only result becomes `VIEW`
after its signed target identity advances to the persisted primary key. A
callable that needs the resulting row to remain editable must itself require and
return `CHANGE`.

The transient form or model result has no HTML requirement. Client code may
pass its proxy into an existing Alpine/modal scope and explicitly dispose it
when that scope closes; owner disposal and `effects.dispose` remain fallback
terminal paths. A transient result's lifecycle ownership is recorded by the
client registry rather than in the owner's signed `children` map — see
[`state-model.md`](state-model.md) §10 — so disposing it when a modal closes
leaves nothing dangling, and repeated calls do not accumulate in the owner's
token. A returned component additionally produces the standard HTML
envelope and receives automatic disposal when its root is removed. It arrives
rendered: its introduced entry carries, under `answers`, the entry its first
argument-free `render()` would be answered with, so the client shows it without
a second request, unless it was constructed with `defer_render=True`
([ADR 043](../../decisions/043-a-returned-component-arrives-rendered.md)).
Components are therefore the convenient rendered case, not a transport
requirement.

Glue never turns a raw Django model, form, formset, or queryset into a live
Glue object merely by inspecting its runtime type. Type recognition cannot
infer safe fields, relations, forms, filters, ordering, calls, or access. If a
raw Django object reaches a callable-result or attribute serialization boundary
where no ordinary serializer applies, Glue rejects it loudly and directs the
developer to a configured `Glue.*` shortcut. Developers who intend plain data
must explicitly project it to serializable values.

Glue does not recursively inspect an ordinary dictionary, list, tuple,
dataclass, or other result container for hidden Glue objects. Such a result is
rejected if it contains `BaseGlue` anywhere below its root. A callable may
return ordinary serializable data, one directly declared Glue object, or a
configured addressed collection such as `QuerySetGlue`. A future explicit
`Glue.dict(...)` family may provide mixed named values and children without
weakening this boundary; it is tracked in `roadmap.md`.

The same rule applies to child declarations: a configured Glue object is
introduced only through the shared addressed-object paths above; returning a
raw ORM/form object does not silently expand the public interface. This
preserves automatic transport ergonomics without making automatic exposure a
security policy.

## Evidence: Morph Spike

`django_glue/tests/e2e/test_lab_morph.py` against
`test_project/lab/views/morph_views.py` (`/lab/morph/`). A region of four
cards, each with a stable `id` and `key`, local Alpine state, a text input,
and one card with a subtree written by imperative JavaScript. Re-rendered
server HTML is applied under three strategies. The verified run is 13 passed,
10 failed; every failure is a replace or idiomorph case except Alpine.morph's
full reorder.

| | replace (previous) | idiomorph | Alpine.morph |
|---|---|---|---|
| Server content lands | pass | pass | pass |
| Local Alpine state survives | fail | fail — DOM desync | pass |
| `init()` not re-run | fail | pass | pass |
| Focus and caret survive | fail | fail | pass |
| Nodes relocate on full reorder | fail — rebuilds all | pass — exact¹ | partial (2 of 4) |
| Dropping a card leaves siblings intact | fail | fail — DOM desync | pass |
| Ignore attribute protects third-party DOM | n/a | pass | pass |

¹ Relocation is exact, but `test_state_follows_card_across_reorder[idiomorph]`
still fails: once the nodes move, the relocated card's rendered state desyncs
exactly as in the state rows above.

Findings:

- **Replacement fails every preservation case** and rebuilds every node on
  reorder.
- **idiomorph is silently wrong with Alpine.** It preserves nodes and Alpine
  scope objects, then patches rendered output back to the raw server HTML.
  Alpine does not re-run its effects because its state did not change: the
  scope holds `counter: 2` while the DOM is empty, and `x-show` panels lose
  `display: none`. This is why a framework-agnostic morph default was
  rejected rather than merely ranked lower.
- **Alpine.morph passes everything except full reorder**, where its keyed
  lookahead relocated two cards and rebuilt two. That case belongs to keyed
  `x-for` (§6).
- **Stable ids drive exact relocation.** idiomorph's perfect reorder came from
  `id` matching, which canonical addresses provide.

## Consequences

- **Supersedes `docs/roadmap/proxy_instance_management.md`.** Per-access
  proxy construction existed so proxies were built after Alpine's `initTree`.
  Glue now makes objects reactive itself, when it hands them out or updates
  them rather than when it constructs them, which resolves the start-up
  order (see §2).
  The decision's second objection — that a singleton makes cross-scope
  coupling the default — applied to a global accessor, not to a mounted
  component tree. GLUE-93 is expected to disappear rather than be fixed. The
  singleton registry and `reactiveSelf()` removed in `b36df60` are recoverable
  from history.
- **`AGENTS.md` layering rules change.** The framework-independence rule is
  retired. *"`GlueClient` stays namespace-agnostic"* and *"proxy-specific
  behavior lives on the proxy class"* are unaffected and remain in force.
- **`docs/roadmap/adapter_refactor.md`** describes Glue as *"a general Python
  object proxying system."* That remains true of the Python side; the client
  is now Alpine-specific. The roadmap should say so.
- **The HTML envelopes are unified.** `GlueTemplateResponse` and negotiated
  `Glue.view` responses use `render_html_payload()` to produce HTML and the
  shared flat `objects` collection. Attribute transports carry the HTML result
  in their addressed response entry; view transports return the HTML envelope
  directly. `client_js/src/htmlRenderer.ts` handles the public render methods.
  `TemplateGlue` and its template proxy are removed.
- **`Glue.view` uses the target URL's middleware chain.** It requests the actual
  same-origin target with a Glue-specific `Accept` media type. A response
  middleware packages the rendered HTML and introduced objects, but never changes
  authorization or dispatch. The central redispatch endpoint and synthetic
  request wrapper are removed; views require no Glue-specific decorator or
  registration. The precise transport contract is in `state-model.md` §6.
- **The state transport is governed by `state-model.md`.**
  `takes_client_state` and `updates_client_state` are removed. Requests derive
  editable updates from canonical versus ephemeral state; responses carry an
  addressed successor policy token and `computed_data`, which are assembled and
  reconciled without replacing newer local edits.
- **Stale documentation.** `AGENTS.md` still documents the removed
  `proxies/` package, `@action`, and session-based registration, and
  `docs/architecture.md` is partially stale on signing and expiry.

## Rejected Alternatives

- **django-unicorn** — server-rendered diff on every interaction; round trips
  for trivial local state, and component state on the wire.
- **Tetra** — co-compiled Python and Alpine; an opaque transpile boundary.
- **django-components** — server-side composition with no state model.
- **Lit** — real client components, but the backend contract is left to the
  application, which is the part Glue already provides.
- **Housing the system in django-spire.** Spire cannot fix GLUE-93, the
  envelope split, or the identity model, all of which are glue internals.
  Passing template paths rather than definitions avoids the concern behind
  spire's modal ADR, which rejected glue owning presentation.
- **A framework-agnostic morph seam with an idiomorph default.** Measured to
  desync silently from Alpine state (see Evidence). Degrading to replacement
  would at least fail visibly, but became moot once Alpine was a dependency.
- **Render-first components**, where every interaction can return fresh HTML.
  Regresses the dashboard toward django-unicorn and multiplies payload for
  values state already carries.
- **Parent-held children only.** Keeping every child as a parent attribute
  prevents stamping components from templates.
- **Implicit parameter-source detection.** Looking for the same expression in
  Django and Alpine scopes makes typos change trust domains and makes meaning
  depend on incidental context. The template-tag arguments are Django filter
  expressions; Alpine-bound construction remains a separate future design.
- **A component-only private event bus.** It duplicates Alpine's expression,
  modifier, bubbling, and listener-lifecycle machinery and makes ordinary
  `addEventListener()` unable to observe component outcomes. Proxy `$on()`
  remains necessary for non-rendered Glue families, while rendered components
  bridge the same declared event to a standard DOM `CustomEvent`.
- **Ancestor tokens embedded in child policies.** This duplicates state at
  every nesting level, makes token size grow with tree depth, and couples a
  child's authority to unrelated ancestors. Independent per-address policies,
  explicit sequential reactions, and transport-only batching support the same
  interactions without the copies.
- **Public `hydrate()`, `dehydrate()`, or `boot()` hooks.** They allow
  application code to interpose on signed reconstruction, duplicate the
  serializer and injection systems, and encourage per-request side effects.
  Glue keeps the reconstruction pipeline fixed and framework-owned.
- **A server-side `dispose()` hook.** Browser and network teardown is not
  reliable enough to guarantee it runs. Address cleanup is client-side;
  durable application cleanup must be an explicit authorized operation.
- **Implicit adaptation of raw Django objects by runtime type.** A model,
  queryset, form, or formset does not carry an exposure policy. Glue transports
  directly declared, configured `BaseGlue` results but requires a `Glue.*`
  family shortcut or explicit adapter configuration before it creates a live
  client object.
- **Derived data as parameters.** Signs page data into every token and makes it
  stale by construction. Parameters carry inputs; recomputable results remain
  derived output.
- **Keys declared on the component (`key=True`).** Uniqueness is relative to
  the parent, so the same component needs different keys under different
  parents. Blazor and React both key at the render site.
- **A class-level default key with render-site override.** Avoids repeating
  the key, but keeps a list concern on the item and hides the choice from
  the render site where uniqueness is actually decided.
- **A separate `Glue.prop` / `Glue.data_prop` declaration.** Duplicates the
  server-state role of bare `Glue.attr(x)` and splits one established
  vocabulary in two; `parameter=True` separately makes the external input
  contract explicit.
- **Other names for `parameter`.** `suppliable` read poorly; `input` shadows a
  builtin and trips ruff `A002` in glue's own signature; `init` inverts
  dataclasses' opt-out default and collides with Alpine's `init()`;
  `settable` is confusable with client-writable state; `optional` says a
  value is not required but not that it is accepted from outside.
- **Delaying glue's start-up until Alpine loads.** Breaks inline scripts that
  use `Glue` during parsing, including the `Glue.onMessage` setup in spire's
  and the test project's base templates, and requires template changes in
  every project.
- **Keeping Alpine external.** Initially preferred because projects already
  loaded it. Superseded by bundling: one runtime and pinned core/morph versions
  simplify installation. Projects migrate by removing the external core and
  morph scripts; deferred optional plugins still register before Glue starts
  Alpine.
