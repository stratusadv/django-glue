# Components

A component is a Glue object with a Django template. Put its class in a
`components.py` module or `components/` package; Glue resolves it lazily when
its tag is used. [Where components are found](#where-components-are-found)
covers the lookup.

```python
from django_glue import Glue


class CounterCardComponent(Glue.Component):
    template = 'counter/card.html'

    start: int = Glue.ComponentParameter()
    count: int = Glue.attr(0, editable=True)
    counted = Glue.event()

    def __post_init__(self, request):
        self.count = self.start

    @Glue.attr
    def increment(self):
        self.count += 1
        self.counted(value=self.count)
```

`__post_init__()` is where a component is validated and set up. It runs once,
when the component first appears on a page: after its parameters are assigned
and it is authorized for the request, and before its first policy and HTML are
produced. [Set a component up in `__post_init__`](#set-a-component-up-in-__post_init__)
covers what it can do.

Stamp it with the ordinary Django template tag:

```django
{% load django_glue %}
{% for start in starts %}
    {% glue_component 'gorilla/counter_card' start=start key=start %}
{% endfor %}
```

The first argument names the component as a snake_case path: an optional
directory, then the component name. The last segment names the class —
`counter_card` resolves to `CounterCardComponent` (else `CounterCard`) — and the
segments before it are a directory, so the component must live in the
`components` module or package that is a child of that directory. Glue imports
and scans it lazily on first use; the file it lives in does not matter.
[Nested directories and dotted paths](#nested-directories-and-dotted-paths)
covers a component inside a directory of a `components` package. Named
arguments resolve as Django filter expressions, so `start=start` passes the
Python value. Only declared parameters are accepted. `key` is required inside
a loop, must remain stable for the same logical child, and cannot be a loop
index. `access` may override the component's default `VIEW` access. A component
template must render exactly one HTML root element; Glue adds its address
marker to that root.

```django
<section>
    <button @click="component.increment()">Increment</button>
    <span x-text="component.count"></span>
</section>
```

## Where components are found

Glue looks up a tag's directory the way Django looks up a template, configured
by one setting shaped like `TEMPLATES`:

```python
DJANGO_GLUE_COMPONENTS = {
    'DIRS': [BASE_DIR / 'app'],
    'APP_DIRS': True,
}
```

- `DIRS` lists directories, searched in order. It defaults to `[BASE_DIR]`.
  With the setting above, `time_tracker/time_entry_day` is looked up in
  `BASE_DIR/app/time_tracker/components`.
- `APP_DIRS` defaults to `True`. The tag's directory is then also read as a
  package path, and that package is searched when it is an installed app or
  lies inside one. `django_spire/comment/comments` finds `CommentsComponent` in
  `django_spire.comment.components`, in any project that installs that app.

Both keys are optional, and so is the setting.

Every `DIRS` entry is searched before the installed apps, and the first
location whose `components` module defines the class wins. To override a
library's component, define a class with the same name at the same tag path
under one of your `DIRS`:

```
app/django_spire/comment/components.py    # your CommentsComponent wins
```

A tag that no location defines raises `GlueComponentRegistrationError`, naming
every module searched. A `DIRS` directory must be importable: one that holds a
`components` module outside every `sys.path` entry raises the same error, naming
the entry, instead of being skipped.

### Nested directories and dotted paths

A directory inside a `components` package is part of the tag. It goes after the
directory that holds the package:

```
gorilla/
└── components/
    ├── counter_card.py         {% glue_component 'gorilla/counter_card' %}
    └── modals/
        └── rename.py           {% glue_component 'gorilla/modals/rename' %}
```

The file name is still left out, and a nested directory needs no `__init__.py`.
`gorilla/rename` does not find `RenameComponent` here: Glue searches the
package a tag names and the modules directly in it, not the directories below
it.

A tag such as `gorilla/modals/rename` can also mean the `components` module of
a `gorilla/modals` directory. Glue looks for both. If both define the class,
the tag is ambiguous and raises `GlueComponentRegistrationError`, naming the two
classes; rename one, or stamp the one you mean by its dotted path.

A tag can also be the class's dotted import path:

```django
{% glue_component 'gorilla.components.modals.rename.RenameComponent' %}
```

A dotted path names exactly one class, which may live outside any `components`
module. It is not looked up in `DIRS` or the installed apps, so a project
cannot override a component stamped this way.

## Callable arguments

The arguments a browser passes to a callable are checked against their
annotations before the method runs, the same way editable values are:

```python
from typing import Annotated

from pydantic import Field, Strict

PageNumber = Annotated[int, Strict(), Field(ge=1, le=1_000)]


class ContactListComponent(Glue.Component):
    template = 'contact/component/contact_list.html'

    @Glue.attr(required_access=Glue.Access.DELETE)
    def delete_contact(self, pk: int) -> None:
        Contact.objects.filter(pk=pk).delete()

    @Glue.html_attr
    def rows(self, page: PageNumber) -> TemplateResponse:
        ...
```

- **Values are converted where they safely can be.** `component.delete_contact({pk: '12'})`
  calls `delete_contact(pk=12)`, so a value read from a `<select>` or a
  `data-` attribute, which is always a string, works as it is. `'abc'`, `1.5`,
  a list or an object is refused.
- **`Annotated` adds rules.** `Strict()` refuses anything that is not already
  the declared type, including `true` for an `int`. `Field(ge=1)` and Pydantic's
  other constraints apply as written.
- **A refused value runs nothing.** The call fails with `invalid_kwargs`,
  naming the argument, and so does a call that leaves out an argument with no
  default. Other objects in the same request are unaffected.
- **Leave an argument unannotated, or annotate it `object` or `Any`,** to
  receive whatever the browser sent.
- **An annotation must be importable at runtime.** A type imported only under
  `if TYPE_CHECKING:` cannot be resolved, and neither can a type no serializer
  handles, such as a model class: either raises `TypeError` naming the callable
  and the argument the first time the class is used. Pass a key and look the
  row up instead of annotating with the model. The injected `request` argument
  is the exception and may stay a type-checking import.

This applies to every Glue callable, not only to components. A `Glue.function`
target is the exception: it receives its arguments as one `kwargs` mapping,
so its own annotations are not checked.

## A form as state

When a component renders from a few form-shaped values, such as a list's
filters, declare them as an editable attribute typed as a Django form. The
attribute holds the form, bound to its values, and the values are the
component's own state: signed in its token, sent back by a refresh, and there
on every render.

```python
class AccountFilterForm(forms.Form):
    search = forms.CharField(required=False)
    account_types = forms.MultipleChoiceField(choices=AccountTypeChoices.choices, required=False)
    sort = forms.ChoiceField(choices=AccountSortChoices.choices, initial=AccountSortChoices.TYPE)


class AccountListComponent(Component):
    template = 'chart_of_accounts/component/account_list.html'

    filters: AccountFilterForm = Glue.attr(editable=True)

    def get_queryset(self) -> AccountQuerySet:
        accounts = Account.objects.by_company(self.request.company)
        if not self.filters.is_valid():
            return accounts
        return accounts.search(self.filters.cleaned_data['search'])
```

In the template, each field's value is `component.filters.<name>`, and its
label, choices and errors are `component.filters.$fields.<name>`, as a glued
form's are:

```django
<input type="search" x-model="component.filters.search" @input.debounce="component.$refresh({includeChanges: true})">
<span x-text="component.filters.$fields.sort.label"></span>
```

- **The form is bound from the first render.** With no default declared, the
  attribute starts as the form class called with no arguments. That form, one
  a `default_factory` returns, and one assigned in a call
  (`self.filters = AccountFilterForm()` resets it) are each bound to their own
  initial values, so `is_valid()` answers before the browser has sent anything.
- **Validate where you read.** Glue never validates the form for you. A field
  shows its errors after your code has called `is_valid()`.
- **The whole form travels together.** Changing one field sends all of its
  values, and all of them are signed in the component's token. Keep it to a
  few fields.
- **Import the form at runtime.** A form imported only under
  `if TYPE_CHECKING:` cannot type the attribute, which is then `None`.
- **Some fields cannot be state.** A form with a file field, a password field
  that does not render its value, or a field over a queryset
  (`ModelChoiceField`) raises `TypeError` the first time the component is
  used. A model form works when it has no instance, and offers no save.
- **The form is built from its values alone.** A form whose `__init__`
  requires an argument raises `TypeError` the first time the component is
  used, and any other argument you build it with, such as a `prefix`, is not
  kept.

Use a [child form](#save-several-forms-in-one-call) instead when a call
consumes the values, or the form edits a record, has rows, or has callables or
events of its own.

## A form field as state

When the state is one value the browser draws a control for, such as a list's
sort, declare it with `Glue.ComponentField` and a Django form field instead of writing a
one-field form. The field's `initial` is the value's default, and the value is
editable unless the field is `disabled`:

```python
class CustomerListComponent(Component):
    template = 'customer/component/customer_list.html'

    sort = Glue.ComponentField(forms.TypedChoiceField(
        choices=SortChoices.choices,
        coerce=SortChoices,
        initial=SortChoices.NAME,
    ))

    def get_queryset(self) -> QuerySet:
        return Customer.objects.order_by(*ORDERS[self.sort])
```

The attribute holds the field's cleaned value, here a `SortChoices`, and its
label, choices and `required` are `component.$fields.sort`, so a Spire field
include binds it with `glue_field='component.sort'`:

```django
<select x-model="component.sort" @change="component.$refresh({includeChanges: true})">
    <template x-for="choice in component.$fields.sort.choices" :key="choice.value">
        <option :value="choice.value" x-text="choice.label"></option>
    </template>
</select>
```

- **The value is always clean.** A value from the browser or the token, a
  default and a value you assign are each cleaned by the field. One the field
  refuses is refused as an update, and no error is shown: a control drawn from
  the field sends only what it accepts. A value a user may type wrong belongs
  in a form as state, whose errors are shown.
- **Some fields cannot be state.** A field over a queryset (`ModelChoiceField`),
  a file field and a password field that does not render its value raise
  `TypeError` when the class is defined.

## Lists: render rows as partials unless a row is live

**Render each row of a list as a template partial of the component that owns the
list. Make a row its own component only when the row is live: it holds state of
its own between requests, such as an inline edit mode and its draft text.**

Ask of each row: *does it need to remember anything between requests?* A row
that only shows data, or whose buttons can be handled by the list, is not live.
Its buttons call the list's callables with the row's key:

```python
class CommentsComponent(Glue.Component):
    template = 'comments/comments.html'

    @Glue.attr(required_access=Glue.Access.DELETE)
    def delete(self, request: HttpRequest, pk: int) -> None:
        Comment.objects.get(pk=pk, user=request.user).delete()
```

```django
<ul>
    {% for comment in comments %}
        <li>
            {{ comment.text }}
            <button @click="component.delete({{ comment.pk }})">Delete</button>
        </li>
    {% endfor %}
</ul>
```

The row markup can live in its own template and be included in the loop; it is
still part of the list component.

The key comes from the client, so the callable checks it: the lookup above only
finds the user's own comments.

**Why.** Every component on a page carries its own signed token and its own
address, and the browser tracks each one. A row component adds roughly 1.5 KB to
the page, most of it a token that does not compress, so 20 row components add
about 30 KB and 200 add about 300 KB, where the same rows as partials add almost
nothing. A partial costs only its HTML. Queries are not the difference: a list that
passes each row its loaded instance renders row components in one query (see
[model parameters](#model-and-dataclass-parameters)).

**When a row component is right.** A row that is live pays for itself:

- It keeps its own state, such as an edit mode and a draft, without the list
  tracking which row is being edited.
- An action re-renders only that row, so the response stays the same size however
  long the list is, where a list callable re-renders the whole list.
- Its authorization lives in one place, its initializer, instead of in every list
  callable.

Keep such lists short, tens of rows rather than hundreds, and have the list pass
each row the instance it already loaded.

Livewire and Phoenix LiveView give the same advice: Livewire asks whether a nested
piece "need[s] to be 'live'" before making it a component, and LiveView says to
avoid live components "merely for code organization purposes".

## Model and dataclass parameters

A component that represents a database row declares it by decorating a method
with `Glue.ComponentParameter`. The method is the parameter's initializer: it
turns the row's primary key into the instance the component works with, and it
applies whatever scope the component needs.

```python
class EntryModalComponent(Glue.Component):
    template = 'entries/modal.html'

    @Glue.ComponentParameter
    def entry(self, pk: int) -> TimeEntry:
        return TimeEntry.objects.active().select_related('project').get(pk=pk, user=self.request.user)
```

The method name is the parameter name, its return annotation must be a model
class, and it takes only the key. Pass the instance when you already have it, or
its key when you do not:

```python
entry = TimeEntry.objects.active().select_related('project').get(pk=entry_id, user=request.user)
return EntryModalComponent(entry=entry)
```

```django
{% glue_component 'entries/entry_modal' entry=entry.pk %}
```

- A supplied instance is used as is, with no query. A supplied key is resolved
  through the initializer on the first read of `self.entry`.
- Only the key is signed. Every later request passes it to the initializer with
  the current request, so scope is re-applied on every interaction. A row the
  initializer no longer returns fails that component with
  `model_instance_not_found`.
- A supplied instance must be loaded the way the initializer loads it, with the
  same `select_related()` and annotations. With
  `DJANGO_GLUE_VERIFY_MODEL_PARAMETERS` on (it defaults to `DEBUG`), Glue checks:
  an instance the initializer does not return raises
  `GlueComponentParameterError`, and one missing an annotation or loaded relation
  emits `GlueModelParameterMismatchWarning` and is replaced by the initializer's
  instance. Escalate the warning to an error in your test settings to catch it in
  CI.
- A callable may assign an instance or a key to retarget the component, which
  re-renders it. The initializer is never callable from the client, and a model
  parameter cannot be editable.

### A record that may not exist yet

A component that creates a record or edits one uses the same model parameter for
both. Annotate the initializer's key as `| None`, and build the new record when
the key is `None`:

```python
class EntryModalComponent(Glue.Component):
    template = 'entries/modal.html'

    day: datetime.date = Glue.ComponentParameter()

    @Glue.ComponentParameter
    def entry(self, pk: int | None) -> TimeEntry:
        if pk is None:
            return TimeEntry(date=self.day, user=self.request.user)
        return TimeEntry.objects.active().get(pk=pk, user=self.request.user)

    @Glue.attr(required_access=Glue.Access.CHANGE)
    def save(self, hours: Decimal) -> None:
        self.entry.hours = hours
        self.entry.save()
```

```django
{% glue_component 'entries/entry_modal' day=day %}                {# a new entry #}
{% glue_component 'entries/entry_modal' entry=entry day=day %}    {# an existing one #}
```

```python
EntryModalComponent(day=day)
EntryModalComponent(entry=entry, day=day)
```

- Leave the parameter out for a new record. Passing `None` means the same, so a
  stamp whose `entry` is a row or `None` serves both cases.
- The token signs a null key, and every later request calls the initializer
  with `None`. The new record is rebuilt each time, so give it its starting
  values in the initializer.
- Starting values that come from the page, such as `day` above, are passed as
  their own parameters and read from `self`. An unsaved instance is rejected,
  because only the key is signed and anything set on it would be lost on the
  next request.
- Once a callable saves `self.entry`, Glue signs the new key and re-renders the
  component, which now edits that record. Saving it again updates it. A callable
  that creates and saves a different object assigns it: `self.entry = entry`.
- A parameter whose key annotation does not include `None` stays required and
  rejects `None`, as before.

When a new record needs several starting values that the edit case does not,
pass them as one optional parameter instead of one parameter each:

```python
@dataclass(frozen=True, slots=True, kw_only=True)
class EntrySeed:
    day: datetime.date
    project_id: int


class EntryModalComponent(Glue.Component):
    template = 'entries/modal.html'

    seed: EntrySeed | None = Glue.ComponentParameter(None)

    @Glue.ComponentParameter
    def entry(self, pk: int | None) -> TimeEntry:
        if pk is None:
            return TimeEntry(date=self.seed.day, project_id=self.seed.project_id, user=self.request.user)
        return TimeEntry.objects.active().get(pk=pk, user=self.request.user)
```

```python
EntryModalComponent(seed=EntrySeed(day=day, project_id=project.pk))    # a new entry
EntryModalComponent(entry=entry)                                        # an existing one
```

- A dataclass keeps its types: a date is a date again on the next request.
- A `dict[str, Any]` parameter works too, and is handy for a few strings or
  integers. It is signed as JSON, so a date or decimal in it comes back as a
  string on later requests. Use a dataclass, or a `TypedDict` from
  `typing_extensions`, when the types matter.
- Neither can hold a model instance. Pass its key, as `project_id` above.

### A row from any of several models

A component that serves rows of more than one model, such as a comment list that
any commentable model can host, declares its initializer with the model as well as
the key. The return annotation is then an upper bound: an abstract base, a concrete
parent, or `Model` itself.

```python
class CommentsComponent(Glue.Component):
    template = 'comments/comments.html'

    @Glue.ComponentParameter
    def host(self, model: type[Commentable], pk: int) -> Commentable:
        return model._default_manager.get(pk=pk)
```

```django
{% glue_component 'comments/comments' host=task %}
```

- Pass a saved instance of any concrete subclass of the bound. The token signs
  its model label with the key, as `{'model': 'tasks.task', 'pk': 42}`.
- Later requests call the initializer with the model that label names and the
  key. A label that names no installed model, or a model outside the bound, fails
  the component with `invalid_component_parameter` before the initializer runs.
- A bare key is rejected, because it does not say which model it belongs to. Server
  code that has no instance assigns the signed form,
  `{'model': 'tasks.task', 'pk': 42}`.
- This form does not accept `None` for a record that does not exist yet.
- Every other model-parameter rule above applies unchanged.

A concrete initializer, `(self, pk)`, must return a concrete model. An abstract
model or `Model` itself has no rows of its own, so Glue asks for the bounded form.

A value parameter annotated with a dataclass is signed as its JSON form and
restored as the dataclass, including nested dates, decimals, and enums:

```python
@dataclass(frozen=True, slots=True, kw_only=True)
class ReportWindow:
    start: datetime.date
    end: datetime.date


class BudgetPanelComponent(Glue.Component):
    template = 'reports/budget_panel.html'

    window: ReportWindow = Glue.ComponentParameter()
```

A form is not a parameter. Build it as a child from the model parameter, with
`Glue.child`. The method initializes the child, and its return annotation names
the Glue object:

```python
@Glue.child
def entry_form(self) -> Glue.Form:
    return Glue.form(target=TimeEntryForm(instance=self.entry))
```

`Glue.child` raises `TypeError` when the class is defined if the annotation is
missing or names something that is not a Glue object. The Glue objects to name
are on `Glue` itself: `Glue.Form`, `Glue.FormSet`, `Glue.Model`,
`Glue.QuerySet`, `Glue.Sequence` and `Glue.Component`. Until 1.3.0 a child was
declared with `Glue.property`; that still works and now warns.

The server template context exposes the Python component as `component`; the
mounted Alpine scope exposes its client proxy under the same name. `$glue`
resolves that proxy from an element inside the component. Outside Alpine,
`Glue.from(element)` finds the nearest component root. `component.$el` returns
its current root. Components are addressed objects and do not receive global
names under `Glue.component`.

A successful callable re-renders its component in the same response and morphs
its mounted root, so an action that saves data needs no follow-up refresh and
no `render()` call:

```python
@Glue.attr(required_access=Glue.Access.CHANGE)
def confirm(self, transaction_id: int) -> None:
    Transaction.objects.get(pk=transaction_id).confirm()
```

Two kinds of callable skip the render. A callable whose declared result is a Glue
object, such as one that returns a modal component, hands the interaction to that
object. A callable declared with `skip_rerender=True` opts out, for example one
that deletes the row its component shows:

```python
@Glue.attr(required_access=Glue.Access.DELETE, skip_rerender=True)
def delete_entry(self) -> None:
    self.entry.delete()
    Glue.event(self, 'deleted', {'pk': self.entry_id})
```

`skip_rerender` only applies to a component's own callables. Declaring it on a
model, queryset, form, service, or other Glue object raises a `TypeError` when
the class is defined, because nothing there re-renders.

A callable that changes one of the component's parameters or other retained
values re-renders regardless, so the markup always matches the component's
state. Only the component whose callable ran re-renders.

A callable that returns `Glue.RedirectResponse` never re-renders, whatever it
changed, because the browser is leaving the page. That includes a callable that
logs the user in or out before redirecting, so a component whose
`is_authorized()` admits only logged-out visitors can still log one in:

```python
@Glue.attr(required_access=Glue.Access.ADD)
def sign_up(self) -> Glue.Response:
    user = create_account(...)
    login(self.request, user)
    return Glue.RedirectResponse('home:dashboard')
```

Call `component.$refresh()` when data outside that component changes, such as a
record saved by a modal. The refresh recomputes its properties and markup and
morphs the root; removed child roots dispose their addresses. To re-render when
another component announces a change, list its events in `rerender_on` (see
[declared events](advanced/event_listeners.md)). `render()` produces HTML for
initial or host mounting.

### Save several forms in one call

A component's call can read what the user typed into the component's own
children. Every `Glue.child` the user may change (any access above
`Glue.Access.VIEW`) is sent with each call the component makes, and reading it
inside the call returns it with the user's unsaved changes applied. One call
can therefore validate several forms and formsets and save them together, or
save nothing:

```python
from django.forms.formsets import all_valid


class InvoiceBuilderComponent(Glue.Component):
    template = 'invoicing/component/invoice_builder.html'

    @Glue.child
    def header_form(self) -> Glue.Form:
        return Glue.form(target=InvoiceHeaderForm(), access=Glue.Access.ADD)

    @Glue.child
    def lines_form(self) -> InvoiceLineFormSet:
        return InvoiceLineFormSet(access=Glue.Access.ADD)

    @Glue.attr(required_access=Glue.Access.ADD)
    def send_invoice(self) -> Glue.Response | None:
        if not all_valid([self.header_form, self.lines_form]):
            return None

        header = self.header_form.cleaned_data
        invoice = Invoice.services.factory.send(
            customer_name=header['customer_name'],
            lines=self.lines_form.cleaned_data,
        )
        return Glue.RedirectResponse('invoicing:detail', pk=invoice.pk)
```

The template binds its fields to the children as it would anywhere else, and
the button calls `component.send_invoice()` with no arguments.

- **Errors need no handling.** A child the call read answers in the same
  response, so each form's errors appear under its fields.
- **`all_valid` is Django's.** It calls `is_valid()` on everything it is given
  and does not stop at the first failure, so every form shows its errors.
- **A child is only checked when the call reads it.** A call that reads none of
  them is unaffected by what was sent.
- **A view-only child is never sent**, and neither is one declared with
  `Glue.property`.
- **A chosen file in a child's field is not sent.** Take a file on the
  component itself.
- **Only the component's call writes.** A child form or formset offers the
  browser no `save()` of its own unless its model form's `Meta` sets
  `glue_default_save = True` ([forms](form_glue.md#saving-from-the-browser)),
  so a child that only feeds the call needs nothing more.
- **A call can change a formset's rows.** `self.lines_form.pop(key)` and
  `self.lines_form.append(key, initial)` inside the call remove and add rows,
  and the response brings the added rows to the browser, as when the user adds
  them. A formset whose rows follow another choice, such as the open invoices
  of a chosen customer, is refilled this way. `pop()` needs the formset's
  `can_delete`.

In a test that calls the component without a browser, nothing is submitted, so
each read of a child builds a new one. Submit the children with the call, or
hold the child in a variable.

### A parent's re-render keeps its children

When a component re-renders after a page has loaded, the children it stamps
with `{% glue_component %}` and that are still on the page are kept as they are:
the server sends a placeholder for each, and the child keeps its markup, its
state, and its Alpine data. Only children that are new, or that the parent now
stamps with different parameters or access, are rendered. A child stamped with
different parameters is a new child, mounted fresh.

A kept child is only as current as its last render, so a child that shows data
another component changes declares the events that change it:

```python
class CloseProgressComponent(Glue.Component):
    template = 'close/component/close_progress.html'
    rerender_on = (TransactionRowComponent.confirmed, TransactionRowComponent.receipt_attached)
```

A child that is simply a view of data its parent re-reads, with parameters that
do not change when that data does, can instead be stamped with the
`rerender_with_parent` flag. It then renders with every render of its parent,
and is mounted fresh each time, so it keeps no state of its own between them:

```django
{% for date in dates %}
    {% glue_component 'entries/day' date=date key=date rerender_with_parent %}
{% endfor %}
```

## Set a component up in `__post_init__`

**Put the code that should run once, when the component first appears on a
page, in `__post_init__(self, request)`.** It is the one place to validate the
component, load its starting state, decide what the user may do, and give the
page its context.

```python
class WeekComponent(Glue.Component):
    template = 'entries/week.html'
    view_template = 'entries/page.html'

    week_of: datetime.date | None = Glue.ComponentParameter(None)
    entry_count: int = Glue.attr(0)

    def __post_init__(self, request):
        if self.week_of is None:
            requested = request.GET.get('date')
            self.week_of = (
                datetime.date.fromisoformat(requested) if requested else timezone.localdate()
            )

        self.entry_count = TimeEntry.objects.in_week(self.week_of).count()

        if request.user.has_perm('entries.change_entry'):
            self.access = Glue.Access.CHANGE

        self.context_data['page_title'] = f'Week of {self.week_of:%B %-d}'
```

Glue calls it after the component's parameters are assigned and the user has
passed `is_authorized()`, and before the first render. It can do four things:

- **Set starting state.** Assign to the component's declared attributes.
- **Fill a parameter from the request.** Give the parameter a default, and
  assign it when it was not passed. The `if ... is None` check keeps a value a
  parent or URL supplied.
- **Set the access level.** Assign `self.access`. A component starts with the
  level it was given, `VIEW` when none was, and Glue checks `is_authorized()`
  again at the level the hook leaves. A component returned from another
  component's callable never gets more access than that component has.
- **Add page context.** Put values in `self.context_data`, and the view
  template around the component can read them, as `{{ page_title }}` here.

**It does not run again when the user acts.** Each later action rebuilds the
component from its signed state, without calling `__post_init__`. Three rules
follow:

- A value a later action reads must be assigned to a declared attribute, as
  `entry_count` is. A plain `self.something = ...` is gone on the next request.
- What the component's own template shows comes from the component:
  `{{ component.entry_count }}`, a `@Glue.property`, or a `cached_property`.
  The template's only context variable on a re-render is `component`.
- `context_data` is for the page around the component and exists for the first
  render only. The component's own template never sees it, not even on that
  first render, so a value it needs shows up missing at once rather than after
  the first call. A callable that changes it raises an error.

```python
class WeekComponent(Glue.Component):
    ...

    @cached_property
    def entries(self):
        return list(TimeEntry.objects.in_week(self.week_of))
```

```django
{% for entry in component.entries %}...{% endfor %}
```

### Values that are not parameters

A value passed under a name that is not a declared parameter goes to the
keyword of `__post_init__` with that name. It is not signed and is gone once
the hook returns, so use it for something the hook only needs in order to set
the component up:

```python
class GorillaCardComponent(Glue.Component):
    template = 'gorilla/card.html'
    name: str = Glue.attr('')

    def __post_init__(self, request, pk: int):
        self.name = Gorilla.objects.values_list('name', flat=True).get(pk=pk)
```

```python
path('gorillas/<int:pk>/', GorillaCardComponent.as_view())
```

```django
{% glue_component 'gorilla/gorilla_card' pk=gorilla.pk key=gorilla.pk %}
```

A name that is neither a parameter nor a keyword of the hook is still an
"Unknown parameters" error; a hook written with `**kwargs` accepts any name. A
value the tag passes this way must be JSON-serializable.

`mount()`, the earlier name for this hook, is deprecated: it still runs, before
`__post_init__`, and warns. `get_view_kwargs()`, `get_context_data()` and
`as_page()` are removed; a class that still defines one of the first two raises
an error naming its replacement.

### Take the access from the user's model permissions

**Mix in `Glue.ModelAccessMixin` and name the model, and the component's
access follows the user's permissions on it** (ADR 046, ADR 047):

```python
class RoleListComponent(Glue.ModelAccessMixin, Glue.Component):
    template = 'roles/list.html'
    permission_model = Role
```

When the model is known only once the component exists, such as the model of
a row it was given, define `get_permission_model()` instead:

```python
class RowDeleteComponent(Glue.ModelAccessMixin, Glue.Component):
    def get_permission_model(self):
        return type(self.row)
```

The user's access is the highest level whose permission they hold along with
every level below it: `view_role` gives `VIEW`, adding `add_role` gives `ADD`,
and so on up to `DELETE`. A permission without the ones below it adds nothing,
so `view_role` and `delete_role` alone give `VIEW`. Without `view_role` the
mixin leaves the access as it was. It does not decide who may open the page:
guard that with `Glue.ModelAccessRequiredMixin`, below, or as any page is
guarded.

The mixin sets the access in its `__post_init__`, so a component can still
decide for itself. Assign `self.access` after calling `super()`:

```python
class RoleListComponent(Glue.ModelAccessMixin, Glue.Component):
    ...

    def __post_init__(self, request):
        super().__post_init__(request)

        if request.user.is_staff:
            self.access = Glue.Access.DELETE
```

To read another model's permissions, such as a parent app's, name that model.
A subclass overrides the model its base names either way: the attribute or the
method declared nearest the component's own class wins. Outside a component,
`get_model_access(user, model)`
from `django_glue` returns the same level, or `None` without the view
permission.

Like any access a component assigns, it is decided when the component first
appears, and a permission revoked while the page is open takes effect on the
next page load. To check permission on every call, override `is_authorized()`,
as in [guarding a component with a view decorator](#guard-a-component-with-a-view-decorator),
or use the mixin below.

### Turn away a user without the model permission

**`Glue.ModelAccessRequiredMixin` is `Glue.ModelAccessMixin` with a guard:**
it sets the access the same way, and turns away a user whose access on the
model does not reach `get_required_access()`, `VIEW` by default (ADR 048).
Glue asks it on the page load and on every call, so the same rule covers a
component a list opens in a modal, and the URL needs no decorator:

```python
class RoleListComponent(Glue.ModelAccessRequiredMixin, Glue.Component):
    template = 'roles/list.html'
    permission_model = Role


urlpatterns = [
    path('roles/', RoleListComponent.as_view(), name='list'),
]
```

A component that needs more than `VIEW` returns that level. A form that
creates and edits rows needs `ADD` for one and `CHANGE` for the other:

```python
class RoleFormComponent(Glue.ModelAccessRequiredMixin, Glue.Component):
    def get_required_access(self):
        return Glue.Access.ADD if self.role_id is None else Glue.Access.CHANGE
```

A page load the guard refuses redirects to log in, as Django's
`permission_required` does. A refused call is a 403. A component that grants more than
the user's permissions, such as to the owner of a row, uses
`Glue.ModelAccessMixin` and guards itself.

## Use a component as a URL view

Register a component directly in Django's URL patterns with `as_view()`:

```python
from django.urls import path
from .components import CounterCardComponent

urlpatterns = [
    path('cards/<int:start>/', CounterCardComponent.as_view(), name='card-fragment'),
    path(
        'cards/<int:start>/page/',
        CounterCardComponent.as_view(view_template='cards/page.html'),
        name='card-page',
    ),
]
```

Named URL captures supply declared component parameters. The default response
is the component's own template as an HTML fragment, for fetching with
`Glue.view(url)`. Set a view template to respond with a full page instead:
the view template contains the component and marks where it renders. Declare
it on the class with `view_template`, or pass `view_template=` to
`as_view()` to override the class attribute for one URL:

```python
class CounterCardComponent(Glue.Component):
    template = 'cards/counter_card.html'
    view_template = 'cards/page.html'
```

A view template does not change the component's own `template`, which it
keeps for every later re-render. A denial by `is_authorized()` responds 403,
and an unknown or missing parameter raises the component's normal error.

When parameters, access, or the page's own context depend on the request,
derive them in [`__post_init__`](#set-a-component-up-in-__post_init__). There is
no separate view to write.

### Add page context only when the component is the page

The same component can be a URL view on one page and embedded with
`{% glue_component %}` on another. `self.served_as_view` tells `__post_init__`
which: it is `True` when `as_view()` is serving the component, with or without a
view template, and `False` when a tag or another component's callable
introduces it. Add context that only the page around a component view needs,
such as its title and breadcrumbs, under that check, so it does not reach every
embedding:

```python
class RegistrationListComponent(ModelCrudScrollComponent):
    template = 'sales_tax/component/registration_list.html'
    view_template = 'sales_tax/page/sales_tax_page.html'

    def __post_init__(self, request):
        super().__post_init__(request)

        if self.served_as_view:
            self.context_data.update(build_page_navigation(request))
```

```python
path('', RegistrationListComponent.as_view(), name='sales_tax')
```

Read it in `__post_init__` only. It is not signed, so a component rebuilt from
its token for a later action reports `False`, like `context_data`, which is
gone by then too. A component template that branched on it would change on its
first re-render.

The view template places the rendered component with the no-argument tag:

```django
{% extends 'base.html' %}
{% load django_glue %}
{% block content %}{% glue_component %}{% endblock %}
```

The no-argument tag renders the component supplied by `as_view()`. Outside a
component view, it raises an error. The view template must load Glue with
`{% django_glue_init %}`, directly or through the template it extends. These URLs serve GET and HEAD; component actions use
Glue's normal addressed endpoint.

### Guard a component with a view decorator

Override `is_authorized()` to decide who may use a component. Glue asks it on
the page load, when the component is stamped with `{% glue_component %}`, and
on every later call, so one rule covers all three. Put Django's view decorators
on it with `method_decorator`:

```python
from django.contrib.auth.decorators import permission_required
from django.utils.decorators import method_decorator
from django_glue import Glue


class EntryPage(Glue.Component):
    template = 'entries/entry.html'
    view_template = 'entries/page.html'

    @method_decorator(permission_required('entries.view_entry'))
    def is_authorized(self, request, operation):
        if operation.required_access == Glue.Access.CHANGE:
            return request.user.has_perm('entries.change_entry')
        return True


urlpatterns = [
    path('entries/', EntryPage.as_view(access=Glue.Access.CHANGE)),
]
```

The URL needs no wrapper. A decorator that lets the request through runs the
method, which returns `True` or `False`. A decorator that stops the request
denies it, and when the component is served by `as_view()` the page responds
the way the decorator answered: `login_required` redirects to the login page,
and a decorator that raises `PermissionDenied` responds 403.

`method_decorator` is needed because a view decorator expects the request as
the first argument, and a method's first argument is `self`. The decorator
receives the request and the operation, not the URL's captured arguments, so
one that reads an argument such as `pk` does not work here; check the
component's own parameters in the method instead.

`is_authorized()` must return `True` or `False`. Any other value raises a
`TypeError` naming the class.

You can still wrap `as_view()` in a decorator in the URL pattern, as with any
view. That guards the page load only: later calls go to Glue's own endpoint,
not to your URL.

`access=` sets the component's maximum Glue capability; it is not a Django
permission check. For an object-specific rule, check the component's signed
identity and the current database scope inside `is_authorized()`.

A denial at the first render depends on how the component was created. A
component served by `as_view()` responds 403, or with the response a decorator
on `is_authorized()` gave. A component stamped with
`{% glue_component %}` renders nothing and introduces no address, so the rest of
the page renders normally; the template does not need its own permission check
around the tag. A denied `@Glue.child` resolves to absent. After the first
render, a denied action or refresh fails only that component's entry with
`not_authorized`.

An action may return another component for a host to mount. The returned
component owns its declared child form or formset:

```python
class EntryModal(Glue.Component):
    template = 'entry/modal.html'

    @Glue.child
    def entry(self) -> Glue.Model:
        return Glue.model(target=..., form=EntryForm)
```

The host disposes the modal when it closes. Disposal also removes its owned
children and listeners.

The returned component arrives rendered (ADR 043): the response that returns it
also carries its HTML, so the host's first `render()` or `renderInnerHtml()`
shows it without another request. A later render, or one with arguments, is a
request as usual. When the caller will not show the component straight away,
construct it with `defer_render=True` and it is rendered when the client asks:

```python
@Glue.attr
def entry_picker(self) -> EntryPickerComponent:
    return EntryPickerComponent(day=self.day, defer_render=True)
```

`defer_render` applies only to a component a callable returns. The template tag
and `as_view()` render their component themselves, and refuse it.

Opening a returned component therefore sends no `render` request. A browser
test that waits for one after the click times out; wait for what the user sees
instead, such as the modal's title. The modal also appears sooner, so a test
that presses a key as it appears should first wait for the modal to finish
opening, for example for focus to move into it.

See [declared events](advanced/event_listeners.md) for `$on()` and DOM event
delivery. The template tag has no special event-handler or Alpine-bound
parameter syntax.

## Server-side state (ComponentSession)

Some state a component needs is invisible to the client: a rate-limit counter,
a multi-step flow's position, a scratch value shared by the component's
instances. Signed parameters and state snapshots exist for state the client
sees, and a private field dies on every request, so Glue provides
`self.session`: a mutable mapping over one entry in the request's Django
session, scoped by the component class's module-qualified name, so two
classes that share a name in different modules do not share state (ADR 031).

```python
class OnboardingComponent(Glue.Component):
    template = 'onboarding/panel.html'

    @Glue.attr(required_access=Glue.Access.CHANGE)
    def skip(self):
        self.session['skipped'] = True
```

- The session persists itself. Setting or deleting a key marks the session
  modified, and Django saves a modified session when the request completes,
  so a request that writes nothing saves nothing. A write a call makes
  before it raises is kept.
- A list or dict changed in place is not saved until you assign it back:
  after `items = self.session['items']` and `items.append(pk)`, write
  `self.session['items'] = items`.
- Every instance of the class shares the entry within one user's session;
  the state is per-user. State shared across users, or durable state,
  belongs in the database.
- The session never crosses the wire: it is not part of the policy token or
  the computed data, and the client cannot read or write it.
- Keys must be strings, and values must be serializable by your session
  backend.

### Showing a session value to the client

Declare the value with `Glue.SessionAttr` when the browser should see it. The
value is stored in the session under its own name, and the client reads it
like any other component value:

```python
class OnboardingComponent(Glue.Component):
    template = 'onboarding/panel.html'

    step: int = Glue.SessionAttr(0)

    @Glue.attr(required_access=Glue.Access.CHANGE)
    def advance(self):
        self.step += 1
```

```html
<span x-text="component.step"></span>
<button @click="component.advance()">Next</button>
```

- A callable changes the value by assigning it. The client cannot write it,
  and it is not signed into the token, so it survives a page load and a stale
  page cannot put an old value back.
- Reading a value that was never set returns the default and saves nothing.
  Use `default_factory` for a list or dict: `seen: list[int] =
  Glue.SessionAttr(default_factory=list)`. As with the mapping, assign a
  changed list or dict back to save it.
- Every instance of the class shares the value within one user's session. Do
  not use it for per-row state on a component stamped once per row.
- The new value reaches the browser with the callable's own re-render. A
  callable declared with `skip_rerender=True` still sends it, whether you
  assigned `self.step` or wrote `self.session['step']`, so `component.step`
  updates. The template is not rendered again, so markup that printed the
  value on the server keeps the old one.
- Another mounted instance of the class keeps its old value until it renders
  again; list an event the writer emits in its `rerender_on` to keep it
  current.
- `Glue.SessionAttr(...)` is `Glue.attr(..., session=True)`. It cannot be
  combined with `parameter`, `editable`, `render_as_html`, `skip_rerender` or
  `glue_factory`, cannot decorate a method or property, and is only valid on
  a component.

## Polling, conditional re-renders, and `$onRender`

Poll a component or any Glue proxy on an interval using the `x-glue-poll`
Alpine directive or `proxy.$poll(intervalMs, options)`, or coordinate
multiple proxies or custom callbacks with `Glue.poll(intervalMs, target, options)`:

```html
<div x-glue-poll.2s></div>
<div x-glue-poll.500ms.visible="component.poll_updates()"></div>
```

```javascript
const stop = Glue.poll(2000, [panelA, panelB])
// Or dynamic targets / custom poll logic:
const stopDynamic = Glue.poll(2000, () => Glue.refreshAll([
    Glue.from('#sessions-view'),
    Glue.from('#chron-view'),
]))
```

- Modifiers: duration (`500ms`, `2s`, default `2000ms`), `.background` (keep
  polling when tab is hidden), `.visible` (pause outside viewport), `.loading`
  (allow `$loading` to flip; silent by default), and `.immediate`.
- `proxy.$poll(intervalMs, options)` supports `attribute`, `kwargs`, `includeChanges`,
  `when`, `pauseWhenHidden`, `pauseWhenOffline`, `silent` (`true` by default),
  `immediate`, `backoff`, `maxIntervalMs`, `jitter`, and `onError`, returning a
  `stop()` function and cleaning up automatically on disposal.
- `Glue.poll(intervalMs, target, options)` accepts an iterable of proxies (refreshed
  together via `Glue.refreshAll`) or a callback `({silent}) => ...`, sharing the
  same visibility/offline pause, backoff, `when`, and `stop()` lifecycle (and
  cleaning up on `Glue.destroy()`).
- When multiple paused pollers resume together after returning online or switching
  back to a visible tab, Glue coalesces their catch-up ticks into a single
  `Glue.batch()` request.
- `Glue.from(target)` accepts either a DOM `Element` or a CSS selector string
  (such as `Glue.from('#chat')`) and returns `null` when no live element matches.
- Mounted components send `html_hash` (digest of raw template HTML) on refreshes
  and action re-renders; when unchanged and no new children were introduced, the
  server omits `html` so the DOM stays untouched.
- A callable decorated with `@Glue.attr(skip_rerender=True)` can still trigger
  re-rendering conditionally by calling `self.request_rerender()`.
- Run code after a component updates its DOM with `component.$onRender(cb)` or
  `@glue:rendered` (which only fire when new `html` arrived). Because Alpine's
  `x-init` automatically invokes a returned function and `$onRender()` returns an
  unsubscribe callback, use `@glue:rendered` in templates or write
  `x-init="void component.$onRender(...)"`.

## Loading state and multi-address batching

- Every proxy exposes reactive `proxy.$loading` (boolean for any call) and
  `proxy.$calling.<method>` (including `proxy.$calling.$refresh` and namespaced
  `proxy.$calling.namespace.method`); `Glue.$loading` tracks any active non-silent
  call across the page. Background polls default to `silent: true` so
  UI spinners stay calm.
- Combine independent proxy calls or refreshes into one POST request with
  `Glue.batch(() => Promise.all([...]))` or
  `Glue.refreshAll([panelA, panelB], {silent: true})`.

## File uploads in callables and binary downloads

- Callable arguments annotated as `UploadedFile`, `UploadedFile | None`,
  `list[UploadedFile]`, `Sequence[UploadedFile]`, or `tuple[UploadedFile, ...]`
  accept `File` / `Blob` / `FileList` values passed in `kwargs` over multipart
  form data:

  ```python
  @Glue.attr
  def attach_file(self, document: UploadedFile) -> str:
      return document.name
  ```

- Trigger a browser download from a callable by returning
  `Glue.DownloadResponse(url=..., filename=...)` or inline
  `Glue.DownloadResponse(content=..., filename=..., content_type=...)` (bounded
  by `DJANGO_GLUE_MAX_DOWNLOAD_BYTES`), or call
  `Glue.http.download(url, {filename})` / `Glue.http.getBlob(url)` directly from
  JavaScript.

## Messages, error hooks, and replacing children

- Standard `django.contrib.messages` added during an attribute call (when not
  redirecting) drain automatically into that entry's `effects.messages`, and
  `Glue.messages.add_message/debug/info/success/warning/error(self, ...)` lets any object or
  namespace provider enqueue messages without overriding `response`.
- `Glue.onMessage(cb)` and `Glue.onError(cb)` (as well as proxy-level
  handlers) accept multiple subscribers and return an unsubscribe function.
  Proxy-level handlers still intercept global handlers when registered.
- Pass `key=` to `@Glue.child` (an attribute name, dotted path, tuple of paths,
  or `lambda self: ...`) when a child depends on owner state such as a selected
  connector type or record id; Glue automatically initializes a fresh child at
  its keyed address, updates reactive Alpine bindings in place, and disposes the
  previous child whenever the key changes.
- Call `self.replace_child('slot_name')` inside a callable when the underlying
  `@Glue.child` form/model/queryset must swap or reset imperatively (even when
  the key did not change); Glue mints a fresh child address, updates reactive
  Alpine bindings in place, and disposes the superseded child.
