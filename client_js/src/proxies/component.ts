import BaseGlueProxy from "./base"
import type {GlueEvent, GlueReceivedEvent, GlueRequestFields} from "./base"
import HtmlRenderer, {htmlToFragment} from "../htmlRenderer"
import type {HtmlResult} from "../htmlRenderer"
import type GlueValueAttribute from "./attributes/base"
import type {
    GlueAddressedEntry,
    GlueChildSlot,
    GlueChildSubmission,
    GlueStaticData,
} from "../wire"

// Component.get_static_data() in django_glue/glue/components/component.py
// adds the identities the component re-renders on and listens for, and a
// mark on each child slot that is submitted with the component's calls.
interface GlueComponentStaticData extends GlueStaticData {
    children?: Record<string, GlueChildSlot & {submits_with_owner?: boolean}>
    rerender_on?: string[]
    listeners?: string[]
    page_listeners?: string[]
}

interface GlueRenderContext {
    element: Element
    proxy: GlueComponentProxy
}

interface GlueRenderEventDetail {
    $address: string
    proxy: GlueComponentProxy
    element: Element
}

type GlueRenderListener = (context: GlueRenderContext) => unknown

class GlueComponentProxy extends HtmlRenderer(BaseGlueProxy) {
    declare _valueAttributes: Record<string, GlueValueAttribute> | undefined
    declare _renderListeners: Set<GlueRenderListener>

    constructor(options: ConstructorParameters<typeof BaseGlueProxy>[0]) {
        super(options)
        Object.defineProperty(this, '_renderListeners', {
            value: new Set<GlueRenderListener>(),
            enumerable: false,
            configurable: true,
        })
    }

    // Each value attribute's description, as a form's and a model's fields
    // are reached: a field attribute's label and choices (ADR 051).
    get $fields(): Record<string, GlueValueAttribute> {
        return this._valueAttributes || {}
    }

    get $el(): Element | null {
        if (this._record.disposed || typeof document === 'undefined') return null
        return [...document.querySelectorAll('[data-glue-address]')].find(
            element => element.getAttribute('data-glue-address') === this._record.address
        ) || null
    }

    async _getHtml(payload: Record<string, unknown> = {}): Promise<string | null> {
        const result = await this._callAttribute('render', payload) as {html?: string | null} | string | null
        return (result as {html?: string | null} | null)?.html ?? (result as string | null)
    }

    // A render keeps the children still mounted in this component (ADR 025).
    // A call or a refresh carries each child the component declares with
    // Glue.child that the user may change, so the component can read what was
    // typed into it on every path (ADR 049).
    _requestFields(attribute: string | null): GlueRequestFields {
        const fields: GlueRequestFields = {}
        const root = this.$el
        if (root) {
            fields.mounted = [...root.querySelectorAll('[data-glue-address]')].map(
                element => element.getAttribute('data-glue-address')!,
            )
            if (attribute !== 'render' && this._record.lastHtmlHash) {
                fields.htmlHash = this._record.lastHtmlHash
            }
        }

        const slots = (this._record.staticData as GlueComponentStaticData)?.children || {}
        const submissions: Record<string, GlueChildSubmission> = {}
        Object.entries(slots).forEach(([path, slot]) => {
            if (!slot.submits_with_owner) return
            const address = this._record.policy.children?.[path]
            const record = address ? this._registry.getRecord(address) : undefined
            if (!record?.proxy || record.disposed || record.stale) return
            if (record.policy.access === 'view') return
            submissions[path] = record.proxy._submission()
        })
        if (Object.keys(submissions).length) fields.childSubmissions = submissions
        return fields
    }

    // A rendered component also dispatches its events as bubbling DOM events
    // from its root, unless the event is bubbling up from a descendant's root
    // inside this one, where the browser already carries it.
    _deliverEvent(event: GlueEvent): void {
        super._deliverEvent(event)
        const root = this.$el
        const sourceElement = (event.source as BaseGlueProxy & {$el?: Element | null}).$el
        if (
            root
            && typeof CustomEvent !== 'undefined'
            && !(
                this !== event.source
                && event.type === event.sourceType
                && sourceElement
                && root.contains(sourceElement)
            )
        ) {
            const domEvent: CustomEvent & {source?: BaseGlueProxy} = new CustomEvent(event.type, {detail: event.detail, bubbles: true})
            domEvent.source = event.source
            root.dispatchEvent(domEvent)
        }
    }

    // The events this component reacts to: those it re-renders on, page-wide
    // listeners, and descendant-scoped listeners when coming from a descendant.
    _reactionsTo(events: GlueReceivedEvent[], fromDescendant: boolean): GlueReceivedEvent[] {
        const staticData: GlueComponentStaticData = this._record.staticData || {}
        const reacting = new Set([
            ...(staticData.rerender_on || []),
            ...(staticData.page_listeners || []),
            ...(fromDescendant ? staticData.listeners || [] : []),
        ])
        return events.filter(({event}) => reacting.has(event))
    }

    $onRender(callback: GlueRenderListener): () => boolean {
        if (typeof callback !== 'function') {
            throw new TypeError('Glue $onRender listener must be a function.')
        }
        this._renderListeners.add(callback)
        return () => this._renderListeners.delete(callback)
    }

    override _onDispose(): void {
        super._onDispose()
        this._renderListeners.clear()
    }

    _notifyRendered(): void {
        const element = this.$el
        if (!element) return
        const context: GlueRenderContext = {element, proxy: this}
        const reportError = (error: unknown) => {
            if (!this._dispatchError({error, proxy: this})) {
                console.error(error)
            }
        }
        for (const listener of [...this._renderListeners]) {
            try {
                Promise.resolve(listener(context)).catch(reportError)
            } catch (error) {
                reportError(error)
            }
        }
        if (typeof CustomEvent !== 'undefined') {
            const detail: GlueRenderEventDetail = {
                $address: this._record.address,
                proxy: this,
                element,
            }
            const domEvent: CustomEvent<GlueRenderEventDetail> & {source?: GlueComponentProxy} = new CustomEvent(
                'glue:rendered',
                {detail, bubbles: false},
            )
            domEvent.source = this
            element.dispatchEvent(domEvent)
        }
    }

    async _applyResponse(target: GlueAddressedEntry, result: unknown): Promise<void> {
        // Components reacting to this response's events re-render too, so
        // this component's own update waits for them and the page changes once.
        await Promise.allSettled(this._deliverEvents(target))
        // Only HTML rooted at this component's own address (its render(),
        // whether called directly or returned by an action) replaces it. Any
        // other HTML attribute on a component (a modal body, a row) is a
        // fragment for its caller to place.
        if (
            target.html !== undefined
            && this.$el
            && htmlToFragment(target.html).firstElementChild
                ?.getAttribute('data-glue-address') === this._record.address
        ) {
            await (result as HtmlResult).renderOuterHtml(this.$el)
            if (target.html_hash !== undefined) {
                this._record.lastHtmlHash = target.html_hash
            }
            this._notifyRendered()
        }
    }
}

export type {GlueRenderContext, GlueRenderEventDetail, GlueRenderListener}
export default GlueComponentProxy
