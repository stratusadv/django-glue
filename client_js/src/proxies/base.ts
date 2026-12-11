import type GlueClient from "../client"
import {GlueAddressError, GlueProxyError} from "../errors"
import type {GlueOwnerReference} from "../errors"
import {htmlResultFromResponse} from "../htmlRenderer"
import type GlueHttp from "../http"
import {GlueRequestBatch} from "../http"
import type {GlueAttributeRequest, GlueReceiverRequest} from "../http"
import type GluePolicy from "../policy"
import type GlueAddressRecord from "../runtime/addressRecord"
import type {GlueRecordProxy, GlueRequestCapture} from "../runtime/addressRecord"
import type GlueAddressRegistry from "../runtime/addressRegistry"
import type {GlueProxyOptions} from "../runtime/addressRegistry"
import type {
    GlueAddressedEntry,
    GlueAttributeCallResponse,
    GlueChildSubmission,
    GlueEmittedEvent,
    GlueErrorEntry,
    GlueMessage,
    GlueObjectEntry,
    GlueResponseEntry,
} from "../wire"
import {createPoller} from "../polling"
import type {GluePollOptions} from "../polling"
import GlueSubscriberSet from "../subscribers"

interface GlueRefreshOptions {
    includeChanges?: boolean
    /** @deprecated Use `includeChanges` instead. */
    submit?: boolean
    silent?: boolean
}

function resolveIncludeChanges(
    options: {includeChanges?: boolean, submit?: boolean} = {},
    defaultValue: boolean,
): boolean {
    if (options.submit !== undefined && typeof console !== 'undefined' && typeof console.warn === 'function') {
        console.warn('[django-glue] The "submit" option is deprecated; use "includeChanges" instead.')
    }
    return options.includeChanges ?? options.submit ?? defaultValue
}

interface GlueCallOptions {
    includeChanges?: boolean
    /** @deprecated Use `includeChanges` instead. */
    submit?: boolean
    silent?: boolean
    companions?: GlueAddressRecord[]
    batch?: GlueRequestBatch | null
    onBatchSettled?: () => void
    // The response another call's request already brought for this one.
    answered?: GlueReceiverAnswer | null
}

// A receiver named in another call's request (ADR 044): what it sent, and the
// state it was in when it was sent.
interface GlueReceiverCall {
    proxy: GlueEventReceiver
    capture: GlueRequestCapture
    policyToken: string
    request: GlueReceiverRequest
}

// A receiver's `$receive` answered in another call's response, with the state
// it was sent in.
interface GlueReceiverAnswer {
    data: GlueAttributeCallResponse
    capture: GlueRequestCapture
    policyToken: string
}

// What a proxy adds to its request entries beyond address, token, updates
// and call.
type GlueRequestFields = Pick<GlueAttributeRequest, 'mounted' | 'childSubmissions' | 'htmlHash'>

// What one attempt at a call produced. A discarded attempt is one whose
// address was disposed or reintroduced while the request was in flight.
interface GlueCallOutcome {
    result: unknown
    response: GlueAttributeCallResponse | null
    discarded?: boolean
}

// An event as a listener receives it. `sourceType` is the name it was emitted
// under, which `type` keeps unless a proxy re-delivers it under another.
interface GlueEvent {
    type: string
    sourceType: string
    detail: Record<string, unknown>
    source: BaseGlueProxy
    currentTarget?: BaseGlueProxy
}

type GlueEventListener = (event: GlueEvent) => unknown

// An event as `$receive` takes it: its identity, the emitter's token and the
// detail it was emitted with.
interface GlueReceivedEvent {
    event: string
    source_token: string
    detail: Record<string, unknown>
}

// A proxy that can react to other objects' events: a mounted component
// (ADR 024, ADR 025). Any object's events reach it (ADR 039).
interface GlueEventReceiver extends BaseGlueProxy {
    readonly $el: Element | null
    _reactionsTo(events: GlueReceivedEvent[], fromDescendant: boolean): GlueReceivedEvent[]
}

function isEventReceiver(proxy: unknown): proxy is GlueEventReceiver {
    return typeof (proxy as Partial<GlueEventReceiver> | null | undefined)?._reactionsTo === 'function'
}

type GlueMessageHandler = (context: {messages: GlueMessage[], proxy: BaseGlueProxy}) => void

interface GlueErrorContext {
    error: unknown
    proxy: BaseGlueProxy
    attribute?: string | null
    attributeRequest?: {attribute: string | null, kwargs: Record<string, unknown>}
    event?: GlueEvent
}

type GlueErrorHandler = (context: GlueErrorContext) => void

interface GlueCallingState {
    readonly $refresh: boolean
    readonly [attribute: string]: boolean | GlueCallingState
}

function collectCallingSegments(record: GlueAddressRecord, prefix: string): string[] {
    const keys = new Set<string>()
    if (!prefix) keys.add('$refresh')
    const dotPrefix = prefix ? `${prefix}.` : ''
    for (const path of Object.keys(record.staticData?.callables || {})) {
        if (dotPrefix && !path.startsWith(dotPrefix)) continue
        const rest = dotPrefix ? path.slice(dotPrefix.length) : path
        if (rest) keys.add(rest.split('.')[0])
    }
    for (const path of Object.keys(record.loadingState.attributes || {})) {
        if ((record.loadingState.attributes[path] || 0) <= 0) continue
        if (dotPrefix && !path.startsWith(dotPrefix)) continue
        const rest = dotPrefix ? path.slice(dotPrefix.length) : path
        if (rest) keys.add(rest.split('.')[0])
    }
    return [...keys]
}

function createCallingProxy(
    record: GlueAddressRecord,
    prefix = '',
    cache = new Map<string, GlueCallingState>(),
): GlueCallingState {
    const target = Object.defineProperty({}, '__v_skip', {
        value: true,
        enumerable: false,
        configurable: true,
    })

    const resolveMember = (prop: string): boolean | GlueCallingState => {
        const callables = record.staticData?.callables || {}
        const fullPath = prefix ? `${prefix}.${prop}` : prop
        const childPrefix = `${fullPath}.`
        const hasNestedCallable = Object.keys(callables).some(path => path.startsWith(childPrefix))
            || Object.keys(record.loadingState.attributes || {}).some(
                path => path.startsWith(childPrefix) && (record.loadingState.attributes[path] || 0) > 0,
            )
        if (hasNestedCallable) {
            let nested = cache.get(fullPath)
            if (!nested) {
                nested = createCallingProxy(record, fullPath, cache)
                cache.set(fullPath, nested)
            }
            return nested
        }
        return record.isCalling(fullPath)
    }

    return new Proxy(target, {
        get(innerTarget, prop, receiver) {
            if (typeof prop !== 'string' || prop.startsWith('__v_')) {
                return Reflect.get(innerTarget, prop, receiver)
            }
            const callables = record.staticData?.callables || {}
            const fullPath = prefix ? `${prefix}.${prop}` : prop
            const hasCallable = Object.prototype.hasOwnProperty.call(callables, fullPath)
            if (prop === 'then' && !hasCallable) {
                return undefined
            }
            if (prop in Object.prototype && !hasCallable) {
                return Reflect.get(innerTarget, prop, receiver)
            }
            return resolveMember(prop)
        },
        has(_innerTarget, prop) {
            if (typeof prop !== 'string') return false
            return collectCallingSegments(record, prefix).includes(prop)
        },
        ownKeys() {
            return collectCallingSegments(record, prefix)
        },
        getOwnPropertyDescriptor(innerTarget, prop) {
            if (typeof prop !== 'string' || prop.startsWith('__v_')) {
                return Reflect.getOwnPropertyDescriptor(innerTarget, prop)
            }
            if (!collectCallingSegments(record, prefix).includes(prop)) {
                return undefined
            }
            return {
                enumerable: true,
                configurable: true,
                value: resolveMember(prop),
            }
        },
    }) as GlueCallingState
}

class BaseGlueProxy implements GlueRecordProxy {
    declare _http: GlueHttp
    declare _record: GlueAddressRecord
    declare _registry: GlueAddressRegistry
    declare _client: GlueClient
    declare _owner: GlueRecordProxy | null
    declare _calling: GlueCallingState
    declare _pollers: Set<() => void>
    declare _messageHandlers: GlueSubscriberSet<{messages: GlueMessage[], proxy: BaseGlueProxy}>
    declare _errorHandlers: GlueSubscriberSet<GlueErrorContext>
    _eventListeners: Map<string, Set<GlueEventListener>>
    // While a response is applied, its receivers' answers by address (ADR 044).
    _receiverAnswers: Map<string, GlueReceiverAnswer> | null

    constructor({http, record, registry, client, owner = null}: GlueProxyOptions & {owner?: GlueRecordProxy | null}) {
        Object.defineProperties(this, {
            _http: {value: http, enumerable: false, configurable: true},
            _record: {value: record, enumerable: false, configurable: true},
            _registry: {value: registry, enumerable: false, configurable: true},
            _client: {value: client, enumerable: false, configurable: true},
            _calling: {value: createCallingProxy(record), enumerable: false, configurable: true},
            _pollers: {value: new Set<() => void>(), enumerable: false, configurable: true},
            _messageHandlers: {
                value: new GlueSubscriberSet<{messages: GlueMessage[], proxy: BaseGlueProxy}>('onMessage'),
                enumerable: false,
                configurable: true,
            },
            _errorHandlers: {
                value: new GlueSubscriberSet<GlueErrorContext>('onError'),
                enumerable: false,
                configurable: true,
            },
        })
        this._eventListeners = new Map()
        this._receiverAnswers = null

        Object.defineProperty(this, '_owner', {
            value: owner,
            writable: true,
            enumerable: false,
            configurable: true,
        })
    }

    get _policy(): GluePolicy {
        return this._record.policy
    }

    get _name(): string {
        return this._record.policy.name
    }

    get $owner(): GlueRecordProxy | null {
        return this._owner
    }

    get $loading(): boolean {
        return this._record.isLoading
    }

    get $calling(): GlueCallingState {
        return this._calling
    }

    $poll(intervalMs: number, options: GluePollOptions = {}): () => void {
        return createPoller(this, intervalMs, options)
    }

    _requireDeclaredEvent(name: string): void {
        if (!(this._record.staticData?.events || []).includes(name)) {
            throw new GlueProxyError(`Event "${name}" is not declared on this Glue object.`)
        }
    }

    // Raises a declared event from the browser, as if a call had fired it: it
    // also reaches the components that react to it, which costs a request only
    // when one does.
    async $dispatch(name: string, detail: Record<string, unknown> = {}): Promise<void> {
        this._requireDeclaredEvent(name)
        await Promise.allSettled(this._deliverEvents({effects: {events: [{name, detail}]}}))
        this._raiseEvent(name, detail)
    }

    $on(name: string, callback: GlueEventListener): () => boolean {
        this._requireDeclaredEvent(name)
        const listeners = this._eventListeners.get(name) || new Set()
        listeners.add(callback)
        this._eventListeners.set(name, listeners)
        return () => listeners.delete(callback)
    }

    _onDispose(): void {
        const valueAttributes = (
            this as BaseGlueProxy & {_valueAttributes?: Record<string, {_dispose?: () => void}>}
        )._valueAttributes
        if (valueAttributes) {
            Object.values(valueAttributes).forEach(attribute => attribute?._dispose?.())
        }
        this._eventListeners.clear()
        this._messageHandlers.clear()
        this._errorHandlers.clear()
        ;[...this._pollers].forEach(stop => stop())
        this._pollers.clear()
    }

    async $refresh(options: GlueRefreshOptions = {}): Promise<this> {
        const includeChanges = resolveIncludeChanges(options, false)
        await this._callAttribute(null, {}, {includeChanges, silent: options.silent})
        return this
    }

    async _callAttribute(attribute: string | null, kwargs: Record<string, unknown> = {}, options: GlueCallOptions = {}): Promise<unknown> {
        const attributeRequest = {attribute, kwargs}
        const silent = options.silent ?? ((this._client?._silentDepth || 0) > 0)

        let batch = options.batch ?? null
        let releaseReservation: (() => void) | undefined
        if (!batch && !options.answered && this._client?._activeBatch?.isOpen && this._record.queued === 0) {
            const activeBatch = this._client._activeBatch.reserve()
            batch = activeBatch
            let settled = false
            releaseReservation = () => {
                if (settled) return
                settled = true
                activeBatch.settleReservation()
            }
        }

        this._record.beginCall(attribute, silent)
        this._client?._beginCall(silent)

        return this._record.enqueue(async () => {
            try {
                const {result, discarded} = await this._attempt(attribute, kwargs, {
                    ...options,
                    silent,
                    batch,
                    onBatchSettled: releaseReservation,
                })
                if (discarded) return undefined
                return result
            } catch (error) {
                this._dispatchError({error, attribute, attributeRequest, proxy: this})
                throw error
            } finally {
                releaseReservation?.()
                this._record.endCall(attribute, silent)
                this._client?._endCall(silent)
            }
        })
    }

    $dispose(): this {
        const owner = this._record.owner
        if (owner && owner.path !== null) {
            throw new GlueProxyError(
                `address "${this._record.address}" is bound to its owner at path "${owner.path}"; ` +
                'only the owner can remove it (via a successor children map, an effects.dispose, or by disposing the owner).',
            )
        }
        this._registry.dispose(this._record.address)
        return this
    }

    async _attempt(attribute: string | null, kwargs: Record<string, unknown>, options: GlueCallOptions): Promise<GlueCallOutcome> {
        if (this._record.disposed) {
            throw new GlueAddressError(
                'disposed',
                `address "${this._record.address}" has been disposed`,
                this._record.address,
                this._ownerReference(),
            )
        }
        if (this._record.stale) {
            throw this._staleError()
        }
        try {
            return await this._singleCall(attribute, kwargs, options)
        } catch (error) {
            if (!(error instanceof GlueAddressError && error.code === 'policy_expired')) {
                throw error
            }
            if (!await this._reintroduceWithOwner()) {
                this._record.stale = true
                error.owner = this._ownerReference()
                throw error
            }
            return await this._singleCall(attribute, kwargs, {...options, batch: null, onBatchSettled: undefined})
        }
    }

    async _singleCall(
        attribute: string | null,
        kwargs: Record<string, unknown>,
        options: GlueCallOptions = {},
    ): Promise<GlueCallOutcome> {
        const {companions = [], batch = null, onBatchSettled, answered = null} = options
        const includeChanges = resolveIncludeChanges(options, true)
        const requestCapture = answered?.capture ?? this._record.captureRequest()
        if (!includeChanges && !answered) requestCapture.updates = {}
        const companionCaptures = companions.map(record => {
            const capture = record.captureRequest()
            capture.updates = {}
            return {record, capture}
        })
        // A call with no arguments and nothing to send may have been answered
        // when the object was introduced (ADR 043); it then needs no request.
        const answer = !answered
            && attribute !== null
            && !Object.keys(kwargs).length
            && !Object.keys(requestCapture.updates).length
            && !companions.length
            ? this._record.takeAnswer(attribute)
            : undefined
        // The objects that would react to an event this object declares go
        // with its call, and are answered in its response (ADR 044). A call in
        // a batch is itself a delivery; its own events go as before.
        const receivers = answered || answer || attribute === null || batch
            ? []
            : this._eventReceivers(companions)
        let data: GlueAttributeCallResponse | null
        if (answered) {
            onBatchSettled?.()
            data = answered.data
        } else if (answer) {
            onBatchSettled?.()
            data = {objects: [answer]}
        } else {
            const controller = companions.length ? null : new AbortController()
            this._record.inFlightController = controller
            try {
                const response = await this._http.sendAttributeRequest({
                    address: this._record.address,
                    policyToken: this._record.policyToken,
                    updates: requestCapture.updates,
                    attribute,
                    kwargs,
                    companions,
                    signal: controller?.signal ?? null,
                    batch,
                    onBatchSettled,
                    receivers: receivers.map(receiver => receiver.request),
                    ...this._requestFields(attribute),
                })
                data = response.data
            } catch (error) {
                if (controller?.signal.aborted && requestCapture.generation !== this._record.generation) {
                    return {result: undefined, response: null, discarded: true}
                }
                throw error
            } finally {
                if (this._record.inFlightController === controller) this._record.inFlightController = null
            }
        }
        if (
            this._record.disposed ||
            this._registry.getRecord(this._record.address) !== this._record ||
            requestCapture.generation !== this._record.generation
        ) {
            return {result: undefined, response: data, discarded: true}
        }
        if (!Array.isArray(data?.objects)) {
            throw new GlueProxyError('Glue response is missing the objects envelope.')
        }
        // An answered receiver's entry comes after this call's, followed by
        // the objects its render introduced.
        const receiverAddresses = new Set(receivers.map(receiver => receiver.proxy._record.address))
        const objects: GlueResponseEntry[] = []
        const receiverRuns = new Map<string, GlueResponseEntry[]>()
        let run = objects
        data.objects.forEach(entry => {
            if (receiverAddresses.has(entry?.address)) {
                run = []
                receiverRuns.set(entry.address, run)
            }
            run.push(entry)
        })
        // The entry answering a requested address is never a bare introduction.
        const target = objects.find(entry => entry?.address === this._record.address) as
            GlueAddressedEntry | GlueErrorEntry | undefined
        if (!target) {
            throw new GlueProxyError(
                `Glue response has no entry for address "${this._record.address}".`
            )
        }
        const companionAddresses = new Set(companions.map(record => record.address))
        const introduced = objects.filter(
            entry => entry !== target && !companionAddresses.has(entry?.address),
        ) as GlueObjectEntry[]
        if ('error' in target) {
            throw new GlueAddressError(
                target.error.code,
                target.error.message,
                this._record.address,
                null,
                {status: target.error.status ?? null, details: target.error.details ?? {}},
            )
        }
        if (target.html !== undefined) {
            this._client.loadObjects(introduced)
        } else {
            introduced.forEach(entry => this._registry.introduce(entry))
            introduced.forEach(entry => {
                const record = this._registry.getRecord(entry.address)
                if (record) this._registry.refresh(record)
            })
        }
        companionCaptures.forEach(({record, capture}) => {
            const entry = objects.find(candidate => candidate?.address === record.address)
            if (!entry || 'error' in entry || record.disposed) return
            this._client._dispatcher.reconcile(record.address, entry, capture)
        })
        this._client._dispatcher.reconcile(
            this._record.address,
            target,
            requestCapture,
        )
        const rawResult = target.result
        const result = target.html === undefined
            ? this._convertResult(rawResult, attribute)
            : htmlResultFromResponse(target, this._client)
        this._receiverAnswers = new Map(receivers.flatMap(({proxy, capture, policyToken}) => {
            const receiverObjects = receiverRuns.get(proxy._record.address)
            if (!receiverObjects || 'error' in receiverObjects[0]) return []
            return [[proxy._record.address, {data: {objects: receiverObjects}, capture, policyToken}]]
        }))
        try {
            await this._applyResponse(target, result)
        } finally {
            this._receiverAnswers = null
        }
        if (typeof rawResult === 'string' && this._glueResult(attribute)) {
            const childRecord = this._registry.getRecord(rawResult)
            if (childRecord && !childRecord.owner) {
                childRecord.owner = {address: this._record.address, path: null}
            }
        }
        target.result = result
        this._processEffects(target)
        return {result, response: data}
    }

    // Fields this proxy's request entries carry beyond its address, token,
    // updates, and call.
    _requestFields(attribute: string | null): GlueRequestFields {
        return {}
    }

    // What an owner submits for this object when it is the owner's child: its
    // signed token and the changes the user has not saved.
    _submission(): GlueChildSubmission {
        return {
            policy_token: this._record.policyToken,
            updates: this._record.captureRequest().updates,
        }
    }

    // What this proxy does with an accepted response once its state is
    // reconciled and before its effects are processed: its events reach the
    // components that react to them.
    async _applyResponse(target: GlueAddressedEntry, result: unknown): Promise<void> {
        await Promise.allSettled(this._deliverEvents(target))
    }

    // Calls `$receive` on every component that reacts to this response's
    // events (ADR 024, ADR 025, ADR 039): any mounted component that
    // re-renders on one, anywhere on the page, whatever kind of object emitted
    // it, and any mounted ancestor with a listener for one. Only a component
    // has ancestors. Those the response already answered take that answer, and
    // the rest travel in one request. Returns their promises.
    _deliverEvents(target: {effects?: {events?: GlueEmittedEvent[]}}): Promise<unknown>[] {
        const eventIds = this._record.staticData?.event_ids || {}
        const events = (target.effects?.events || [])
            .filter(({name}) => eventIds[name])
            .map(({name, detail}): GlueReceivedEvent => ({
                event: eventIds[name],
                source_token: this._record.policyToken,
                detail,
            }))
        if (!events.length) return []

        // A receiver this call's response answered takes that answer, unless a
        // call has changed it since; the rest are delivered in one request.
        const deliveries = this._reactingReceivers(events).map(([proxy, reactions]) => {
            const answer = this._receiverAnswers?.get(proxy._record.address)
            const current = answer && proxy._record.policyToken === answer.policyToken && !proxy._record.queued
            return {proxy, reactions, answer: current ? answer : null}
        })
        const requested = deliveries.filter(delivery => !delivery.answer).length
        const batch = requested ? new GlueRequestBatch(this._http, requested) : null
        return deliveries.map(({proxy, reactions, answer}) => (
            proxy._callAttribute('$receive', {events: reactions}, answer ? {answered: answer} : {batch})
        ))
    }

    // Each mounted object that reacts to one of `events`, with the ones it
    // reacts to: a component that re-renders on one, anywhere on the page, or a
    // mounted ancestor with a listener for one.
    _reactingReceivers(events: GlueReceivedEvent[]): [GlueEventReceiver, GlueReceivedEvent[]][] {
        const ancestors = new Set(this._record.policy.identity?.ancestors || [])
        return [...this._registry.records.values()]
            .map(record => record.proxy)
            .filter((proxy): proxy is GlueEventReceiver => (
                isEventReceiver(proxy) && proxy !== (this as unknown) && Boolean(proxy.$el)
            ))
            .map((proxy): [GlueEventReceiver, GlueReceivedEvent[]] => [
                proxy,
                proxy._reactionsTo(events, ancestors.has(proxy._record.address)),
            ])
            .filter(([, reactions]) => reactions.length)
    }

    // The objects that would react to an event this object declares, with what
    // each sends to be answered in this call's response (ADR 044). One with a
    // call queued or running is left out: an answer could predate that call's.
    _eventReceivers(companions: GlueAddressRecord[]): GlueReceiverCall[] {
        const declared = Object.values(this._record.staticData?.event_ids || {})
        if (!declared.length) return []
        const companionAddresses = new Set(companions.map(record => record.address))
        const events = declared.map((event): GlueReceivedEvent => ({
            event,
            source_token: this._record.policyToken,
            detail: {},
        }))
        return this._reactingReceivers(events)
            .filter(([proxy]) => !companionAddresses.has(proxy._record.address) && !proxy._record.queued)
            .map(([proxy]) => {
                const capture = proxy._record.captureRequest()
                return {
                    proxy,
                    capture,
                    policyToken: proxy._record.policyToken,
                    request: {
                        address: proxy._record.address,
                        policyToken: proxy._record.policyToken,
                        updates: capture.updates,
                        ...proxy._requestFields('$receive'),
                    },
                }
            })
    }

    async _reintroduceWithOwner(): Promise<boolean> {
        const owner = this._record.owner
        if (!owner?.path) return false
        const ownerProxy = this._registry.getProxy(owner.address)
        const ownerRecord = ownerProxy?._record
        if (!ownerRecord || ownerRecord.stale) return false
        this._record.stale = true
        try {
            const ownerCapture = ownerRecord.captureRequest()
            ownerCapture.updates = {}
            const response = await this._http.sendAttributeRequest({
                address: owner.address,
                policyToken: ownerRecord.policyToken,
                updates: {},
                reintroduce: [owner.path],
            })
            const objects = response.data?.objects
            if (!Array.isArray(objects)) return false
            const ownerEntry = objects.find(entry => entry?.address === owner.address)
            if (!ownerEntry || 'error' in ownerEntry) return false
            objects
                .filter(entry => entry !== ownerEntry)
                .forEach(entry => this._registry.introduce(entry as GlueObjectEntry))
            this._client._dispatcher.reconcile(owner.address, ownerEntry, ownerCapture)
            return objects.some(entry => entry?.address === this._record.address && !('error' in entry))
        } catch {
            return false
        }
    }

    _staleError(): GlueAddressError {
        const owner = this._ownerReference()
        const slotPath = this._record.owner?.path
        const message = owner
            ? (slotPath !== null
                ? `policy expired; reintroduce it through its owner "${owner.name}" (address "${owner.address}")`
                : `policy expired; this result was produced by "${owner.name}" (address "${owner.address}"); re-run the call that produced it`)
            : 'policy expired; this address cannot be reintroduced through an owner, reload the page or re-run the call that produced it'
        return new GlueAddressError('policy_expired', message, this._record.address, owner)
    }

    _ownerReference(): GlueOwnerReference | null {
        const owner = this._record.owner
        if (!owner) return null
        const ownerProxy = this._registry.getProxy(owner.address)
        return {
            name: ownerProxy?._record.policy.name ?? owner.address,
            address: owner.address,
        }
    }

    _refreshMaterializedInterface(): void {
        this._registry?.refresh(this._record)
    }

    onMessage(callback: GlueMessageHandler | null): () => boolean {
        return this._messageHandlers.subscribe(callback)
    }

    onError(callback: GlueErrorHandler | null): () => boolean {
        return this._errorHandlers.subscribe(callback)
    }

    _dispatchMessages(messages: GlueMessage[]): void {
        if (this._messageHandlers.emit({messages, proxy: this})) {
            return
        }
        if (this._client?._emitMessages) {
            this._client._emitMessages({messages, proxy: this})
        } else {
            globalThis.Glue?._emitMessages?.({messages, proxy: this})
        }
    }

    _dispatchError(context: GlueErrorContext): boolean {
        if (this._errorHandlers.emit(context)) {
            return true
        }
        if (this._client?._emitError) {
            return this._client._emitError(context)
        }
        return globalThis.Glue?._emitError?.(context) ?? false
    }

    _processEffects(entry: Partial<Pick<GlueAddressedEntry, 'effects'>> = {}): void {
        const effects = entry.effects
        if (!effects) return
        const dispose = effects.dispose
        if (dispose?.length) {
            dispose.forEach(address => this._registry.dispose(address))
        }
        const download = effects.download
        if (download && typeof window !== 'undefined') {
            if (download.url) {
                void this._http.download(download.url, {filename: download.filename}).catch(error => {
                    this._dispatchError({error, proxy: this})
                })
            } else if (typeof download.content_base64 === 'string') {
                try {
                    const blob = this._http.base64ToBlob(download.content_base64, download.content_type)
                    this._http.triggerBlobDownload(blob, download.filename || 'download')
                } catch (error) {
                    this._dispatchError({error, proxy: this})
                }
            }
        }
        const redirect = effects.redirect
        if (redirect?.url && typeof window !== 'undefined') {
            window.location.assign(redirect.url)
        }
        const messages = effects.messages
        if (messages?.length && typeof window !== 'undefined') {
            this._dispatchMessages(messages)
        }
        effects.events?.forEach(({name, detail}) => this._raiseEvent(name, detail))
    }

    _raiseEvent(name: string, detail: Record<string, unknown>): void {
        this._deliverEvent({
            type: name,
            sourceType: name,
            detail: {...detail, $address: this._record.address},
            source: this,
        })
    }

    _deliverEvent(event: GlueEvent): void {
        const delivered = {...event, currentTarget: this}
        const reportError = (error: unknown) => {
            if (!this._dispatchError({error, event: delivered, proxy: this})) {
                console.error(error)
            }
        }
        this._eventListeners.get(event.type)?.forEach(listener => {
            try {
                Promise.resolve(listener(delivered)).catch(reportError)
            } catch (error) {
                reportError(error)
            }
        })
    }

    _convertResult(result: unknown, attribute: string | null = null): unknown {
        if (Array.isArray(result)) {
            return result.map(item => this._convertResult(item, attribute))
        }
        if (typeof result === 'string' && this._glueResult(attribute)) {
            return this._registry.getProxy(result) ?? result
        }
        if (!result || typeof result !== 'object') return result
        const members = result as Record<string, unknown>
        Object.keys(members).forEach(key => {
            members[key] = this._convertResult(members[key], attribute)
        })
        return result
    }

    _glueResult(attribute: string | null): boolean {
        if (!attribute) return false
        return Boolean(this._record.staticData?.callables?.[attribute]?.returns_glue)
    }
}

export type {
    GlueCallingState,
    GlueCallOptions,
    GlueCallOutcome,
    GlueErrorContext,
    GlueErrorHandler,
    GlueEvent,
    GlueEventListener,
    GlueMessageHandler,
    GlueReceivedEvent,
    GlueRefreshOptions,
    GlueRequestFields,
}
export {resolveIncludeChanges}
export default BaseGlueProxy
