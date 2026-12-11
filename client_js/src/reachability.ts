import {reactive} from "./alpine"
import type GlueConfig from "./config"
import type {GlueRequestContext} from "./config"
import {GlueHttpError, GlueNetworkError, GlueTimeoutError, GlueTransportError} from "./errors"
import GlueSubscriberSet from "./subscribers"

type GlueHttpStatus = 'online' | 'offline' | 'checking'

interface GlueHttpStatusState {
    status: GlueHttpStatus
    previousStatus: GlueHttpStatus
    online: boolean
    offline: boolean
    lastError: unknown
}

type GlueHttpStatusListener = (state: GlueHttpStatusState) => void

class GlueHttpReachability {
    _config: GlueConfig
    _state: {
        status: GlueHttpStatus
        lastError: unknown
    }
    _listeners: GlueSubscriberSet<GlueHttpStatusState>
    _reconnectListeners: GlueSubscriberSet<GlueHttpStatusState>
    _wasOffline: boolean
    _pingTimer: ReturnType<typeof setTimeout> | null
    _pingAttempt: number
    _inFlightPing: Promise<boolean> | null
    _destroyed: boolean
    _unsubscribeAutoPing: () => boolean
    _onOffline: () => void
    _onOnline: () => void

    constructor(config: GlueConfig) {
        this._config = config
        this._state = reactive<{status: GlueHttpStatus; lastError: unknown}>({
            status: 'online',
            lastError: null,
        })
        this._listeners = new GlueSubscriberSet<GlueHttpStatusState>('http status listener')
        this._reconnectListeners = new GlueSubscriberSet<GlueHttpStatusState>('http reconnect listener')
        this._wasOffline = false
        this._pingTimer = null
        this._pingAttempt = 0
        this._inFlightPing = null
        this._destroyed = false

        this._unsubscribeAutoPing = config.http._onAutoPingChange(enabled => {
            if (!enabled) {
                this._clearPingTimer()
            } else if (!this._destroyed && this._state.status === 'offline' && !this._inFlightPing) {
                this._schedulePing()
            }
        })

        this._onOffline = () => {
            this.markOffline(new GlueNetworkError('Browser is offline.'))
        }
        this._onOnline = () => {
            if (!this._destroyed && this._state.status !== 'online') {
                void this.ping()
            }
        }

        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
            window.addEventListener('offline', this._onOffline)
            window.addEventListener('online', this._onOnline)
        }
    }

    get status(): GlueHttpStatus {
        return this._state.status
    }

    get online(): boolean {
        return this._state.status === 'online'
    }

    get offline(): boolean {
        return !this.online
    }

    get lastError(): unknown {
        return this._state.lastError
    }

    onStatusChange(listener: GlueHttpStatusListener): () => boolean {
        if (listener === null || typeof listener !== 'function') {
            throw new TypeError('Glue http status listener must be a function.')
        }
        return this._listeners.subscribe(listener)
    }

    onReconnect(listener: GlueHttpStatusListener): () => boolean {
        if (listener === null || typeof listener !== 'function') {
            throw new TypeError('Glue http reconnect listener must be a function.')
        }
        return this._reconnectListeners.subscribe(listener)
    }

    markOnline(): void {
        const previousStatus = this._state.status
        const reconnected = this._wasOffline
        this._wasOffline = false
        this._clearPingTimer()
        this._pingAttempt = 0
        this._state.status = 'online'
        this._state.lastError = null
        if (previousStatus !== 'online') {
            const state = this._buildState(previousStatus)
            this._listeners.emit(state)
            if (reconnected) {
                this._reconnectListeners.emit(state)
            }
        }
    }

    markOffline(error: unknown = null): void {
        const previousStatus = this._state.status
        this._wasOffline = true
        this._state.status = 'offline'
        this._state.lastError = error === undefined ? null : error
        if (this._config.http.autoPing && !this._destroyed) {
            this._schedulePing()
        }
        if (previousStatus !== 'offline') {
            this._listeners.emit(this._buildState(previousStatus))
        }
    }

    async ping(): Promise<boolean> {
        if (this._inFlightPing) {
            return await this._inFlightPing
        }

        this._clearPingTimer()
        const previousStatus = this._state.status
        this._state.status = 'checking'
        if (previousStatus !== 'checking') {
            this._listeners.emit(this._buildState(previousStatus))
        }

        this._inFlightPing = (async () => {
            try {
                const pingTarget = this._config.http.pingTarget
                if (typeof pingTarget === 'function') {
                    await pingTarget()
                } else {
                    await this._runUrlProbe()
                }
                this.markOnline()
                return true
            } catch (error) {
                this.markOffline(error)
                return false
            } finally {
                this._inFlightPing = null
            }
        })()

        return await this._inFlightPing
    }

    async _runUrlProbe(): Promise<void> {
        const pingTarget = this._config.http.pingTarget
        const controller = new AbortController()
        const request: GlueRequestContext = {
            url: typeof pingTarget === 'string' ? pingTarget : this._config.attributeUrlPath,
            method: typeof pingTarget === 'string' ? 'GET' : 'HEAD',
            headers: {},
            body: undefined,
            timeoutSeconds: this._config.requestTimeoutSeconds,
            signal: controller.signal,
        }
        const configured = this._config.http.applyBeforeRequest(request)
        if (configured) {
            await configured
        }
        const headers: Record<string, string> = {}
        for (const [key, value] of Object.entries(request.headers || {})) {
            if (value !== null && value !== undefined) {
                headers[key] = value
            }
        }

        let timedOut = false
        const timeoutId = setTimeout(() => {
            timedOut = true
            controller.abort()
        }, request.timeoutSeconds * 1000)

        try {
            const init: RequestInit = {
                method: request.method,
                headers,
                signal: controller.signal,
            }
            if (request.credentials !== undefined) {
                init.credentials = request.credentials
            }
            const response = await fetch(request.url, init)
            if (response.status >= 500) {
                throw new GlueHttpError({
                    message: `Reachability probe failed with status ${response.status}.`,
                    status: response.status,
                })
            }
        } catch (error) {
            if (error instanceof GlueHttpError || error instanceof GlueTransportError) {
                throw error
            }
            if (timedOut) {
                throw new GlueTimeoutError(
                    `Reachability probe to ${request.url} timed out after ${request.timeoutSeconds}s.`,
                    request.timeoutSeconds,
                    {cause: error},
                )
            }
            throw new GlueNetworkError(
                error instanceof Error ? error.message : 'Reachability probe failed.',
                {cause: error},
            )
        } finally {
            clearTimeout(timeoutId)
        }
    }

    destroy(): void {
        this._destroyed = true
        this._clearPingTimer()
        this._unsubscribeAutoPing()
        if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
            window.removeEventListener('offline', this._onOffline)
            window.removeEventListener('online', this._onOnline)
        }
    }

    _schedulePing(): void {
        if (this._pingTimer !== null || this._destroyed || !this._config.http.autoPing) {
            return
        }
        const delay = Math.min(
            this._config.http.pingIntervalSeconds * (2 ** this._pingAttempt),
            this._config.http.maxPingIntervalSeconds,
        ) * 1000
        this._pingAttempt += 1
        this._pingTimer = setTimeout(() => {
            this._pingTimer = null
            if (!this._destroyed) {
                void this.ping()
            }
        }, delay)
    }

    _clearPingTimer(): void {
        if (this._pingTimer !== null) {
            clearTimeout(this._pingTimer)
            this._pingTimer = null
        }
    }

    _buildState(previousStatus: GlueHttpStatus): GlueHttpStatusState {
        return {
            status: this._state.status,
            previousStatus,
            online: this.online,
            offline: this.offline,
            lastError: this._state.lastError,
        }
    }
}

export type {
    GlueHttpStatus,
    GlueHttpStatusListener,
    GlueHttpStatusState,
}
export {GlueHttpReachability}
export default GlueHttpReachability
