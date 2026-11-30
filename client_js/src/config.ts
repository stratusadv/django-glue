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

type GlueRequestConfigurer = (request: GlueRequestContext) => void | Promise<void>

type GlueConfigOptions = Partial<GlueClientContext['config']> & {
    urls?: Partial<GlueClientContext['urls']>
    configureRequest?: GlueRequestConfigurer | GlueRequestConfigurer[]
}

class GlueConfig {
    attributeUrlPath: string
    glueViewMediaType: string
    requestTimeoutSeconds: number
    csrfCookieName: string
    _requestConfigurers: Set<GlueRequestConfigurer>

    constructor(config: GlueConfigOptions = {}) {
        const urls = config.urls || {}
        this.attributeUrlPath = urls.callable_attribute || '/__dg__/callable_attribute/'
        this.glueViewMediaType = config.glueViewMediaType || 'application/vnd.django-glue.view+json'
        this.requestTimeoutSeconds = config.requestTimeoutSeconds || 30
        this.csrfCookieName = config.csrfCookieName || 'csrftoken'
        this._requestConfigurers = new Set()

        if (config.configureRequest) {
            const hooks = Array.isArray(config.configureRequest)
                ? config.configureRequest
                : [config.configureRequest]
            hooks.forEach(hook => this.configureRequest(hook))
        }
    }

    configureRequest(hook: GlueRequestConfigurer): () => boolean {
        if (typeof hook !== 'function') {
            throw new TypeError('Glue request configurer must be a function.')
        }
        this._requestConfigurers.add(hook)
        return () => this._requestConfigurers.delete(hook)
    }

    applyRequestConfigurers(request: GlueRequestContext): void | Promise<void> {
        const hooks = [...this._requestConfigurers]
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
}

export type {GlueConfigOptions, GlueRequestConfigurer, GlueRequestContext}
export default GlueConfig
