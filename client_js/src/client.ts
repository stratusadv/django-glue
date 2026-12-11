import GlueConfig from "./config"
import type {GlueConfigOptions} from "./config"
import GlueHttp, {GlueRequestBatch} from "./http"
import type {GlueRequestOptions} from "./http"
import {GluePollCoordinator, createClientPoller} from "./polling"
import type {GlueClientPollOptions, GlueClientPollTarget} from "./polling"
import GlueView from "./view"
import {
    GlueAddressError,
    GlueAlpineError,
    GlueHttpError,
    GlueNetworkError,
    GlueProxyError,
    GlueTimeoutError,
    GlueTransportError,
    isGlueTransportError,
} from "./errors"
import GluePolicy from "./policy"
import BaseGlueProxy, {resolveIncludeChanges} from "./proxies/base"
import type {GlueErrorContext, GlueErrorHandler, GlueMessageHandler, GlueRefreshOptions} from "./proxies/base"
import type {GlueRecordProxy} from "./runtime/addressRecord"
import GlueAddressRegistry from "./runtime/addressRegistry"
import GlueAttributeMaterializer from "./runtime/attributeMaterializer"
import GlueChildBinder from "./runtime/childBinder"
import GlueResponseDispatcher from "./runtime/responseDispatcher"
import GlueSubscriberSet from "./subscribers"
import {addComponentScope, reactive} from "./alpine"
import type {GlueClientContext, GlueMessage, GlueObjectEntry} from "./wire"

// Each registered object is reachable as `Glue.<namespace>` or
// `Glue.<namespace>.<name>`, defined at runtime from the page's entries, so
// the client is written to as a bag of members where it defines them.
type GlueNamespaces = Record<string, Record<string, unknown>>

type GlueClientOptions = Partial<Omit<GlueClientContext, 'config'>> & {
    config?: GlueConfigOptions
}

const GLUE_ERRORS = Object.freeze({
    GlueHttpError,
    GlueAddressError,
    GlueProxyError,
    GlueAlpineError,
    GlueTransportError,
    GlueNetworkError,
    GlueTimeoutError,
    isGlueTransportError,
})

class GlueClient {
    _messageHandlers: GlueSubscriberSet<{messages: GlueMessage[], proxy: BaseGlueProxy}>
    _errorHandlers: GlueSubscriberSet<GlueErrorContext>
    _directNamespaces: Set<string>
    _publicAddresses: Map<string, string>
    _loadingState: {active: number}
    _silentDepth: number
    _activeBatch: GlueRequestBatch | null
    _pollCoordinator: GluePollCoordinator
    config: GlueConfig
    http: GlueHttp
    errors: typeof GLUE_ERRORS
    _registry: GlueAddressRegistry
    _dispatcher: GlueResponseDispatcher

    constructor(context: GlueClientOptions = {}) {
        this._messageHandlers = new GlueSubscriberSet('onMessage')
        this._errorHandlers = new GlueSubscriberSet('onError')
        this._directNamespaces = new Set()
        this._publicAddresses = new Map()
        this._loadingState = reactive({active: 0})
        this._silentDepth = 0
        this._activeBatch = null
        this.config = new GlueConfig({
            ...(context.config || {}),
            urls: context.urls || {},
        })
        this.http = new GlueHttp(this.config)
        this._pollCoordinator = new GluePollCoordinator(this)
        this.errors = GLUE_ERRORS
        const materializer = new GlueAttributeMaterializer()
        this._registry = new GlueAddressRegistry({
            client: this,
            http: this.http,
            materializer,
        })
        this._registry.childBinder = new GlueChildBinder(this._registry)
        this._dispatcher = new GlueResponseDispatcher(this._registry)
        this.loadObjects(context.objects || [])
        this._registerComponentsWhenParsed()
    }

    // Backwards-compatible accessors returning the first registered handler.
    get _onMessage(): GlueMessageHandler | null {
        return this._messageHandlers.first
    }

    get _onError(): GlueErrorHandler | null {
        return this._errorHandlers.first
    }

    get $loading(): boolean {
        return this._loadingState.active > 0
    }

    get $online(): boolean {
        return this.http.online
    }

    get $offline(): boolean {
        return this.http.offline
    }

    destroy(): void {
        this._pollCoordinator.destroy()
        this.http.destroy()
    }

    _beginCall(silent = false): void {
        if (silent) return
        this._loadingState.active += 1
    }

    _endCall(silent = false): void {
        if (silent) return
        this._loadingState.active = Math.max(0, this._loadingState.active - 1)
    }

    _runSilently<T>(callback: () => T): T {
        this._silentDepth += 1
        try {
            return callback()
        } finally {
            this._silentDepth -= 1
        }
    }

    onMessage(callback: GlueMessageHandler | null): () => boolean {
        return this._messageHandlers.subscribe(callback)
    }

    onError(callback: GlueErrorHandler | null): () => boolean {
        return this._errorHandlers.subscribe(callback)
    }

    _emitMessages(context: {messages: GlueMessage[], proxy: BaseGlueProxy}): void {
        this._messageHandlers.emit(context)
    }

    _emitError(context: GlueErrorContext): boolean {
        return this._errorHandlers.emit(context)
    }

    async batch<T>(callback: () => T | Promise<T>): Promise<T> {
        const previousBatch = this._activeBatch
        const batch = new GlueRequestBatch(this.http, null)
        this._activeBatch = batch
        try {
            const result = callback()
            this._activeBatch = previousBatch
            batch.close()
            return await result
        } catch (error) {
            this._activeBatch = previousBatch
            batch.close()
            throw error
        }
    }

    poll(intervalMs: number, target: GlueClientPollTarget, options: GlueClientPollOptions = {}): () => void {
        return createClientPoller(this, intervalMs, target, options)
    }

    async refreshAll<T extends BaseGlueProxy>(
        proxies: Iterable<T | null | undefined>,
        options: GlueRefreshOptions = {},
    ): Promise<T[]> {
        const list = [...proxies]
        const unique: T[] = []
        const seen = new Set<T>()
        for (const proxy of list) {
            if (proxy && !seen.has(proxy)) {
                seen.add(proxy)
                unique.push(proxy)
            }
        }
        const includeChanges = resolveIncludeChanges(options, false)
        const run = () => Promise.all(unique.map(proxy => proxy.$refresh({includeChanges, silent: options.silent})))
        await (this._activeBatch?.isOpen ? run() : this.batch(run))
        return list.filter((proxy): proxy is T => Boolean(proxy))
    }

    async fetch(url: string, requestOptions: GlueRequestOptions = {}): Promise<unknown> {
        const response = await this.http.sendRequest(url, requestOptions)
        return response.data
    }

    view(url: string, sharedPayload: Record<string, unknown> = {}): GlueView {
        return new GlueView(this.http, url, sharedPayload)
    }

    loadObjects(entries: GlueObjectEntry[] = []): void {
        this._dispatcher.introduce(entries)
        entries.forEach(entry => this._registry.refresh(
            this._registry.getRecord(entry.address)!
        ))
        const childAddresses = new Set(
            entries.flatMap(entry => (
                Object.values(GluePolicy.fromSignedPolicyToken(entry.policy_token).children || {})
            ))
        )
        entries
            .filter(entry => !childAddresses.has(entry.address))
            .forEach(entry => this._registerPublicEntry(entry))
    }

    _registerComponentsWhenParsed(): void {
        if (typeof document === 'undefined') return
        document.addEventListener('alpine:init', () => this.registerComponentsFromDom(), {once: true})
        if (document.readyState !== 'loading') this.registerComponentsFromDom()
    }

    registerComponentsFromDom(root: Document | Element = document): Element[] {
        const nodes = [
            ...((root as Element).matches?.('[data-glue-address]') ? [root as Element] : []),
            ...root.querySelectorAll('[data-glue-address]'),
        ]
        nodes.forEach(node => {
            const address = node.getAttribute('data-glue-address')!
            const objects = node.getAttribute('data-glue-objects')
            if (objects && !this._registry.getRecord(address)) {
                this.loadObjects((JSON.parse(objects) as GlueObjectEntry[]).filter(
                    entry => !this._registry.getRecord(entry.address),
                ))
            }
            const proxy = this._registry.getProxy(address)
            if (!proxy) return
            const record = this._registry.getRecord(address)!
            const htmlHash = node.getAttribute('data-glue-html-hash')
            if (htmlHash) record.lastHtmlHash = htmlHash
            const parent = node.parentElement?.closest('[data-glue-address]')
            if (parent) {
                record.owner ||= {address: parent.getAttribute('data-glue-address')!, path: null}
            }
            if (!node.hasAttribute('x-data')) node.setAttribute('x-data', '{}')
            addComponentScope(node, proxy)
        })
        return nodes
    }

    from(target: Element | string | null | undefined): GlueRecordProxy | null {
        const element = typeof target === 'string'
            ? (typeof document !== 'undefined' && target.trim() ? document.querySelector(target) : null)
            : target
        const root = element?.closest?.('[data-glue-address]')
        const record = root && this._registry.getRecord(root.getAttribute('data-glue-address')!)
        return record && !record.disposed ? record.proxy : null
    }

    _registerPublicEntry(entry: GlueObjectEntry): void {
        const policy = GluePolicy.fromSignedPolicyToken(entry.policy_token)
        const {name, namespace} = policy
        if (namespace === 'component') return
        if (!name) {
            throw new GlueProxyError('Cannot register a Glue proxy without policy.name.')
        }
        if (!namespace) {
            throw new GlueProxyError(`No Glue proxy class registered for namespace "${namespace}".`)
        }

        const key = name === namespace ? namespace : `${namespace}.${name}`
        this._publicAddresses.set(key, entry.address)
        if (name === namespace) {
            if (namespace in this && !this._directNamespaces.has(namespace)) {
                throw new GlueProxyError(`Cannot register direct Glue proxy "${namespace}" because that namespace is already registered.`)
            }
            this._directNamespaces.add(namespace)
            Object.defineProperty(this, namespace, {
                get: () => this._registry.getProxy(this._publicAddresses.get(key)!),
                enumerable: true,
                configurable: true,
            })
            return
        }

        if (this._directNamespaces.has(namespace)) {
            throw new GlueProxyError(`Cannot register named Glue proxy "${namespace}.${name}" because that namespace is already registered directly.`)
        }
        const namespaces = this as unknown as GlueNamespaces
        if (!(namespace in this)) namespaces[namespace] = {}
        Object.defineProperty(namespaces[namespace], name, {
            get: () => this._registry.getProxy(this._publicAddresses.get(key)!),
            enumerable: true,
            configurable: true,
        })
    }
}

export type {GlueClientOptions}
export default GlueClient
