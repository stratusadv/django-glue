// The wire format shared with the Django server (design/specs/core/state-model.md
// §10). Each type names the Python that produces or parses it; that Python is
// the authority, and a change there is a change here.
//
// Only what every Glue object shares lives here. Shapes one namespace owns
// (a queryset's result, a component's reactions) belong beside its proxy.

// GlueAccess in django_glue/access.py.
export type GlueAccess = 'view' | 'add' | 'change' | 'delete'

// GlueCallableCapability, GlueQueryCapability and GlueCapability in
// django_glue/glue/policy.py.
export interface GlueCallableCapability {
    allowed_arguments: string[]
}

export interface GlueQueryCapability {
    filters: Record<string, string[]>
    ordering: string[]
}

export interface GlueCapability {
    callables: Record<string, GlueCallableCapability>
    query: GlueQueryCapability | null
}

// Each Glue class builds its own identity in get_identity(). These are the
// keys the client reads; the rest pass through unread.
export interface GlueIdentity {
    pk_field_name?: string
    target_pk?: unknown
    model_class_path?: string
    form_class_path?: string
    relation?: unknown
    item_keys?: string[]
    ancestors?: string[]
    [key: string]: unknown
}

// The payload a policy token decodes to: GluePolicy.model_dump(exclude={'token'})
// in django_glue/glue/policy.py. The client reads it and never verifies it.
export interface GluePolicyPayload {
    session_hash: string
    request_user_id: unknown
    name: string
    namespace: string
    identity: GlueIdentity
    access: GlueAccess
    attributes: (string | GluePolicyPayload)[]
    address: string
    children: Record<string, string>
    state_snapshot: Record<string, unknown>
    capability: GlueCapability
    created_at: number
}

// A field's choice. field_schema() in glue/objects/django/fields/presentation.py
// sends value and label; GlueRelatedModelChoices.serialize_item() in
// glue/options/django/choices.py adds obj and has_html_label.
export interface GlueChoice {
    value: unknown
    label: string
    obj?: Record<string, unknown>
    has_html_label?: boolean
}

// RelatedModelChoicesResult in glue/options/django/choices.py.
export interface GlueRelatedModelChoicesResult {
    results: GlueChoice[]
    has_more?: boolean
}

// One entry of static_data.value_attributes. A value attribute without a
// presentation sends only value_path and editable (BaseGlue.get_static_data()
// in glue/base.py); its presentation's schema() (GlueValueAttributePresentation
// in glue/attributes/presentation.py, implemented for fields in
// glue/objects/django/fields/presentation.py) sends the rest.
export interface GlueValueAttributeSchema {
    value_path: string
    editable: boolean
    // The fields of a value that is a form held as state, by name:
    // FormValueAttributePresentation.schema() in glue/objects/django/form/serializer.py.
    fields?: Record<string, Omit<GlueValueAttributeSchema, 'value_path' | 'fields'>>
    // The server never sends this field's value back (ADR 036).
    write_only?: boolean
    namespace?: 'field'
    type?: string
    label?: string
    required?: boolean
    help_text?: string
    disabled?: boolean
    max_length?: number
    min_length?: number
    widget?: string
    choices?: GlueChoice[]
    choice_field?: string
    pk_field?: string
    choice_model_path?: string
    related_model?: string
    choices_searchable?: boolean
}

export interface GlueChildSlot {
    kind: string
    nullable: boolean
}

export interface GlueCallableSchema {
    allowed_arguments: string[]
    returns_glue: boolean
}

// BaseGlue.get_static_data() in glue/base.py. Each key is omitted when empty.
export interface GlueStaticData {
    value_attributes?: Record<string, GlueValueAttributeSchema>
    children?: Record<string, GlueChildSlot>
    callables?: Record<string, GlueCallableSchema>
    events?: string[]
    // Each declared event's identity by name, which routes it to the
    // components that react to it (ADR 024, ADR 039).
    event_ids?: Record<string, string>
}

// One entry of computed_data.value_attributes: the part of a value attribute's
// presentation that changes with state (errors, selection), not a derived
// value. Its presentation's computed_data() (GlueValueAttributePresentation in
// glue/attributes/presentation.py, implemented for fields in
// glue/objects/django/fields/presentation.py).
export interface GlueValueComputedData {
    errors: string[]
    // The errors of each field of a form held as state, by name:
    // FormValueAttributePresentation.computed_data() in glue/objects/django/form/serializer.py.
    field_errors?: Record<string, string[]>
    selected_choice?: GlueChoice
    selected_choices?: GlueChoice[]
    choices_cache_key?: string
}

// BaseGlue.get_computed_data() in glue/base.py: derived values by path under
// `values`, and presentation output by path under `value_attributes`. A family
// adds its own top-level keys (a queryset's window: items, seek_key...). An
// omitted key means the previous value stands.
export interface GlueComputedData {
    values?: Record<string, unknown>
    value_attributes?: Record<string, GlueValueComputedData>
    [key: string]: unknown
}

// GlueMessage.to_dict() in django_glue/message.py.
export interface GlueMessage {
    level: number
    level_tag: string
    message: string
    tags: string
}

// emit_event() in django_glue/glue/event.py.
export interface GlueEmittedEvent {
    name: string
    detail: Record<string, unknown>
}

// GlueDownloadResponse.download / _build_inline_download() in django_glue/response.py.
export interface GlueDownloadEffect {
    url?: string
    filename?: string
    content_type?: string
    content_base64?: string
}

// BaseGlue._effects_payload() in glue/base.py.
export interface GlueEffects {
    messages: GlueMessage[]
    redirect?: { url: string }
    download?: GlueDownloadEffect
    dispose?: string[]
    events?: GlueEmittedEvent[]
}

// An entry that introduces an object, on page load or beside the call that
// produced it: GlueObjectEntry in django_glue/glue/context.py. An object a
// call returned may arrive with `answers`: the entry each named call, made
// without arguments, would have been answered with, such as a returned
// component's render (Component._result_entries() in
// glue/components/component.py, ADR 043).
export interface GlueObjectEntry {
    address: string
    policy_token: string
    static_data: GlueStaticData
    computed_data: GlueComputedData
    answers?: Record<string, GlueAddressedEntry>
}

// The entry answering a requested address: BaseGlue._refresh_entry() and the
// call path beside it in glue/base.py. The token, static data and computed
// data are each omitted when unchanged.
export interface GlueAddressedEntry {
    address: string
    policy_token?: string
    static_data?: GlueStaticData
    computed_data?: GlueComputedData
    result: unknown
    html?: string
    html_hash?: string
    effects: GlueEffects
}

// An error as the browser receives it, whether one object's call failed or
// the whole request did: GlueResponse.error_data() in django_glue/response.py.
export interface GlueErrorData {
    code: string
    message: string
    status: number
    details: Record<string, unknown>
}

// A requested address that failed: GlueAttributeCallResolver._error_entry() in
// django_glue/resolver/attribute_call/resolver.py.
export interface GlueErrorEntry {
    address: string
    error: GlueErrorData
}

export type GlueResponseEntry = GlueAddressedEntry | GlueObjectEntry | GlueErrorEntry

export interface GlueAttributeCallResponse {
    objects: GlueResponseEntry[]
}

// A fault in the request as a whole, sent with an error status and no objects:
// GlueResponse.from_error() in django_glue/response.py.
export interface GlueEnvelopeFault {
    result: {
        error: GlueErrorData
    }
    messages: GlueMessage[]
}

// AttributeCall and AddressedObjectEntry in
// django_glue/resolver/attribute_call/context.py.
export interface GlueAttributeCall {
    attribute: string
    kwargs: Record<string, unknown>
}

// A formset row as its formset submits it: FormSetGlue._hydrate_submitted_forms()
// in django_glue/glue/objects/django/formset.py.
export interface GlueSubmittedForm {
    policy_token: string
    updates: Record<string, unknown>
}

// A child as its component submits it with a call, read by
// Component._submitted_child() in django_glue/glue/components/component.py. A
// formset adds its rows by key.
export interface GlueChildSubmission extends GlueSubmittedForm {
    forms?: Record<string, GlueSubmittedForm>
}

export interface GlueRequestEntry {
    address: string
    policy_token: string
    updates: Record<string, unknown>
    call?: GlueAttributeCall
    reintroduce?: string[]
    mounted?: string[]
    html_hash?: string
    child_submissions?: Record<string, GlueChildSubmission>
    receivers?: GlueReceiverEntry[]
}

// A mounted object that reacts to an event the requested object declares: the
// server delivers the events the call emits to it in the same response
// (ReceiverEntry in django_glue/resolver/attribute_call/context.py, ADR 044).
export interface GlueReceiverEntry {
    address: string
    policy_token: string
    updates: Record<string, unknown>
    mounted?: string[]
    html_hash?: string
    child_submissions?: Record<string, GlueChildSubmission>
}

// What Glue.view() receives: GlueViewResponseMiddleware in
// django_glue/middleware.py.
export interface GlueViewResponse {
    is_glue_template_response: true
    html: string
    objects: GlueObjectEntry[]
}

// The page context `new GlueClient(context)` receives:
// GlueContextManager._glue_client_context in django_glue/glue/context.py.
export interface GlueClientContext {
    objects: GlueObjectEntry[]
    urls: {
        callable_attribute: string
    }
    config: {
        requestTimeoutSeconds: number
        csrfCookieName: string
        glueViewMediaType: string
    }
}
