import type GlueClient from "./client"
import {GlueAddressError} from "./errors"
import {resolveIncludeChanges} from "./proxies/base"
import type BaseGlueProxy from "./proxies/base"

interface GlueBasePollOptions {
    includeChanges?: boolean
    /** @deprecated Use `includeChanges` instead. */
    submit?: boolean
    when?: () => boolean
    pauseWhenHidden?: boolean
    pauseWhenOffline?: boolean
    silent?: boolean
    immediate?: boolean
    backoff?: boolean
    maxIntervalMs?: number
    jitter?: number
    onError?: (error: unknown) => void
}

interface GluePollOptions extends GlueBasePollOptions {
    attribute?: string | null
    kwargs?: Record<string, unknown> | (() => Record<string, unknown>)
    // Internal hook used by `x-glue-poll` expressions.
    run?: (context: {silent: boolean}) => unknown | Promise<unknown>
}

type GlueClientPollOptions = GlueBasePollOptions
type GlueClientPollCallback = (context: {silent: boolean}) => unknown | Promise<unknown>
type GlueClientPollTarget = GlueClientPollCallback | Iterable<BaseGlueProxy | null | undefined>

interface ManagedPoller {
    stop: () => void
    syncPauseState: () => boolean
    runCatchUp: () => Promise<void>
}

interface ManagedPollerConfig {
    client: GlueClient | null | undefined
    intervalMs: number
    options?: GlueBasePollOptions
    execute: (context: {includeChanges: boolean; silent: boolean}) => Promise<void>
    isDisposed?: () => boolean
    isDisposedError?: (error: unknown) => boolean
    onStop?: (stop: () => void) => void
    onStart?: (stop: () => void) => void
}

// Coordinates active pollers across one GlueClient so visibility/reconnect
// catch-up ticks fire together in a single Glue.batch() rather than racing.
class GluePollCoordinator {
    _client: GlueClient
    _pollers: Set<ManagedPoller>
    _removeVisibilityListener: (() => void) | null
    _unsubscribeStatus: (() => boolean) | null
    _destroyed: boolean

    constructor(client: GlueClient) {
        this._client = client
        this._pollers = new Set()
        this._removeVisibilityListener = null
        this._unsubscribeStatus = null
        this._destroyed = false
    }

    register(poller: ManagedPoller): void {
        if (this._destroyed) {
            poller.stop()
            return
        }
        this._pollers.add(poller)
        this._ensureListeners()
    }

    unregister(poller: ManagedPoller): void {
        this._pollers.delete(poller)
        if (this._pollers.size === 0) {
            this._detachListeners()
        }
    }

    destroy(): void {
        this._destroyed = true
        ;[...this._pollers].forEach(poller => poller.stop())
        this._pollers.clear()
        this._detachListeners()
    }

    _ensureListeners(): void {
        if (
            this._removeVisibilityListener === null
            && typeof document !== 'undefined'
            && typeof document.addEventListener === 'function'
        ) {
            const onVisibilityChange = () => this._syncPollers()
            document.addEventListener('visibilitychange', onVisibilityChange)
            this._removeVisibilityListener = () => {
                document.removeEventListener('visibilitychange', onVisibilityChange)
            }
        }
        if (this._unsubscribeStatus === null && this._client.http) {
            this._unsubscribeStatus = this._client.http.onStatusChange(() => this._syncPollers())
        }
    }

    _detachListeners(): void {
        this._removeVisibilityListener?.()
        this._removeVisibilityListener = null
        this._unsubscribeStatus?.()
        this._unsubscribeStatus = null
    }

    _syncPollers(): void {
        if (this._destroyed || this._pollers.size === 0) return
        const toResume: ManagedPoller[] = []
        this._pollers.forEach(poller => {
            if (poller.syncPauseState()) {
                toResume.push(poller)
            }
        })
        if (toResume.length === 1) {
            void toResume[0].runCatchUp()
        } else if (toResume.length > 1) {
            void this._client.batch(() => Promise.all(toResume.map(poller => poller.runCatchUp())))
        }
    }
}

function validatePollOptions(intervalMs: number, maxIntervalMs: number, jitter: number): void {
    if (typeof intervalMs !== 'number' || !Number.isFinite(intervalMs) || intervalMs <= 0) {
        throw new RangeError('Glue $poll intervalMs must be a positive finite number.')
    }
    if (typeof maxIntervalMs !== 'number' || !Number.isFinite(maxIntervalMs) || maxIntervalMs < intervalMs) {
        throw new RangeError('Glue $poll maxIntervalMs must be a finite number >= intervalMs.')
    }
    if (typeof jitter !== 'number' || !Number.isFinite(jitter) || jitter < 0 || jitter > 1) {
        throw new RangeError('Glue $poll jitter must be a finite number between 0 and 1.')
    }
}

function computeNextDelay(
    intervalMs: number,
    consecutiveFailures: number,
    backoff: boolean,
    maxIntervalMs: number,
    jitter: number,
): number {
    const baseDelay = backoff && consecutiveFailures > 0
        ? Math.min(intervalMs * (2 ** consecutiveFailures), maxIntervalMs)
        : intervalMs
    if (jitter === 0) return baseDelay
    const spread = baseDelay * jitter
    const offset = (Math.random() * 2 - 1) * spread
    return Math.max(0, Math.round(baseDelay + offset))
}

function isHiddenPauseActive(pauseWhenHidden: boolean): boolean {
    return pauseWhenHidden
        && typeof document !== 'undefined'
        && document.visibilityState === 'hidden'
}

function isOfflinePauseActive(pauseWhenOffline: boolean, client: GlueClient | null | undefined): boolean {
    return pauseWhenOffline
        && Boolean(client?.http)
        && client!.http.offline
}

function createManagedPoller({
    client,
    intervalMs,
    options = {},
    execute,
    isDisposed = () => false,
    isDisposedError = () => false,
    onStop,
    onStart,
}: ManagedPollerConfig): () => void {
    const {
        when,
        pauseWhenHidden = true,
        pauseWhenOffline = true,
        silent = true,
        immediate = false,
        backoff = false,
        maxIntervalMs = Math.max(intervalMs * 8, 60_000),
        jitter = 0,
        onError,
    } = options
    const includeChanges = resolveIncludeChanges(options, false)

    validatePollOptions(intervalMs, maxIntervalMs, jitter)

    if (isDisposed()) {
        return () => {}
    }

    let stopped = false
    let inFlight = false
    let pendingCatchUp = false
    let consecutiveFailures = 0
    let timer: ReturnType<typeof setTimeout> | null = null
    let removeStandaloneVisibility: (() => void) | null = null
    let unsubscribeStandaloneStatus: (() => boolean) | null = null

    const clearTimer = () => {
        if (timer !== null) {
            clearTimeout(timer)
            timer = null
        }
    }

    const isPaused = () => isHiddenPauseActive(pauseWhenHidden) || isOfflinePauseActive(pauseWhenOffline, client)

    const stop = () => {
        if (stopped) return
        stopped = true
        clearTimer()
        client?._pollCoordinator?.unregister(managed)
        removeStandaloneVisibility?.()
        removeStandaloneVisibility = null
        unsubscribeStandaloneStatus?.()
        unsubscribeStandaloneStatus = null
        onStop?.(stop)
    }

    const scheduleNext = () => {
        if (stopped) return
        clearTimer()
        if (isPaused()) {
            pendingCatchUp = true
            return
        }
        const delay = computeNextDelay(intervalMs, consecutiveFailures, backoff, maxIntervalMs, jitter)
        timer = setTimeout(() => {
            timer = null
            void tick()
        }, delay)
    }

    const tick = async () => {
        if (stopped || inFlight) return
        if (isDisposed()) {
            stop()
            return
        }
        if (isPaused()) {
            pendingCatchUp = true
            clearTimer()
            return
        }
        if (when) {
            let shouldRun = false
            try {
                shouldRun = Boolean(when())
            } catch (error) {
                consecutiveFailures += 1
                try {
                    onError?.(error)
                } catch {
                    // Keep poller resilient to user onError handler throws.
                }
                scheduleNext()
                return
            }
            if (!shouldRun) {
                scheduleNext()
                return
            }
        }

        inFlight = true
        try {
            await execute({includeChanges, silent})
            consecutiveFailures = 0
        } catch (error) {
            if (isDisposedError(error) || isDisposed()) {
                stop()
                return
            }
            consecutiveFailures += 1
            try {
                onError?.(error)
            } catch {
                // Keep poller resilient to user onError handler throws.
            }
        } finally {
            inFlight = false
            if (!stopped) {
                if (isDisposed()) {
                    stop()
                } else {
                    scheduleNext()
                }
            }
        }
    }

    const syncPauseState = (): boolean => {
        if (stopped) return false
        if (isPaused()) {
            pendingCatchUp = true
            clearTimer()
            return false
        }
        if (!inFlight && (pendingCatchUp || timer === null)) {
            pendingCatchUp = false
            return true
        }
        return false
    }

    const managed: ManagedPoller = {
        stop,
        syncPauseState,
        runCatchUp: tick,
    }

    onStart?.(stop)

    if (client?._pollCoordinator) {
        client._pollCoordinator.register(managed)
    } else {
        const maybeResumeOrPause = () => {
            if (syncPauseState()) {
                void tick()
            }
        }
        if (pauseWhenHidden && typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
            document.addEventListener('visibilitychange', maybeResumeOrPause)
            removeStandaloneVisibility = () => document.removeEventListener('visibilitychange', maybeResumeOrPause)
        }
        if (pauseWhenOffline && client?.http) {
            unsubscribeStandaloneStatus = client.http.onStatusChange(() => maybeResumeOrPause())
        }
    }

    if (immediate) {
        if (isPaused()) {
            pendingCatchUp = true
        } else {
            void tick()
        }
    } else {
        scheduleNext()
    }

    return stop
}

function createPoller(proxy: BaseGlueProxy, intervalMs: number, options: GluePollOptions = {}): () => void {
    const {
        attribute = null,
        kwargs = {},
        run,
    } = options

    return createManagedPoller({
        client: proxy._client,
        intervalMs,
        options,
        isDisposed: () => proxy._record.disposed,
        isDisposedError: (error: unknown) => (
            proxy._record.disposed
            || (error instanceof GlueAddressError && error.code === 'disposed')
        ),
        onStart: stop => proxy._pollers.add(stop),
        onStop: stop => proxy._pollers.delete(stop),
        execute: async ({includeChanges, silent}) => {
            if (run) {
                await run({silent})
                return
            }
            if (attribute === null) {
                await proxy.$refresh({includeChanges, silent})
                return
            }
            const resolvedKwargs = typeof kwargs === 'function' ? kwargs() : kwargs
            await proxy._callAttribute(attribute, resolvedKwargs, {includeChanges, silent})
        },
    })
}

function createClientPoller(
    client: GlueClient,
    intervalMs: number,
    target: GlueClientPollTarget,
    options: GlueClientPollOptions = {},
): () => void {
    if (typeof target === 'function') {
        return createManagedPoller({
            client,
            intervalMs,
            options,
            execute: async ({silent}) => {
                const outcome = silent
                    ? client._runSilently(() => target({silent}))
                    : target({silent})
                await outcome
            },
        })
    }

    if (target !== null && typeof target === 'object' && Symbol.iterator in target) {
        const staticTargets = [...target]
        for (const item of staticTargets) {
            if (item != null && typeof item.$refresh !== 'function') {
                throw new TypeError('Glue.poll proxy targets must be Glue proxies or nullish values.')
            }
        }
        const hadTargets = staticTargets.some(Boolean)
        return createManagedPoller({
            client,
            intervalMs,
            options,
            isDisposed: () => hadTargets && staticTargets.every(proxy => !proxy || proxy._record.disposed),
            execute: async ({includeChanges, silent}) => {
                const active = staticTargets.filter(
                    (proxy): proxy is BaseGlueProxy => Boolean(proxy && !proxy._record.disposed),
                )
                if (!active.length) return
                await client.refreshAll(active, {includeChanges, silent})
            },
        })
    }

    throw new TypeError('Glue.poll target must be a function or an iterable of Glue proxies.')
}

export type {
    GlueBasePollOptions,
    GlueClientPollCallback,
    GlueClientPollOptions,
    GlueClientPollTarget,
    GluePollOptions,
}
export {GluePollCoordinator, createClientPoller, createPoller}
