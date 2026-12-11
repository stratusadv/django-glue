import type {GlueClientContext} from "./wire"

interface GlueRequestContext {
    url: string
    method: string
    headers: Record<string, string>
    body: BodyInit | null | undefined
    credentials?: RequestCredentials
    timeoutSeconds: number
    readonly signal: AbortSignal
}

interface GlueHttpResponseLike<TData = unknown> {
    ok: boolean
    payload: string
    httpResponse: Response
    data: TData | null
}

type GlueBeforeRequestHook = (request: GlueRequestContext) => void | Promise<void>
type GlueRequestConfigurer = GlueBeforeRequestHook
type GlueAfterResponseHook = (response: Response, request: GlueRequestContext) => void | Response | Promise<void | Response>

interface GlueHttpErrorContext<TData = unknown> {
    error: unknown
    request: GlueRequestContext
    attempt: number
    retry: () => Promise<GlueHttpResponseLike<TData>>
}

type GlueHttpErrorHook = (context: GlueHttpErrorContext) => unknown
type GlueHttpPingTarget = string | (() => Promise<unknown>) | null

interface GlueHttpConfigOptions {
    timeoutSeconds?: number
    csrfCookieName?: string
    maxRetries?: number
    pingTarget?: GlueHttpPingTarget
    autoPing?: boolean
    pingIntervalSeconds?: number
    maxPingIntervalSeconds?: number
    beforeRequest?: GlueBeforeRequestHook | GlueBeforeRequestHook[]
    afterResponse?: GlueAfterResponseHook | GlueAfterResponseHook[]
    onRequestError?: GlueHttpErrorHook | GlueHttpErrorHook[]
}

type GlueConfigOptions = Partial<GlueClientContext['config']> & {
    urls?: Partial<GlueClientContext['urls']>
    configureRequest?: GlueRequestConfigurer | GlueRequestConfigurer[]
    http?: GlueHttpConfigOptions
}

function toArray<T>(value: T | T[] | undefined): T[] {
    if (value === undefined) return []
    return Array.isArray(value) ? value : [value]
}

class GlueHttpConfig {
    _parent: GlueConfig
    _maxRetries: number
    _pingTarget: GlueHttpPingTarget
    _autoPing: boolean
    _pingIntervalSeconds: number
    _maxPingIntervalSeconds: number
    _autoPingListeners: Set<(enabled: boolean) => void>
    _beforeRequestHooks: Set<GlueBeforeRequestHook>
    _afterResponseHooks: Set<GlueAfterResponseHook>
    _errorHooks: Set<GlueHttpErrorHook>

    constructor(parent: GlueConfig, options: GlueHttpConfigOptions = {}) {
        this._parent = parent
        this._maxRetries = 1
        this._pingTarget = null
        this._autoPing = false
        this._pingIntervalSeconds = 2
        this._maxPingIntervalSeconds = 30
        this._autoPingListeners = new Set()
        this._beforeRequestHooks = new Set()
        this._afterResponseHooks = new Set()
        this._errorHooks = new Set()

        if (options.timeoutSeconds !== undefined) {
            this.timeoutSeconds = options.timeoutSeconds
        }
        if (options.csrfCookieName !== undefined) {
            this.csrfCookieName = options.csrfCookieName
        }
        if (options.maxRetries !== undefined) {
            this.maxRetries = options.maxRetries
        }
        if (options.pingTarget !== undefined) {
            this.pingTarget = options.pingTarget
        }
        if (options.autoPing !== undefined) {
            this.autoPing = options.autoPing
        }
        if (options.pingIntervalSeconds !== undefined) {
            this.pingIntervalSeconds = options.pingIntervalSeconds
        }
        if (options.maxPingIntervalSeconds !== undefined) {
            this.maxPingIntervalSeconds = options.maxPingIntervalSeconds
        }
        toArray(options.beforeRequest).forEach(hook => this.beforeRequest(hook))
        toArray(options.afterResponse).forEach(hook => this.afterResponse(hook))
        toArray(options.onRequestError).forEach(hook => this.onRequestError(hook))
    }

    get timeoutSeconds(): number {
        return this._parent.requestTimeoutSeconds
    }

    set timeoutSeconds(value: number) {
        this._parent.requestTimeoutSeconds = value
    }

    get csrfCookieName(): string {
        return this._parent.csrfCookieName
    }

    set csrfCookieName(value: string) {
        this._parent.csrfCookieName = value
    }

    get maxRetries(): number {
        return this._maxRetries
    }

    set maxRetries(value: number) {
        if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
            throw new RangeError('Glue http.maxRetries must be a non-negative integer.')
        }
        this._maxRetries = value
    }

    get pingTarget(): GlueHttpPingTarget {
        return this._pingTarget
    }

    set pingTarget(value: GlueHttpPingTarget) {
        if (value !== null && typeof value !== 'string' && typeof value !== 'function') {
            throw new TypeError('Glue http.pingTarget must be a URL string, function, or null.')
        }
        this._pingTarget = value
    }

    get autoPing(): boolean {
        return this._autoPing
    }

    set autoPing(value: boolean) {
        this._autoPing = Boolean(value)
        for (const listener of [...this._autoPingListeners]) {
            listener(this._autoPing)
        }
    }

    get pingIntervalSeconds(): number {
        return this._pingIntervalSeconds
    }

    set pingIntervalSeconds(value: number) {
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
            throw new RangeError('Glue http.pingIntervalSeconds must be a non-negative finite number.')
        }
        this._pingIntervalSeconds = value
    }

    get maxPingIntervalSeconds(): number {
        return this._maxPingIntervalSeconds
    }

    set maxPingIntervalSeconds(value: number) {
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
            throw new RangeError('Glue http.maxPingIntervalSeconds must be a non-negative finite number.')
        }
        this._maxPingIntervalSeconds = value
    }

    _onAutoPingChange(listener: (enabled: boolean) => void): () => boolean {
        this._autoPingListeners.add(listener)
        return () => this._autoPingListeners.delete(listener)
    }

    beforeRequest(hook: GlueBeforeRequestHook): () => boolean {
        if (typeof hook !== 'function') {
            throw new TypeError('Glue beforeRequest hook must be a function.')
        }
        this._beforeRequestHooks.add(hook)
        return () => this._beforeRequestHooks.delete(hook)
    }

    afterResponse(hook: GlueAfterResponseHook): () => boolean {
        if (typeof hook !== 'function') {
            throw new TypeError('Glue afterResponse hook must be a function.')
        }
        this._afterResponseHooks.add(hook)
        return () => this._afterResponseHooks.delete(hook)
    }

    onRequestError(hook: GlueHttpErrorHook): () => boolean {
        if (typeof hook !== 'function') {
            throw new TypeError('Glue onRequestError hook must be a function.')
        }
        this._errorHooks.add(hook)
        return () => this._errorHooks.delete(hook)
    }

    applyBeforeRequest(request: GlueRequestContext): void | Promise<void> {
        const hooks = [...this._beforeRequestHooks]
        for (let index = 0; index < hooks.length; index++) {
            const result = hooks[index](request)
            if (result && typeof (result as PromiseLike<void>).then === 'function') {
                return (async () => {
                    await result
                    for (let next = index + 1; next < hooks.length; next++) {
                        await hooks[next](request)
                    }
                })()
            }
        }
    }

    async applyAfterResponse(response: Response, request: GlueRequestContext): Promise<Response> {
        let current = response
        for (const hook of [...this._afterResponseHooks]) {
            const next = await hook(current, request)
            if (next instanceof Response) {
                current = next
            }
        }
        return current
    }

    getErrorHooks(): GlueHttpErrorHook[] {
        return [...this._errorHooks]
    }
}

class GlueConfig {
    attributeUrlPath: string
    glueViewMediaType: string
    requestTimeoutSeconds: number
    csrfCookieName: string
    http: GlueHttpConfig

    constructor(config: GlueConfigOptions = {}) {
        const urls = config.urls || {}
        this.attributeUrlPath = urls.callable_attribute || '/__dg__/callable_attribute/'
        this.glueViewMediaType = config.glueViewMediaType || 'application/vnd.django-glue.view+json'
        this.requestTimeoutSeconds = config.requestTimeoutSeconds ?? 30
        this.csrfCookieName = config.csrfCookieName || 'csrftoken'
        this.http = new GlueHttpConfig(this, config.http)

        if (config.configureRequest) {
            toArray(config.configureRequest).forEach(hook => this.configureRequest(hook))
        }
    }

    /** @deprecated Use `config.http.beforeRequest(hook)` instead. */
    configureRequest(hook: GlueRequestConfigurer): () => boolean {
        return this.http.beforeRequest(hook)
    }

    /** @deprecated Use `config.http.applyBeforeRequest(request)` instead. */
    applyRequestConfigurers(request: GlueRequestContext): void | Promise<void> {
        return this.http.applyBeforeRequest(request)
    }
}

export type {
    GlueAfterResponseHook,
    GlueBeforeRequestHook,
    GlueConfigOptions,
    GlueHttpConfigOptions,
    GlueHttpErrorContext,
    GlueHttpErrorHook,
    GlueHttpPingTarget,
    GlueHttpResponseLike,
    GlueRequestConfigurer,
    GlueRequestContext,
}
export {GlueHttpConfig}
export default GlueConfig
