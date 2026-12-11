# Changelog for Django Glue

## v1.7.0

### Features

- **Declarative polling, conditional re-renders, and `$onRender`.**
  Components and proxies now support `x-glue-poll` (including safe handling of
  rejected poll promises) and `proxy.$poll(intervalMs, options)`, plus
  client-level `Glue.poll(intervalMs, target, options)` for proxy iterables or
  callbacks. Mounted components automatically send `html_hash` so unchanged
  markup is omitted by the server, `@Glue.attr(skip_rerender=True)` callables
  can opt back into rendering via `self.request_rerender()`, paused pollers
  coalesce catch-up ticks into a single `Glue.batch()` when returning online or
  to a visible tab, and `component.$onRender(cb)` / `@glue:rendered` run after
  DOM updates.
- **Reactive loading state and multi-address batching.**
  Added `Glue.$loading`, `proxy.$loading`, `proxy.$calling.<method>` (including
  `$refresh` and nested namespaces), the `silent` call option, `Glue.batch()`,
  and `Glue.refreshAll(proxies, options)` (which joins an open outer
  `Glue.batch()` when called inside one).
- **HTTP pipeline, structured transport errors, and reachability.**
  `Glue.config.http` adds `beforeRequest`, `afterResponse`, and
  `onRequestError` with `retry()` and `maxRetries`. Transport failures raise
  `GlueTransportError` subclasses (`GlueNetworkError`, `GlueTimeoutError`, and
  `isGlueTransportError()`), and `Glue.$online` / `Glue.$offline` plus
  `Glue.http` (`status`, `online`, `offline`, `lastError`, `ping()`,
  `onStatusChange()` with `previousStatus`, `onReconnect()`, `autoPing`, and
  `HEAD /__dg__/callable_attribute/`) expose connection state and automatic
  recovery probes.
- **Callable file uploads and binary downloads.**
  Callables annotated with `UploadedFile`, `UploadedFile | None`,
  `list[UploadedFile]`, `Sequence[UploadedFile]`, or `tuple[UploadedFile, ...]`
  receive browser `File` / `Blob` / `FileList` kwargs over multipart form data.
  Callables can trigger browser downloads by returning `Glue.DownloadResponse`
  (URL or inline content bounded by `DJANGO_GLUE_MAX_DOWNLOAD_BYTES`), alongside
  `Glue.http.download()` and `Glue.http.getBlob()`.
- **Page-scoped component event listeners.**
  Added `@Glue.listener(..., scope=Glue.EventScope.PAGE)` so sibling components
  anywhere on the page can react to events in the emitter's call without
  ancestor nesting.
- **Keyed and replaceable `@Glue.child` slots.**
  `@Glue.child(key=...)` (attribute name, dotted path, tuple, or callable) and
  imperative `self.replace_child('slot_name')` reinitialize a child slot in
  place, preserve reactive Alpine bindings, and dispose the superseded child.
- **Messages and multi-subscriber hooks.**
  `django.contrib.messages` added during non-redirecting calls drain into
  `effects.messages` alongside `Glue.messages` (`add_message`, `debug`, `info`,
  `success`, `warning`, `error`), while `Glue.onMessage()` and `Glue.onError()`
  support multiple subscribers and return unsubscribe functions.
- **Paginated `Glue.choices()` search.**
  `Glue.choices()` now supports `offset` and `has_more` with deterministic
  ordering, backed by `loadMoreChoices()` and `hasMoreChoices` on client
  relation fields for infinite scrolling.
- **Selector support in `Glue.from(target)`.**
  `Glue.from()` now accepts a CSS selector string (such as `Glue.from('#chat')`)
  in addition to a DOM `Element`.

### Deprecations

- Replaced `submit` with `includeChanges` on `$refresh()`, `$poll()`, and
  `Glue.refreshAll()` (`submit` remains supported with a one-time deprecation
  warning).
- `Glue.config.http.beforeRequest` supersedes `Glue.config.configureRequest`.

## v1.6.2

### Changes

- **`{% django_glue_init %}` loads the minified bundle when `DEBUG` is off.**
  Pages load `django_glue/js/django_glue.min.js`, about 30 KB with brotli
  instead of 40 KB, and `DEBUG = True` keeps the readable
  `django_glue/js/django_glue.js`, as Django's admin does for jQuery. The `?v=`
  version is a hash of whichever file is served. Django and pytest-django run
  tests with `DEBUG` off, so if your project matches the bundle by its file
  name, such as in a preload link or in a test that intercepts the request,
  match `django_glue.min.js` as well.

## v1.6.1

### Features

- **Custom request configuration via `Glue.config.configureRequest(hook)`.**
  `Glue.config` is now public and accepts sync or async request configurers
  (via `Glue.config.configureRequest(hook)` or the `config.configureRequest`
  constructor option) that can adjust `url`, `method`, `headers`, `body`,
  `credentials`, and `timeoutSeconds` before `fetch`.
- **File uploads on child submissions.** Multipart requests now carry `File` and
  `FileList` values from `@Glue.child` forms, models, and formsets (prefixed as
  `child_submissions.<path>.`) end-to-end from the client to
  `AttributeCallRequestContext`.
- **Dataclass serialization in responses and attributes.**
  `GlueResponseJSONEncoder` now serializes dataclass instances to plain dicts
  (while rejecting internal `GlueResponse` and `GlueMessage` objects), and typed
  dataclass attributes dump through their declared serializer.
- **`reloadChoices()` on relation fields.** Client relation fields can re-fetch
  their choice list on demand without refreshing the owning object.
- **SQL-ranked multi-word `Glue.choices` search.** Choice search now ranks
  matches across multiple words and `search_fields` in SQL and bounds incoming
  search query length.

### Fixed

- **Clean request headers and abort handling in `GlueHttp`.** Requests omit
  `X-CSRFToken` when the CSRF cookie is absent (instead of sending `"null"`),
  strip `null`/`undefined` headers, forward pre-aborted signal reasons, and
  start request timeouts after request configurers settle.
- **Write-only and validated form field errors always sync.**
  `FormGlue._populate_field_errors()` now marks every field in `form.fields` as
  derived so validation errors on write-only or untouched fields always reach
  the browser on failed submission.
- **Safe HTML entity decoding in `choiceLabelText`.** HTML-formatted choice labels
  decode entities and strip tags inside an inert detached `<template>` element
  instead of inserting markup into a live element.

## v1.6.0

### Features

- `Glue.ModelAccessRequiredMixin` is `Glue.ModelAccessMixin` with a guard
  (ADR 048): it sets the access from the user's model permissions, and its
  `is_authorized()` turns away a user whose access does not reach
  `get_required_access()`, `VIEW` by default, on the page load and on every
  call. A refused page load redirects to log in, as `permission_required`
  does, so the URL needs no decorator.

  ```python
  class RoleListComponent(Glue.ModelAccessRequiredMixin, Glue.Component):
      permission_model = Role
  ```

- A component sees each child the user changed on every path (ADR 049), so a
  filter can be a child form whose fields are narrowed to the request, such as
  a `ModelChoiceField` of the user's company's accounts, searched on the server
  by `foreign_key_choices`:

  ```python
  @Glue.child
  def filters(self) -> Glue.Form:
      return Glue.form(
          target=JournalEntryFilterForm(initial={'company_id': self.request.company.pk}),
          access=Glue.Access.CHANGE,
      )
  ```

  The form narrows the field from `self.initial['company_id']` in its
  `__init__`. Glue signs a form's `initial` and builds it with it on every
  path, so the browser can't change it.

- A child is declared and read as its Django value (ADR 050). A `@Glue.child`
  method may return a Django form, which Glue wraps in a `FormGlue` under the
  child's name. `@Glue.child` takes that Glue object's options, `access` and
  `editable`, and with no `access` a bare child has its owner's:

  ```python
  @Glue.child(access=Glue.Access.CHANGE)
  def filters(self) -> JournalEntryFilterForm:
      return JournalEntryFilterForm(company=self.request.company)
  ```

  An option the annotation's Glue object doesn't take, and an annotation that
  names neither a Glue object nor a type one is registered for, are refused
  when the class is defined. Returning a Glue object, such as `Glue.form(...)`,
  still works, but not under a decorator with options.
- A `Glue.SessionAttr` of any type its declaration's serializer handles is kept
  in the session: a dataclass, an enum, a date or a pydantic model is stored
  as plain data, so it survives Django's JSON session serializer, and is read
  back as itself. A value stored in a shape the declaration no longer reads,
  such as after its type changed, reads as the default.
- `Glue.ComponentField(field)` declares a component value a Django form field holds
  (ADR 051). One editable value with a label and choices needs no form class,
  and the field says all of it: its `initial` is the default (called when it
  is a callable), it is editable unless `disabled`, and a required field with
  no `initial` is refused:

  ```python
  sort = Glue.ComponentField(forms.TypedChoiceField(
      choices=SortChoices.choices, coerce=SortChoices, initial=SortChoices.NAME,
  ))
  ```

  The attribute holds what `field.clean()` returns, here a `SortChoices`, and
  the browser and the token hold what `field.prepare_value()` makes of it. A
  value from the browser or the token is cleaned again, and one the field
  refuses is refused as an update. The browser reads the field's label,
  choices and `required` at `component.$fields.sort`, so a Spire field include
  binds `glue_field='component.sort'`. A field over a queryset, a file field
  and a password field that does not render its value raise `TypeError` when
  the class is defined.

### Changes

- `FormFieldSerializer` is the serializer of a field inside a form, and is
  resolved from its `BoundField`. A bare form field resolves to
  `FieldAttributeSerializer`, which cleans its values (ADR 051). A form's own
  fields still hold raw values until the form cleans them.

- A component's own template no longer sees `context_data`, on its first render
  either. Only the view template around a component a URL view serves does, for
  its page title, breadcrumbs and the like. The component's template is drawn
  again after calls from the token, which never carried `context_data`, so a
  value it read from there vanished on the first render after a call. Now it is
  missing at once. Move such a value onto the component, as an attribute, a
  `@Glue.property` or a `cached_property`, and read it as
  `{{ component.<name> }}`.

- Reading a form child returns the Django form, however the child was
  declared, where it returned the `FormGlue` (ADR 050). The form is bound to
  the submitted values or, with nothing submitted, to its initial values, and
  Django validates it only when asked, so `errors`, `has_changed()` and the
  form's own attributes work as on any form. Its errors reach the browser as a
  `validate()` call's do. Code that called `validate()` or read `bound_form` on
  a child calls `is_valid()` and reads the form instead; `is_valid()` and
  `cleaned_data` read as before. A `FormGlue` built with `Glue.form(request,
  ...)` in a view is unchanged.

- The re-render after a call reads each child as the call left it, where it
  read the child's initializer. A call that wants a child cleared afterwards
  clears it (ADR 049).
- `$refresh()` sends each declared `Glue.child` the user may change, as a call
  does, and the component reads them when it reads the child. A refresh that
  reads a child whose token is malformed, from another slot or `VIEW`-only is
  refused with `INVALID_CHILD_SUBMISSION`, as a call is (ADR 049).
- A component's reads of a child that was not submitted build it once per
  request and return the same object, where each read ran its initializer
  again (ADR 049).

### Fixed

- Glue evaluates only the annotations it uses: those of a component's
  parameters and of each object's Glue attributes. It evaluated every
  annotation on the class and its bases, so a `ClassVar` typed with a name
  imported only under `TYPE_CHECKING` stopped the class from being defined,
  and on any other Glue object one such annotation silently cost every Glue
  attribute its type. An attribute or parameter whose own annotation can't be
  resolved raises `GlueAnnotationError`, naming it.
- Rows a component's call adds to its child formset, with `append()`, reach
  the browser. They were signed and answered under a default name instead of
  the formset's keyed address (`skills[hook]`), so the browser couldn't find
  them, and the next call failed with `Formset row "…" is unavailable`. A row
  now takes its keyed address as it joins a formset that has one.
- A glued form is validated with the `initial` it was built with. Binding the
  user's values dropped it for every form but a model form editing a record,
  so a disabled field validated its class's default instead of the value it
  was given, `has_changed()` reported unchanged fields as changed, and an
  `__init__` that read `self.initial` found it empty. A form that reads its
  `initial` in `__init__`, or has a disabled field, now validates as it was
  shown.
- A searchable relation field sent a value its model field can't read, such
  as text for an integer key, shows no selected choice and is refused as an
  invalid choice when the form validates. Describing its selection raised a
  `ValueError`, failing the whole response.

## v1.5.0

### Features

- `Component.served_as_view` tells `__post_init__` whether `as_view()` is
  serving the component (ADR 045), so a component adds context only its page
  needs, such as a title and breadcrumbs, without that context reaching every
  `{% glue_component %}` embedding:

  ```python
  def __post_init__(self, request):
      super().__post_init__(request)

      if self.served_as_view:
          self.context_data.update(build_page_navigation(request))
  ```

  It is `False` when a tag or a callable introduces the component, and after
  it is rebuilt from its token for a later action. See
  [adding page context](../guides/components.md#add-page-context-only-when-the-component-is-the-page).

- `Glue.form()` takes `form_kwargs`, as `Glue.formset()` does (ADR 041): the
  arguments the form was built with, signed so the form Glue rebuilds for each
  call is built with them too. A form can then carry what it acts on but does
  not edit, such as the invite a registration form accepts. See
  [rows that need constructor arguments](../guides/form_glue.md#rows-that-need-constructor-arguments).

- `Glue.ModelAccessMixin` gives a component the access the user's permissions
  on a model allow (ADR 046, ADR 047). The component names the model with a
  `permission_model` attribute or a `get_permission_model()` method; without
  the view permission the access stays as it was, and a component that assigns
  `self.access` after `super().__post_init__(request)` overrides the derived
  level. `get_model_access(user, model)` returns the same level outside a
  component: the highest one whose permission the user holds along with every
  level below it. See
  [taking the access from model permissions](../guides/components.md#take-the-access-from-the-users-model-permissions).

### Changes

- A callable that returns a component, such as a modal, sends that component
  rendered in its own response (ADR 043), so the browser shows it without a
  second `render` request. Opening showcase's customer Edit modal drops from 2
  requests to 1, and from 111 ms to 57 ms at a 50 ms round trip. Pass
  `defer_render=True` to the component's constructor to keep the separate
  request; the template tag and `as_view()` refuse it.

- A call whose events re-render other mounted components answers them in its
  own response (ADR 044), instead of a `$receive` request after it. Saving
  showcase's customer Edit modal, which re-renders its list, drops from 2
  requests to 1, and from 255 ms to 139 ms at 100 ms a request. A receiver
  with a file to upload, or one that changed while the call was in flight,
  still gets its own `$receive`.

- Each class is scanned for its declared events once, not on every render. A
  queryset batch of 25 rows drops from 39 ms to 8.5 ms, and a page of 100
  querysets from 77 ms to 15 ms.

- A query that changes a queryset's window serializes its rows once, not twice.
  A batch of 25 rows with a many-to-many field drops from 51 queries to 26.

- A queryset batch prefetches its rows' many-to-many and reverse foreign key
  values, instead of one query per row and relation. A batch of 25 rows with a
  many-to-many field drops from 26 queries to 2.

- A browser test that waits for a `render` request after opening a returned
  component, or for a `$receive` request after a save, now times out, because
  neither request is sent. Wait for what the page shows instead, or for the
  response of the call itself, such as `save`.

### Fixes

- A policy token no longer carries the session key. It carried the key as
  `session_id`, and with Django's database sessions that is the session cookie
  itself, so any script on the page could read a login that `HttpOnly` keeps
  out of `document.cookie`. A token now carries `session_hash`, a one-way
  HMAC of the key, which binds it to the session as before. A refused token's
  error no longer lists session keys or user ids. A page left open across the
  upgrade has its next call refused once, as after a login.

- `fields='__all__'` no longer exposes a model's `password` field. On a user
  model it sent every row's password hash to the browser, let a client filter
  by it with `startswith` to recover it a prefix at a time, and made it
  editable at `CHANGE`. The field names `__all__` leaves out are the new setting
  `DJANGO_GLUE_DEFAULT_EXCLUDED_MODEL_FIELD_NAMES`, `('password',)` by default;
  naming a field in `fields` still exposes it.

- A `Glue.choices()` label formatter's string result is escaped as text. It was
  compiled as a Django template and sent as HTML, so a formatter such as
  `f'{skill.name} (…)'` ran any markup or template tags a user had saved in the
  row: script in the browser of everyone who opened the choices, and tags such
  as `{% include %}` on the server. A formatter that returns markup on purpose
  returns `format_html(...)`, `render_to_string(...)` or a `TemplateResponse`,
  which work as before; template syntax in a plain string now shows as text.

- A model's save refuses a relation changed to a row outside its `choices`.
  `choices` only narrowed what the page offered, so a client could send any
  primary key for a foreign key or many-to-many and save it, such as another
  tenant's project. The save now fails with the relation's field error, as a
  Django form's does. A many-to-many without `choices` is checked against the
  related rows its `limit_choices_to` admits, so a member that does not exist
  is a field error instead of a server error. An unchanged relation is not
  checked, so a row that already points outside its `choices` still saves.

- An update needs the access its value requires, as a call does. A value
  declared `Glue.attr(..., editable=True, required_access=...)` could be set
  through a token below that access, because only `is_authorized()` saw the
  required access. A model's or form's fields now require
  `GlueAccess.required_save_access`: `ADD` while there is no saved row, `CHANGE`
  once there is.

- A top-level `ADD` model settles to `VIEW` after its first save, as
  state-model.md §9 says, and an `ADD` model of a saved row has no editable
  fields. Its successor kept `ADD` and its editable fields, so an update sent
  with any `VIEW` method that saves the instance was written to the new row.

- A form binds uploads only to its editable fields. It bound every file in
  the request, so a user who could save the form could replace a file field
  the page left out of `editable`, such as a photo it only displayed, by adding
  a file named after that field to the save request.

- A call request addresses at most `DJANGO_GLUE_MAX_REQUEST_ADDRESSES` objects,
  500 by default, counting its entries and their receivers. Only Django's
  request size bounded it, so one 1.3 MB request could ask the server to
  rebuild and answer 1000 objects. A request over the limit fails with
  `too_many_addresses` before any object is rebuilt.

- A model's save checks each upload the way a Django form's field would. An
  editable `ImageField` stored whatever bytes it was sent under an image's
  name, because a model's `full_clean()` checks the extension, not the
  content; a file that is not an image now fails with the field's error.

- A deeply nested request body fails with `invalid_json`. Python's JSON
  parser raised `RecursionError`, which failed the request with a server
  error.

- A page renders when it glues a model at `VIEW` access with a file in a
  `FileField` or `ImageField`. `{% django_glue_init %}` wrote the page's objects
  with Django's encoder, which cannot write a file, and failed with "not JSON
  serializable". It now uses the encoder every Glue response uses, so the file
  arrives as it does in a response, and every value that rendered before is
  written exactly as before.

- A model file field's value no longer includes `path`, the file's location on
  the server's disk. The browser receives `name` and `url`; nothing in Glue
  read `path`.

- The server refuses to issue a policy token larger than
  `DJANGO_GLUE_MAX_POLICY_TOKEN_BYTES` and fails that request with
  `policy_too_large`. It used to issue it, and the next request failed with
  `proxy_policy_invalid`. Infinite scroll in 25-row batches hit this at batch
  95; the rows already loaded keep working. See the queryset guide for paging
  long lists.

## v1.4.0

### Features

- A callable's arguments are checked against their annotations before it runs
  (ADR 038), by the same serializers that check editable values and component
  parameters. A value is converted where it safely can be, so
  `'12'` reaches an `int` argument as `12`, and refused otherwise.
  `Annotated` adds rules:

  ```python
  PageNumber = Annotated[int, Strict(), Field(ge=1)]

  @Glue.html_attr
  def rows(self, page: PageNumber) -> TemplateResponse:
      ...
  ```

  An unannotated argument, or one annotated `object` or `Any`, receives what
  the browser sent, as before. A `Glue.function` target's own arguments are not
  checked: it receives them as one mapping. See
  [callable arguments](../guides/components.md#callable-arguments).

- Each declaration has one serializer, a `GlueSerializer`, that carries its
  values both ways (ADR 042): `load` for what the browser sends, `restore` for a
  signed value, `dump` for the wire form, `check` to refuse a declaration
  before any value arrives (Glue calls it for each annotated callable argument
  when the class is first used), `default` for an attribute that declares no
  default, and `adopt` for a default or assigned value. Register your own with
  `glue_serializer_registry.register(MySerializer)`.

- An attribute can hold a value that is not JSON when its type hint can dump
  it, such as a dataclass. Values that were sent before are sent exactly as
  before.

- An attribute typed as a Django form class holds that form as the owner's
  state (ADR 042). It is signed and updated as one editable value, so it holds
  through a refresh and a re-render, and Spire's field templates bind to its
  fields:

  ```python
  class AccountListComponent(Component):
      filters: AccountFilterForm = Glue.attr(editable=True)

      def get_queryset(self):
          if self.filters.is_valid():
              search = self.filters.cleaned_data['search']
  ```

  See [a form as state](../guides/components.md#a-form-as-state).

- A formset takes `form_kwargs` and builds every row form with them, as a Django
  formset does (ADR 041), including rows added in the browser and rows rebuilt
  on a later request. They are signed, so they are plain values. A row form can
  then narrow a choice field by what the server knows:

  ```python
  JournalLineFormSet(access=Glue.Access.ADD, form_kwargs={'company_id': company.pk})
  ```

  Override `get_form_kwargs()` to give every row values the formset derives once
  per request, such as the rows each form looks its choice up in. See
  [rows that need constructor arguments](../guides/form_glue.md#rows-that-need-constructor-arguments).

### Breaking

- A value its annotation refuses fails the call with `invalid_kwargs`, naming
  the argument, where the callable used to receive it: `null` or a number for a
  `str`, a list or an object for an `int`, `''` for an `int | None`.
- A value its annotation converts arrives converted. `'12'` for an `int` is
  `12`, and `'false'` for a `bool` is `False`, no longer a truthy string.
- `GlueSerializerHandler` is replaced by `GlueSerializer` (ADR 042). A handler
  becomes a `GlueSerializer` subclass: `supports` is a classmethod, `coerce` is
  `load`, `decode` is `restore`, `encode` is `dump`, `prepare` is `check`, and
  each reads its target from `self.target`. Register the class, not an
  instance.
- `glue_serializer_registry` no longer converts a value itself: its `coerce`,
  `decode`, `encode` and `prepare` are gone. Ask it for the serializer with
  `glue_serializer_registry.resolve(target)` and call that.
- `BaseGlue.get_attribute_adapters()` is `get_value_attribute_presentations()`,
  and `GlueAttributeAdapter` is `GlueValueAttributePresentation`, without
  `coerce` and `decode`: a declaration built at runtime names what converts its
  values with `Glue.attr(value_type=...)`.
- `DeclaredAttribute`, exported from `django_glue`, is
  `GlueAttributeDeclaration`, and `GlueAttributeDefinition` is `GlueAttribute`.
  `Glue.attr` is unchanged.
- The wire between the server and its bundled client changes shape (ADR 042):
  `static_data.fields` is `static_data.value_attributes`, and `computed_data`
  holds derived values under `values` and presentation output under
  `value_attributes`, so a derived attribute named `fields` is no longer lost.
  `$fields` and the members of the objects in it are unchanged, and pages need
  no change. Code that reads either dict directly, usually a test, must follow:

  | 1.3 | 1.4 |
  |---|---|
  | `entry['computed_data']['total_hours']` (a derived value) | `entry['computed_data']['values']['total_hours']` |
  | `entry['computed_data']['fields']['email']['errors']` | `entry['computed_data']['value_attributes']['email']['errors']` |
  | `entry['static_data']['fields']` | `entry['static_data']['value_attributes']` |
  | `bound_attribute.definition` | `bound_attribute.attribute` |
  | `from django_glue.glue.attributes.definition import GlueAttributeKind` | `from django_glue.glue.attributes import GlueAttributeKind` |

  The client's `FieldGlue` classes are `GlueValueAttribute`,
  `GlueChoiceAttribute`, `GlueManyChoiceAttribute`, `GlueRelationAttribute` and
  `GlueManyRelationAttribute`.
- An attribute's default is adapted as an assigned value is (ADR 042). A
  non-empty default list on an attribute with a `glue_factory` now becomes a
  `SequenceGlue`, as the same list assigned in code already did.
- An annotation that cannot be resolved at runtime, such as a type imported only
  under `if TYPE_CHECKING:`, or one no serializer handles, such as a model
  class, raises `TypeError` naming the callable and the argument the first time
  the class is used. Import the type at runtime, or take a key and look the row
  up. The injected `request` argument may stay a type-checking import.
- A glued form or formset offers the browser Glue's default `save()` only when
  its model form's `Meta` sets `glue_default_save = True` (ADR 040). Without
  it, the browser is not sent `save`, and a call to it is refused as
  `missing_attribute`. Until now every glued form offered it, so a form whose
  model is saved through a service, or that only feeds a component's call, was
  also a way to write the model directly. A page that calls `form.save()` or
  `formset.save()` from the browser must opt in:

  ```python
  class GorillaForm(forms.ModelForm):
      class Meta:
          model = Gorilla
          fields = ['name', 'age']
          glue_default_save = True
  ```

  A formset follows its row form. The form's own `save()`, a form's declared
  callables such as `save_model_obj`, and `Glue.model()`'s `save()` are
  unchanged. A plain `Form` no longer offers a `save()` that saved nothing, and
  setting the option on a form without a `save()`, or to a value that is not a
  bool, raises `ImproperlyConfigured`. See
  [saving from the browser](../guides/form_glue.md#saving-from-the-browser).

## v1.3.1

### Fixes

- A form's, model's or queryset's declared events now reach the components
  that list them in `rerender_on` (ADR 039), as the events guide promised.
  Before, only a component's events were delivered, so a summary listing a
  form's `saved` never re-rendered:

  ```python
  class TaskSummaryComponent(Glue.Component):
      template = 'tasks/component/summary.html'
      rerender_on = (TaskForm.saved,)
  ```

  Listeners still hear only their component descendants. `$dispatch()` on any
  object reaches the same components a fired event does.

- An event assigned to a second class attribute keeps the name and identity of
  the class that declared it, instead of being renamed in place.

- A call that leaves out an argument with no default fails that object with
  `invalid_kwargs`. It raised `ValueError`, which failed the whole request with
  a server error, every other object in it included.

- A relation field without search fields keeps its own choices when another
  form or model on the page narrows the same field differently. The browser
  shared one cached list per form class, model and field, so a form that leaves
  out the row being edited showed the first edited row's list to every later
  one. Every queryset-backed relation field now carries a `choices_cache_key`
  that includes its query's fingerprint, as
  [choice querysets](../decisions/choice-querysets.md) describes, so fields
  share choices only when their querysets match.

- A choice queryset's fingerprint stays the same once its query has run. It
  hashed the pickled Django `Query`, which caches state the first time it is
  compiled, so a field's `choices_cache_key` changed after its choices loaded.
  An open dropdown then switched between two caches, one of them empty, and
  re-rendered under the user's click. The fingerprint now hashes the query's
  SQL and parameters.

## v1.3.0

### Features

- A Django middleware can guard Glue calls with a `process_glue_call(request,
  glue_call)` method (ADR 035). Glue runs it for every object in a call, before
  the object is rebuilt, against the path of the page or `Glue.view` fragment
  that issued the object. A rule a project enforces by URL, such as membership
  of the company named in the URL, then also governs calls, with one class:

  ```python
  class CompanyMiddleware(GlueMiddlewareMixin):
      def process_view(self, request, view_func, view_args, view_kwargs):
          company_uuid = view_kwargs.pop('company_uuid', None)
          if company_uuid is not None and not is_member(request, company_uuid):
              raise Http404

      def process_glue_call(self, request, glue_call):
          company_uuid = glue_call.origin.kwargs.get('company_uuid')
          if company_uuid is not None and not is_member(request, company_uuid):
              raise Http404
  ```

  `glue_call.origin` is the resolved `ResolverMatch` of that path. Raising
  `PermissionDenied` or `Http404` refuses that object with `not_authorized`;
  the other objects in the call go ahead. The hook covers every Glue object,
  including `Glue.model()`, `Glue.form()` and `Glue.queryset()` objects, whose
  `is_authorized()` a project cannot override. Glue finds the hook on any class
  in `MIDDLEWARE`; `GlueMiddlewareMixin` documents it.

- `Glue.child` declares a child Glue object (ADR 034). The method initializes
  the child and its return annotation names the Glue object:

  ```python
  @Glue.child
  def header(self) -> Glue.Form:
      return Glue.form(target=InvoiceHeaderForm(), access=self.access)
  ```

  On a component, a child declared this way that the user may change (any
  access above `VIEW`) is submitted with every call the component makes.
  Reading the child during that call returns it with the user's unsaved
  changes applied, so one call can validate and save several forms and
  formsets together. What a read child derives from those changes, such as a
  form's errors, returns in the same response.

- The Glue object types are on `Glue`, for annotations: `Glue.Form`,
  `Glue.Model`, `Glue.QuerySet` and `Glue.Sequence`, beside `Glue.FormSet` and
  `Glue.Component`. `Glue.Operation` and `Glue.OperationKind` are the types
  `is_authorized()` receives. Nothing needs importing from inside
  `django_glue.glue` to write a component.

- A Glue form and a Glue formset have `is_valid()` and `cleaned_data`, as a
  Django form and formset do. `is_valid()` validates as `validate()` does and
  returns a boolean, so Django's `all_valid()` checks several of them at once.
  A formset's `cleaned_data` is one dict per row.

- A Glue formset takes `extra`, the number of blank rows it starts with after
  any it was seeded with, set on the class or passed in. It defaults to 0. An
  extra row is validated like any other row: unlike a Django formset, an
  untouched one is not skipped.

- A formset asks for access by whether its records are saved, as a single form
  does. Adding a row and removing a new row need `ADD`. Validating and saving
  need `ADD` while every row is new, and `CHANGE` once the formset holds a
  saved record. All four needed `CHANGE` before, so a formset with `CHANGE`
  access is unaffected. Removing a saved record still needs `DELETE`.

- A Django view decorator can guard a component from `is_authorized()`, applied
  with `method_decorator` (ADR 033):

  ```python
  @method_decorator(permission_required('entries.view_entry'))
  def is_authorized(self, request, operation):
      return True
  ```

  The rule then covers the page load, a `{% glue_component %}` stamp and every
  later call, and the URL pattern no longer needs `as_view()` wrapped in the
  decorator. A page load the decorator denies responds the way the decorator
  answered, so `login_required` redirects to the login page.

- `$dispatch(name, detail)` raises one of an object's declared events from the
  browser, with no call to the server. It reaches the object's `$on()`
  listeners, the DOM event from a component's root, and any component that
  re-renders on or listens for the event, and makes a request only for the
  last. See [declared events](../guides/advanced/event_listeners.md).

- An error on one object's call carries the same `status` and `details` as an
  error that fails a whole request. On the client they are `error.status` and
  `error.details` on the `GlueAddressError` the call rejects with, so a handler
  can tell a missing row from a denial without matching on the code.

- A password field in a Glue form is write-only (ADR 036). A field whose
  widget is a `PasswordInput` with `render_value=False`, Django's default,
  takes the user's value with each call but is never sent back: it is not in
  the policy token, the response, or the form's signed initial. The browser
  keeps what the user typed, even after a failed submission, and sends it with
  every call the form makes. A call that carries one hides its body from
  Django's error reports, as `@sensitive_post_parameters` does for a form post.
  `PasswordInput(render_value=True)` keeps the old behaviour, as it does in
  Django.

### Deprecations

- `Glue.property` on a method that returns a Glue object warns: declare the
  child with `Glue.child`. The child keeps working as it did, and is not
  submitted with its component's calls. In django-glue 2.0 `Glue.property`
  only computes values.

### Changes

- The client is written in TypeScript. The bundle keeps its path
  (`django_glue/js/django_glue.js`), its globals and its API, so a project
  using it changes nothing. Its source moved from `.js` to `.ts` files under
  `client_js/`, with the wire format it shares with the server described in
  `client_js/src/wire.ts`. `just js-typecheck` checks it, and CI runs the
  check before building the bundle.

- A policy token records the path that issued its object. Tokens issued by an
  earlier version have none and are refused, so an open page whose objects
  were issued before the upgrade needs reloading once.

- `django_glue.middleware` is a package. `django_glue.middleware.GlueViewMiddleware`
  is imported and listed in `MIDDLEWARE` as before.

- A component callable that returns `Glue.RedirectResponse` no longer
  re-renders its component, even when it changed a retained value (ADR 037).
  The browser follows the redirect, so the render was never shown. A callable
  that logs the user in and redirects therefore no longer has its component
  re-checked as the new user.

### Fixes

- A validly signed token whose payload has the wrong shape is refused as an
  invalid policy. It made the call fail with a server error.

- A formset validated and then saved in the same call saves a changed saved
  record. Validating wrote the new values onto the record, so the save that
  followed saw nothing changed and skipped it.

- An error of status 500 or above on one object's call no longer sends its own
  message to the browser unless `DEBUG` is on. It sends "An unexpected Glue
  server error occurred.", as a failed request already did.

- `is_authorized()` authorizes only by returning `True`. Glue accepted any
  truthy value, so a view decorator placed on the method, which answers a
  denial with a redirect response, authorized the request it meant to deny.
  A response returned from `is_authorized()`, or `PermissionDenied` raised
  from it, is now a denial.

  An `is_authorized()` that returns something other than `True`, `False` or a
  response now raises `TypeError`. Return a boolean, for example
  `return owner is not None` in place of `return owner`.

- Verifying a model parameter no longer raises `RecursionError` when its
  initializer loads a one-to-one with `select_related`. Django caches each side
  of a one-to-one on the other, and the check that names what a supplied row is
  missing followed that loop without end. It affected only requests that verify
  model parameters: `DEBUG`, or `DJANGO_GLUE_VERIFY_MODEL_PARAMETERS = True`.

## v1.2.2

### Breaking

- A component in a directory inside a `components` package is stamped with that
  directory in its tag (ADR 032): a class in `app/components/cards/fancy.py` is
  `app/cards/fancy`, where it was `app/fancy`. Glue no longer searches the
  directories below the package a tag names, so the old tag raises
  `GlueComponentRegistrationError`. Add the directories to the tag, or import
  the class in `components/__init__.py` to keep the short one. A component in a
  module directly inside `components/` is unaffected.

  A tag with a directory in it can be read two ways: `app/cards/fancy` is also
  the `components` module of `app/cards`. A tag that both readings resolve to
  different classes is refused as ambiguous.

### Features

- `{% glue_component %}` accepts a class's dotted path in place of a tag, such
  as `'app.components.cards.fancy.FancyComponent'`. It names one class, which
  may live outside any `components` module, and is not looked up in
  `DJANGO_GLUE_COMPONENTS`.

### Fixes

- A nested directory of a `components` package no longer needs an
  `__init__.py`. One without it was skipped silently.

- Disposing an object on the client also disposes every child whose address is
  derived from it. A child that arrived in a callable's response after its owner
  was only linked to that owner once it was read, so a child that was never read,
  such as the form of a model that was never rendered, stayed in the client's
  registry after its owner was disposed.

  Code that disposed a returned collection and kept using its items must now keep
  the collection for as long as it uses them: the items' addresses are derived
  from the collection's, so they are disposed with it.

## v1.2.1

### Fixes

- A formset accepts a new `ModelForm` row after that row makes a call of its
  own, such as loading a field's choices or validating. In v1.2.0 the call
  renewed the row's token with different `initial` values, so the formset's next
  `pop`, `validate` or `save` failed with "Submitted form token does not belong
  to this formset row." A form's token now signs the `initial` values the form
  was given, on every request.

## v1.2.0

### Breaking

- A component's re-render after page load keeps the stamped children still on
  the page instead of re-stamping them, so they keep their state and the
  response carries only the parent's markup (ADR 025). A page that re-renders or
  `$refresh()`es a parent so that its children redraw must now have each child
  declare `rerender_on` for the events that change it, or stamp it with the new
  `rerender_with_parent` flag. Otherwise those children show what they last
  rendered.
- `rerender_on` reaches every mounted component that lists the event, not only
  the source's ancestors, and one response's deliveries travel in one request.
  `Glue.listener` still hears only descendants.
- `DJANGO_GLUE_COMPONENTS_ROOT` is removed. Replace it with
  `DJANGO_GLUE_COMPONENTS = {'DIRS': [<root>]}`. A project that still sets it
  fails the system check `django_glue.E004`, whose hint gives the replacement
  (ADR 027).
- The component modules moved into the `django_glue.glue.components` package:
  `django_glue.glue.component` is now `django_glue.glue.components.component`,
  and `component_registry`, `component_discovery`, `component_naming`,
  `component_root` and `component_tag` are its `registry`, `discovery`,
  `naming`, `root` and `tag` modules. `Glue.Component` is unchanged, and
  `Component` and `component_registry` import from
  `django_glue.glue.components`.
- A formset's `save()` saves nothing when any row is invalid. It previously
  saved the valid rows. It also no longer calls each row's own `save`; it
  validates the rows and passes their Django forms to `save_forms` (ADR 028).
- `Component.get_view_kwargs()` is removed. Give a request-derived parameter a
  default and fill it in `__post_init__(request)`, and set `self.access` there.
  A class that still defines it raises `TypeError` when it is defined
  (ADR 030).
- `Component.get_context_data()` is removed, and a component's template context
  on a re-render is `component` alone. Read what the template shows from the
  component, as `{{ component.entries }}`, and add page context such as
  navigation to `self.context_data` in `__post_init__()`. A class that still
  defines it raises `TypeError` when it is defined (ADR 030).
- `layout_template` is renamed `view_template`, as a class attribute and as an
  `as_view()` argument. A class that still defines `layout_template` raises
  `TypeError` when it is defined (ADR 030).

### Features

- `@Glue.ComponentParameter` on a method declares a model parameter whose
  initializer turns the signed primary key into the row. A construction site may
  pass the loaded instance, which is used without a query; later requests resolve
  the key through the initializer. `DJANGO_GLUE_VERIFY_MODEL_PARAMETERS` (default
  `DEBUG`) checks supplied instances and emits
  `GlueModelParameterMismatchWarning` (ADR 021).
- A model parameter whose initializer takes the model as well as the key,
  `def host(self, model, pk)`, accepts a row of any concrete subclass of its
  return annotation, so one component can serve rows of several models. The
  token signs the model's label with the key (ADR 026).
- A model parameter whose initializer annotates its key as `| None`, such as
  `def entry(self, pk: int | None) -> TimeEntry`, may be left out for a record
  that does not exist yet. The initializer builds it on every request, and once
  a callable saves it the component is signed with the new key and edits that
  record. One component can therefore create a record or edit one (ADR 029).
- Component parameters are encoded through their annotation's adapter, so
  dataclass parameters are signed and restored (ADR 021).
- `__post_init__(self, request, **kwargs)` is the one hook that validates and
  sets up a component. It runs once when the component first appears on a
  page, after the user is authorized and before the first render (ADR 030):
    - Assigning `self.access` sets the level the component is signed with. A
      changed level is authorized again, and a component returned from a
      callable is capped at its caller's level.
    - Values added to `self.context_data` join the template context of the
      first render and of the view template. They are not kept, and a callable
      that changes `context_data` raises an error.
    - A URL capture, `as_view()` argument, or template-tag argument that is not
      a declared parameter is passed to the keyword of `__post_init__` with
      that name. It is not signed.
- A component's `rerender_on = (ChildComponent.event, ...)` re-renders it when
  a descendant emits one of those events, and `@Glue.listener(ChildComponent.event)`
  runs a method first. The client delivers the event through the component's
  built-in `$receive` call, and the child applies its own markup once the
  component's render has arrived, so the page changes once. A listener's `event.source` is the emitting
  component, rebuilt from its signed token (ADR 024).
- A component's signed identity records its ancestors: the component whose
  template stamped it, or whose callable returned it, and theirs.
- `DJANGO_GLUE_COMPONENTS` configures where component tags are looked up, shaped
  like Django's `TEMPLATES`: `DIRS` lists directories searched in order, and
  `APP_DIRS` (default `True`) also searches the installed apps by package path.
  A library's components resolve in any project that installs its apps, and a
  project overrides one by defining the same class at the same tag path under
  one of its `DIRS` (ADR 027).
- `Glue.formset()` and `Glue.FormSet` take `instances` (saved records to edit)
  and `initial` (prefilled blank rows), so a formset can load existing records.
  Removing a saved row with `pop` deletes its record on the next `save()`, and
  needs `Glue.Access.DELETE`. `save_forms` and `delete_removed` on a
  `Glue.FormSet` subclass replace how rows are saved and deleted (ADR 028).
- `new_row_defaults` on `Glue.formset()` and `Glue.FormSet` sets starting values
  on every new row, such as the key of the record the rows belong to. The values
  are signed and may name fields the form does not expose. The browser cannot
  change a default on a field the form does not expose or disables; a default on
  an editable field prefills it (ADR 028).
- A formset's `validate()` and `save()` load all submitted rows in one query,
  and `save()` writes only the saved rows that changed. Django's own validation
  queries for a form's foreign-key and unique fields still run per row
  (ADR 028).
- `Component.session` is a mutable mapping of server-side scratch state,
  scoped by the component class's module-qualified name and backed by the
  request's Django session. Setting or deleting a key marks the session
  modified, and Django saves it when the request completes, so a request that
  writes nothing saves nothing. The state is per-user, never signed, and
  never sent to the client. `DJANGO_GLUE_COMPONENT_SESSION_KEY_PREFIX`
  (default `django_glue:component_session:`) sets the prefix of the session
  keys it uses (ADR 031).
- `Glue.SessionAttr(default)`, a shortcut for `Glue.attr(default, session=True)`,
  declares a component value stored in the component's session. The client
  reads it and cannot write it, a callable changes it by assignment, and it
  survives a page load because the session, not the token, holds it. A
  callable that does not re-render its component, such as one declared with
  `skip_rerender=True`, still sends the session values it changed (ADR 031).

### Deprecated

- `Component.mount()` is deprecated and will be removed in a future version.
  Rename it to `__post_init__(self, request)`. An overridden `mount()` still
  runs, before `__post_init__`, and emits a `DeprecationWarning` (ADR 030).

### Changes

- A component constructed without a `name` is named after its class, as
  `as_view()` already named it, instead of the shared name `component`.
- A successful component callable re-renders its component in the same
  response. A callable returning a Glue object skips the render, and
  `@Glue.attr(skip_rerender=True)` opts any other callable out unless it changed
  one of the component's retained values (ADR 022). Callables that returned
  `self.render()` can return `None`, and a client `$refresh()` after the
  component's own action is no longer needed. Mark a callable that deletes the
  row its component shows with `skip_rerender=True`. The option is a
  `TypeError` at class definition anywhere but on a component.
- A component stamped by `{% glue_component %}` whose `is_authorized()` denies it
  renders nothing instead of failing the page. `as_view()` still responds 403.
- `GlueAuthorizationError` messages name the denied operation and attribute.

### Fixes

- A formset's `append(initial)` rejects any `initial` key that is not a field
  the form lets a user edit. It previously accepted every key, so a browser
  could set model fields the form did not expose on a new row, including the
  key of the record the row belongs to. A page that passed such a key declares
  `new_row_defaults` instead (ADR 028).
- A formset accepts a submitted row only if that formset issued it. It
  previously accepted a row issued by another formset with the same name, so a
  user could delete a record through a formset where they held
  `Glue.Access.DELETE` using a row from one where they held only `CHANGE`. A
  page loaded before the upgrade keeps working: its rows carry no issuer check
  until the page is loaded again (ADR 028).
- Describing a form's foreign-key or many-to-many field no longer loads the whole
  related table. The rows were read and then discarded, once per relation field
  for every form and every formset row. What the client receives is unchanged.
- A component nested inside another component, or inside any element with
  `x-data`, now sees its ancestors' Alpine data, as ordinary nested `x-data`
  does. Glue previously attached the `component` scope before Alpine had
  initialized the ancestors, so their `x-data` was missing from the nested
  component's scope.
- Re-rendering no longer stacks another `component` scope on a component root
  that Alpine had already initialized.

## v1.1.0

The full migration guide for these changes is at [Migration Guide](../migration.md).

### Breaking

- The state-model release removes the `metadata`/`state`/`manifest_list`
  envelopes, `TemplateGlue`, `Glue.template()`, `Glue.sequence()`, loading
  strategies, `load_state()`, and `related_field_config`.
- Attribute requests use a flat addressed `objects` envelope with editable
  `updates`; responses return authoritative addressed entries and independent
  per-address failures.
- Alpine.js and its morph plugin are bundled. Applications remove separate
  Alpine core and morph scripts and application calls to `Alpine.start()`.
- `Glue.view(url)` requests the real Django route. Install
  `GlueViewMiddleware` last in `MIDDLEWARE`; the redispatch endpoint is gone.
- `renderOuterHtml()` requires exactly one root element.

### Features

- Components mount through `{% glue_component %}` with typed Django
  parameters, stable keys, server HTML, Alpine morphing, and declared events.
- `Glue.ComponentParameter` declares a component construction parameter, a
  shorthand for `Glue.attr(parameter=True)`. Declaring one on a non-Component
  glue object is an error at class definition.
- `Component.as_view()` serves a component from a Django URL. By default the
  response is the component's HTML alone, for fetching with `Glue.view(url)`.
  With a layout template (the `layout_template` class attribute, or
  `as_view(layout_template=...)` to override it) the response is a full page,
  where a no-argument `{% glue_component %}` tag marks where the component
  renders.
- Mounted component `$refresh()` renders and morphs its root.
- `Glue.event(obj, name, payload)` fires a named event on a Glue object from an
  action without declaring it as a class attribute; `Glue.event()` with no
  arguments still returns the descriptor. It shares the declared-event
  validation and `effects.events` channel.
- Formsets retain signed row membership across requests and submit child form
  values together for validation and saving; `pop()` removes a row on the
  server.
- One live proxy exists per address. Disposed references become tombstones;
  reintroduction creates a new proxy generation.
- Model and form state is split into signed retained state, stable interface
  data, and derived output. `$refresh()` re-derives an object's output.
- Queryset rows and relation children have independent addresses. `ADD`
  permits creation without granting edits to persisted rows.
- `Glue.fields()` and nested `fields` paths configure relation projection;
  `choices=` supplies trusted relation choice sources.
- Queryset `filters=` and `ordering=` define signed client query permissions.
  Defaults follow exposed scalar and projected relation fields; explicit
  declarations can grant exact hidden paths, annotations, transforms, or reverse
  traversal. Full paths and lookups are validated on each request.
- Queryset seek keys are signed and bound to the queryset and the exact filter
  and ordering they continue. A forged, tampered, or replayed key is rejected,
  so an ordering-only permission cannot be used to filter.
- HTML responses register introduced objects before morphing. Matching keyed
  nodes preserve Alpine state, focus, and caret position.

- `Glue.Access.required_save_access` gives methods that both create and update
  the same target-derived access as `save()`: `ADD` for an unsaved instance,
  `CHANGE` for a persisted one. See the migration guide.

### Fixes

- A form on a `QuerySetGlue.new(initial)` draft now receives the admitted
  initial values before it is introduced, including raw foreign-key identities
  and many-to-many selections.
- A form on a `new()` draft can `validate()` at `ADD`; it previously required
  `CHANGE`, which a draft never has.
- Deleting or re-pointing a queryset row no longer disposes a projected
  relation object that other rows share. Only the object's owner disposes it.
- An expired projected relation object is reintroduced through its queryset.
  It previously failed with a server error.
- `loadMore()` continues querysets ordered by a related field path, such as
  `order_by=['-notification__sent_datetime']`.
- A form refresh no longer overwrites client-owned field members with server
  metadata, so choices narrowed with `overrideChoices()` survive it.

## v1.0.1

The entries below describe historical releases. Use the guides above for the
current API.

### Fixes

- **Searching a relation field no longer discards choices set via `overrideChoices()`.**

## v1.0.0

### Breaking

Django Glue v1.0.0 is a complete rewrite of the library and is **not compatible with any previous v0.x release**. The entire backend, wire protocol, and JavaScript client were re-architected around a declarative, proxy-based API. All public APIs changed and existing code WILL require migration. The full migration guide is at the bottom of this entry.

### Features

#### Declarative Glue API (Python)

- **Central `Glue` class**: all shortcuts live on a single importable object. Replace `import django_glue as dg` with `from django_glue import Glue`.
- **Shortcuts for every proxy type**:
  - `Glue.model()` – bind a single Django model instance
  - `Glue.queryset()` – bind a QuerySet collection
  - `Glue.form()` – bind a Django `Form` / `ModelForm`
  - `Glue.formset()` – bind a Django `BaseFormSet`
  - `Glue.template()` – bind a Django template by name
  - `Glue.function()` – bind a Python callable by dotted import path
  - `Glue.sequence()` – group multiple glued objects together
  - `Glue.object()` – register any custom `BaseGlue` subclass directly
- **Per-call `access` enforcement**: `GlueAccess.VIEW` / `CHANGE` / `DELETE` with a permission cascade (`DELETE > CHANGE > VIEW`), checked server-side on every request.
- **Loading strategies**: `Glue.model()`, `Glue.queryset()`, etc. accept `loading_strategy=` with `LoadingStrategy.LAZY` (default, fetched on first frontend access), `EAGER` (state included in the initial page manifest), or `INHERIT`.
- **`Glue.choices()`**: declare server-owned choice sources for relation fields with optional `search_fields`, `search_limit`, and rich `fields`. Static Django choices stay local; queryset sources support search with bounded results and no unfiltered collection is ever sent to the client.

#### Declared attributes & custom glue objects

- **`@Glue.attr` / `Glue.attribute`**: descriptor-backed declared attributes on custom glue objects and glued Django objects. Callable attributes support keyword parameters and can expose full proxy manifests (`is_glue_manifest: true`) back to the frontend.
- **`Glue.html_attr` / `render_as_html=True`**: declare an attribute that renders a `TemplateResponse` / `GlueTemplateResponse` to HTML and returns it directly (with a ride-along `manifest_list`), instead of JSON.
- **`Glue.property`**: expose read-only Python properties on custom glue objects, with optional `identity=True` for reconstruction identities.
- **Custom `BaseGlue` subclasses**: default identity, state, and metadata handling plus attribute defaults and factories, minimizing boilerplate for reconstructable custom glue objects.
- **Sequence attribute inference**: assigning a plain list of already-glued items to a `Glue.attr([])` attribute auto-wraps it in a `SequenceGlue`; pass `glue_factory=` to also convert raw items on assignment.
- **Queryset custom attributes**: `@Glue.attr` methods declared on a custom `QuerySet` subclass are discovered by `Glue.queryset()`, bound to the exact already-filtered queryset.
- **`computed_attributes`**: expose read-only Python-computed values (including callables with keyword arguments) on glued model and queryset state.
- **Attribute state controls**: each declared attribute controls which client state is sent back to the server and whether a call refreshes client state.

#### Forms, models & relations

- **Form-driven persistence**: `Glue.model()` and `Glue.queryset()` accept `form=` / `forms=` (instance or class) so field validation, coercion, and saving go through Django forms; per-field errors are returned to the frontend.
- **Field filtering**: `fields=` / `exclude=` (or `'__all__'` / the exported `ALL_FIELDS`) restrict which model fields are exposed, and `select_related=` preloads ForeignKey relations on model/queryset glue.
- **`related_field_config`**: control which fields are exposed on related objects (ForeignKey, OneToOne, reverse FK, ManyToMany).
- **Related set proxies**: reverse foreign-key and many-to-many relations are exposed as nested, read-only queryset proxies. Prefetched relations load eagerly; others load on demand, with cycle detection for nested relationships.
- **Formset Glue**: `Glue.formset()` / `FormSetGlue` bind a Django `BaseFormSet` with support for `append()`, `pop()`, and `validate()` client-side; per-form state is sent to the server under `form_list` on save.
- **Choices override**: `overrideChoices()` / `clearChoicesOverride()` on relation fields for dependent / cascading choice fields, without the default cache-backed getter overwriting the override on the next read.
- **Lazily loaded choices**: foreign-key and M2M choices load on demand via `choices()` with built-in caching to prevent duplicate requests.
- **Binary fields**: binary fields are excluded from the exposed field set by default (and byte objects handled in the encoder); requesting them explicitly raises a clear error.

#### QuerySet pagination

- **Seek (keyset) pagination**: `Glue.queryset()` fetches rows in server-side batches using seek pagination instead of a numbered-page `Paginator`. Every query returns one `DJANGO_GLUE_QUERYSET_BATCH_SIZE`-row batch (default 100), so a queryset of 100,000 rows can never be pulled into the browser by a bare `for...of`.
- **Per-queryset `batch_size=`**: override the batch size per queryset, or pass `batch_size=None` to disable batching. The batch size is signed into the policy token, so the client cannot widen it.
- **Stable seeking**: unordered querysets are ordered by `pk` before seeking; `pk` is always forced on as a final tiebreaker even for a non-unique explicit `order_by`. Each batch is fetched with `field > last_seen_value` instead of `OFFSET n`, so cost is independent of scroll depth.
- **`loadMore()` / `hasNext` / `batchSize`**: the client appends the next batch for infinite scroll; `items`, `hasNext`, and `batchSize` describe what is currently loaded. Each of `filter()`, `orderBy()`, and `slice()` starts an independent seek sequence.
- **Opt-in totals**: computing a total always costs a real `COUNT(*)`, so it is never bundled in by default. `await queryset.count()` runs one on demand for the current filter; `all({withTotal: true})` (or `query_with_params(with_total=True)`) folds a single `COUNT(*)` into the first batch request. `queryset.total` holds the most recent value and survives `loadMore()`.
- **Bounded slicing**: `slice({start, stop})` narrows the queryset like `queryset[start:stop]` but its width cannot exceed `batch_size` on a fresh query, or however many rows a real sequence of batch fetches has covered (tracked server-side in the signed policy). Oversized one-shot windows are rejected with `GlueQuerySetSliceValidationError`.

#### Security & architecture

- **Signed policy tokens**: proxies are authorized with signed, client-held policy tokens instead of being stored in the session. The token carries `session_id`, `request_user_id`, `name`, `namespace`, `identity`, `access`, `attributes`, and `created_at`; the backend verifies the signature and reconstructs the authoritative policy for every request. This removed the session proxy registry, keep-alive polling, and middleware-based expiration.
- **Policy renewal**: policies renew on every attribute call rather than only when client state is updated, keeping an active proxy from expiring out from under continued use. `DJANGO_GLUE_PROXY_POLICY_MAX_AGE_SECONDS` (default 24 hours) bounds token lifetime.
- **Pydantic request validation**: all incoming requests are validated with Pydantic models; action requests are normalized to multipart form data for predictable processing.
- **Explicit exception hierarchy**: `GlueError` and its subclasses (`GlueRequestError`, `GlueAccessError`, `GlueMissingAttributeError`, `GlueInvalidAttributeError`, `GlueModelInstanceNotFoundError`, `GlueQuerySetFilterValidationError`, `GlueQuerySetCursorValidationError`, `GlueQuerySetSliceValidationError`, `GlueInvalidPolicyError`, `GlueInvalidSessionError`, `GlueInvalidUserError`, `GlueExpiredPolicyError`, `GlueCalledStateAttributeError`, `GlueAttributeCallError`), each storing its parameters for programmatic access.
- **QuerySet filter validation**: filters are validated against allowed fields, preventing access to restricted model fields.
- **Custom actions receive the `request` and named parameters**, and are resolved by dotted import path on every call.
- **RCE hardening**: queryset serialization was patched against a pickling vulnerability; serialized data never leaves the server.
- **Message & response helpers**: `Glue.Response`, `Glue.RedirectResponse`, and `GlueMessage` (`debug` / `info` / `success` / `warning` / `error`) for returning structured results to the client.

#### Frontend (JavaScript)

- **Rewritten ES-module client** built with Bun's native bundler (`Bun.build()`), distributed as `django_glue.js` and `django_glue.min.js`.
- **Direct property access**: access proxies directly under typed namespaces on the global `Glue` instance – `Glue.model.obj`, `Glue.querySet.objs`, `Glue.form.my_form`, `Glue.formSet.group`, `Glue.sequence.days`, `Glue.template.card`, `Glue.function.calc` – instead of instantiating classes.
- **Native field getters/setters**: read and write model/form fields as regular properties with automatic change tracking; `$fields` exposes per-field metadata (`label`, `required`, `errors`, etc.).
- **Iterable querysets**: `Symbol.iterator` support for `for...of` loops (iterate `.all()` / `.queryWithParams()` in Alpine).
- **Automatic lazy loading**: model proxies fetch on first field access if not already loaded; `_loading` / `_loaded` track async state.
- **QuerySet child proxies**: each item is a full model proxy with its own `save()` / `delete()`, a `_parent` reference that refreshes on child mutation, and events that bubble to the parent queryset. Annotated fields on querysets are accessible from the frontend, and related models can be expanded inline.
- **Query building**: chainable `filter()`, `orderBy()`, `slice()`, plus `queryWithParams({...})`, `all({withTotal})`, `refresh()`, `prependNew()` / `appendNew()`, `get(pk)`, `new()`, `count()`, `isEmpty`, and `isLoaded`.
- **Shared query cache**: `filter()` / `orderBy()` / `slice()` proxies are cached by their merged parameters across the whole chain (bounded to 64 entries), so `qs.filter(a).orderBy(b)` and `qs.orderBy(b).filter(a)` are the same proxy and a query referenced inside a reactive getter does not refetch forever.
- **Form proxies**: `validate()` and `save()` with automatic `FormData` handling for file uploads and per-field error tracking (`hasErrors(fieldName)`).
- **FormSet proxies**: manage formsets with `append()`, `pop()`, and `validate()`.
- **Template proxies**: server-side HTML rendering with `renderInnerHtml()`, `renderOuterHtml()`, `renderInsertAdjacentHtml*()` and context merging (backend defaults overridden per call).
- **Function proxies**: exposed as a callable that takes a keyword-arguments object matching the Python signature; signatures are extracted via `inspect.signature()`.
- **GlueView**: server-side HTML fragment rendering of any URL via `Glue.view(url)` with `get()` / `post()` / `render*()`; rendered views ride along with any newly registered proxies as a `manifest_list`.
- **Event listeners**: `before`, `after`, and `error` events on proxies (`addListener` / `removeListener` / `clearListeners`), plus global `onMessage` / `onError` handlers on the client.
- **Config**: `config.requestTimeoutSeconds` (default 30) and URL configuration; bundle-cache busting via a content-hashed `?v=` asset version so a rebuilt bundle is never served from cache.
- **Namespace registry is enumerable**: `Object.keys(Glue.querySet)` lists registered names.

#### Template tags

- `{% django_glue_init %}` injects the CSRF token, the versioned script tag, the proxy manifest list, and client configuration.
- `{% js_url %}` generates JavaScript URL expressions from named URLs, walking the resolver to support instance-namespaced apps; with `template_literal=True` it emits `` `.../${param}/...` `` template literals.

### Changes

- **Query result shape**: `query_with_params()` returns `{items, seek_key, has_next, batch_size}` (plus `total` when requested) instead of `{items, total, page, page_size, page_count}`. There is no numbered `page` / `page_count`.
- **Function proxy calling convention**: functions are called with a keyword-arguments object instead of positional arguments.
- **Template and function shortcuts are VIEW-only**: the `access` kwarg was removed from them.
- **Readonly model fields** are exposed on model proxies, and **date/datetime fields are parsed into JavaScript `Date` objects** client-side.
- **Declared attribute behavior**: a plain `TemplateResponse` is rendered and returned as raw text by default; opt in to HTML-coercion with `@Glue.attr(render_as_html=True)` or `Glue.html_attr`.
- **Manifest classification**: callable results are converted to proxies only when explicitly marked `is_glue_manifest: true`, so ordinary objects with manifest-like fields are not misclassified.
- **Failure retry**: a failed lazy `load_state` request is retained on the proxy and can be retried explicitly with `retryLoad()` instead of retrying continuously on every field read.

### Fixes

- **Infinite refetch inside an Alpine getter**: a `filter()` referenced in a reactive getter recreated a fresh unloaded proxy on every re-evaluation; fixed by the shared chained-query cache.
- **Foreign key state round trip**: nested glued forward relations (`red_corner` object plus `red_corner_id`) lost the key when echoed back; the attname state wins and a nested manifest is read by its pk field.
- **Nested lazy related sets**: related sets created on eager rows were built as eager proxies with no state, so `gorilla.skills.all()` resolved to nothing; nested proxies now follow their own `lazy` metadata.
- **Form identity with an empty file field**: iterating an unsaved `FieldFile` while sorting iterable initial values raised an error; only querysets, lists, tuples, and sets are sorted now.
- **Stale / out-of-order search responses**: `searchChoices()` ignores stale responses and `clearSearch()` retains already-selected rich choices for both single and multiple relation fields.
- **`**kwargs` on `@Glue.attr` methods**: `*args` / `**kwargs` parameters were treated as required arguments named `args` / `kwargs` and rejected every call.
- **Valid policies rejected after browser normalization** (e.g. decimal `0.0` becoming `0`); policy signing now uses the same encoder as response serialization.
- **Form choice data corruption**: form fields with model choice data getting corrupted or rejected, and `FormFieldAttribute.get()` now falls back to `field.initial`.
- **Queryset refresh** now marks every proxy in the chain unloaded and reloads, so a list re-fetches after a create/delete elsewhere.
- **Adjacent-HTML rendering methods** on template proxies / GlueView were restored.
- **Registered `onError` handlers**: exceptions are rethrown after invoking the handler so callers can still observe the failure.
- **Queryset clone behavior**: filtered/sorted clones issue real backend queries instead of reusing parent state; filtered, ordered, and sliced queries no longer reuse an eagerly loaded unfiltered result.
- **FormSet registration**: `FormSetGlue` is registered in the server-side glue class registry so `formSet`-namespaced calls resolve correctly.
- **Bundle cache busting**: a rebuilt bundle is never served from the browser cache under an unchanged package version.
- **`Glue.<namespace>` enumerable**: `Object.keys(Glue.querySet)` lists registered names.
- **`js_url` / `{% django_glue_init %}`**: template tags resolve app namespaces even when the URLconf is mounted under a different instance namespace.

### Removed

- **Session-based proxy storage and keep-alive system**: the proxy session registry, keep-alive polling, session-data endpoint, and middleware-based expiration were replaced by signed policy tokens that renew on each call.
- **Module-level shortcut functions** (`import django_glue as dg`); use the central `Glue` class.
- **Frontend field configuration APIs and field templates** (migrated to `django_spire`): glued objects inherit field properties from the backend model or form class.
- **Unique name encoding system** and **global AJAX utility functions**.
- **`DJANGO_GLUE_KEEP_LIVE_*` settings**, replaced by `DJANGO_GLUE_PROXY_POLICY_MAX_AGE_SECONDS` (default 86400 seconds / 24 hours).

### Settings

`DJANGO_GLUE_SESSION_PROXY_KEY`, `DJANGO_GLUE_PROXY_POLICY_MAX_AGE_SECONDS`, `DJANGO_GLUE_VIEW_MAX_REDIRECTS` (default 10), `DJANGO_GLUE_REQUEST_TIMEOUT_SECONDS` (default 30), `DJANGO_GLUE_QUERYSET_BATCH_SIZE` (default 100). Any default in `django_glue.settings` can be overridden by defining the same name in your project's `settings.py`.

### Migration Guide (from v0.x)

#### In views / Python

- Import `from django_glue import Glue` and use `Glue.model(...)`, `Glue.queryset(...)`, `Glue.form(...)`, `Glue.formset(...)`, `Glue.template(...)`, `Glue.function(...)`, and `Glue.sequence(...)` instead of the old module-level shortcuts.
- The glued object kwarg is uniformly named `target` in every shortcut.
- URL inclusion is now `url_patterns += django_glue_urls()`, and the endpoints changed:
  - POST `/__dg__/callable_attribute/<name>/<attr>/` executes a proxy operation
  - POST `/__dg__/glue_view/` renders another Django view as a fragment

#### In templates / JavaScript

- `{% glue_init %}` is now `{% django_glue_init %}`.
- Access glued objects directly by unique name under the type-specific namespace (`Glue.model.<name>`, `Glue.querySet.<name>`, etc.) instead of `new ModelObjectGlue(<name>)` / `new QuerySetGlue(<name>)`.
- Field metadata moved from `obj.glue_fields.field.label` to `obj.$fields.field.label`.
- Action names changed: `update()` → `save()`, `null_object()` → `new()`, `filter()` → `queryWithParams({...})` (individual items use `obj[index].save()` / `obj[index].delete()`).
- QuerySet items are now full model proxies with their own `save()` / `delete()`.
- The old `django_glue_dispatch_response_event()`-style events are replaced by `addListener('save', cb, 'after')` with `before` / `after` / `error` types.

#### Architecture notes

- The old handler system (`GLUE_TYPE_TO_HANDLER_MAP`) was replaced by a unified proxy pattern with `@action` — now declared attributes — on classes.
- Session dataclasses were replaced with Pydantic models; request URLs are now per-object/per-operation.
- Context data is carried on the request object / manifests, not stored in the session.

## Archived

Prior v0.x release notes are preserved in [archived_changelog.md](./archived_changelog.md).
