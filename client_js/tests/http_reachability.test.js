import {afterEach, describe, expect, test} from "bun:test"
import "./setup"
import GlueClient from "../src/client"
import GlueConfig from "../src/config"
import {GlueNetworkError, GlueTimeoutError, isGlueTransportError} from "../src/errors"
import GlueHttp from "../src/http"

const originalFetch = globalThis.fetch

afterEach(() => {
    globalThis.fetch = originalFetch
})

describe('HTTP reachability on GlueHttp and GlueClient', () => {
    test('starts online and notifies listeners only on status transitions', () => {
        const config = new GlueConfig()
        const http = new GlueHttp(config)
        const events = []

        expect(http.status).toBe('online')
        expect(http.online).toBeTrue()
        expect(http.offline).toBeFalse()
        expect(http.lastError).toBeNull()

        const stop = http.onStatusChange(state => events.push(state))
        http.onStatusChange(() => {
            throw new Error('listener boom')
        })

        const err1 = new GlueNetworkError('drop 1')
        const err2 = new GlueNetworkError('drop 2')
        http.markOffline(err1)
        http.markOffline(err2)
        http.markOnline()
        http.markOnline()

        expect(events).toEqual([
            {status: 'offline', previousStatus: 'online', online: false, offline: true, lastError: err1},
            {status: 'online', previousStatus: 'offline', online: true, offline: false, lastError: null},
        ])
        expect(stop()).toBeTrue()
        expect(() => http.onStatusChange('nope')).toThrow(TypeError)
        expect(() => http.onStatusChange(null)).toThrow(TypeError)

        http.destroy()
    })

    test('Glue.$online and Glue.$offline mirror reachability and keep $offline true while checking', async () => {
        let releaseProbe
        const client = new GlueClient({
            config: {
                http: {
                    pingTarget: () => new Promise(resolve => {
                        releaseProbe = resolve
                    }),
                },
            },
        })

        try {
            expect(client.$online).toBeTrue()
            expect(client.$offline).toBeFalse()

            client.http.markOffline(new GlueNetworkError('down'))
            expect(client.$online).toBeFalse()
            expect(client.$offline).toBeTrue()

            const pendingPing = client.http.ping()
            expect(client.http.status).toBe('checking')
            expect(client.$online).toBeFalse()
            expect(client.$offline).toBeTrue()

            releaseProbe()
            expect(await pendingPing).toBeTrue()
            expect(client.http.status).toBe('online')
            expect(client.$online).toBeTrue()
            expect(client.$offline).toBeFalse()
        } finally {
            client.destroy()
        }
    })

    test('ping() uses default HEAD probe, custom URL GET probe, or custom function probe and deduplicates calls', async () => {
        const config = new GlueConfig()
        const http = new GlueHttp(config)
        const fetchCalls = []

        globalThis.fetch = async (url, options) => {
            fetchCalls.push({url, method: options.method})
            return new Response(null, {status: 405})
        }

        const transitions = []
        http.onStatusChange(state => transitions.push(state.status))
        http.markOffline(new Error('offline'))

        const [first, second] = await Promise.all([http.ping(), http.ping()])
        expect(first).toBeTrue()
        expect(second).toBeTrue()
        expect(fetchCalls).toEqual([{url: '/__dg__/callable_attribute/', method: 'HEAD'}])
        expect(transitions).toEqual(['offline', 'checking', 'online'])
        expect(http.online).toBeTrue()
        expect(http.offline).toBeFalse()

        // String probe uses GET and treats >= 500 as failure.
        fetchCalls.length = 0
        globalThis.fetch = async (url, options) => {
            fetchCalls.push({url, method: options.method})
            return new Response('down', {status: 503})
        }
        config.http.pingTarget = '/healthz/'
        expect(await http.ping()).toBeFalse()
        expect(fetchCalls).toEqual([{url: '/healthz/', method: 'GET'}])
        expect(http.status).toBe('offline')
        expect(http.lastError.status).toBe(503)

        // Function probe awaits custom async check.
        const customError = new Error('still down')
        config.http.pingTarget = async () => {
            throw customError
        }
        expect(await http.ping()).toBeFalse()
        expect(http.lastError).toBe(customError)

        config.http.pingTarget = async () => 'ok'
        expect(await http.ping()).toBeTrue()
        expect(http.status).toBe('online')

        http.destroy()
    })

    test('config.http.autoPing retries with exponential backoff, reacts to toggling, validates options, and cleans up on destroy()', async () => {
        let attempts = 0
        const config = new GlueConfig({
            http: {
                autoPing: true,
                pingIntervalSeconds: 0.01,
                maxPingIntervalSeconds: 0.025,
                pingTarget: async () => {
                    attempts += 1
                    if (attempts < 3) {
                        throw new Error(`fail ${attempts}`)
                    }
                },
            },
        })
        const http = new GlueHttp(config)

        http.markOffline(new Error('initial'))
        await new Promise(resolve => setTimeout(resolve, 120))

        expect(attempts).toBe(3)
        expect(http.status).toBe('online')

        // Toggling autoPing on while already offline schedules a ping.
        config.http.autoPing = false
        let toggledAttempted = false
        config.http.pingIntervalSeconds = 0.01
        config.http.pingTarget = async () => {
            toggledAttempted = true
        }
        http.markOffline(new Error('paused autoPing'))
        await new Promise(resolve => setTimeout(resolve, 30))
        expect(toggledAttempted).toBeFalse()

        config.http.autoPing = true
        await new Promise(resolve => setTimeout(resolve, 30))
        expect(toggledAttempted).toBeTrue()
        expect(http.status).toBe('online')

        // Validation on config.http pingTarget and intervals.
        expect(() => {
            config.http.pingTarget = 123
        }).toThrow(TypeError)
        expect(() => {
            config.http.pingIntervalSeconds = -1
        }).toThrow(RangeError)
        expect(() => {
            config.http.maxPingIntervalSeconds = Number.POSITIVE_INFINITY
        }).toThrow(RangeError)

        // destroy() cancels pending ping timers and window listeners.
        let laterProbe = false
        config.http.pingIntervalSeconds = 0.01
        config.http.pingTarget = async () => {
            laterProbe = true
        }
        http.markOffline(new Error('before destroy'))
        http.destroy()
        await new Promise(resolve => setTimeout(resolve, 40))
        expect(laterProbe).toBeFalse()
    })

    test('responds to window offline/online events and GlueHttp request outcomes', async () => {
        const config = new GlueConfig({
            http: {
                pingTarget: async () => {},
            },
        })
        const http = new GlueHttp(config)

        window.dispatchEvent(new Event('offline'))
        expect(http.status).toBe('offline')
        expect(http.offline).toBeTrue()
        expect(http.lastError).toBeInstanceOf(GlueNetworkError)

        window.dispatchEvent(new Event('online'))
        await new Promise(resolve => setTimeout(resolve, 10))
        expect(http.status).toBe('online')
        expect(http.online).toBeTrue()

        // 5xx marks offline, 4xx and 2xx mark online.
        globalThis.fetch = async () => new Response('bad gateway', {status: 502})
        await expect(http.sendRequest('/502')).rejects.toMatchObject({status: 502})
        expect(http.status).toBe('offline')

        globalThis.fetch = async () => new Response('not found', {status: 404})
        await expect(http.sendRequest('/404')).rejects.toMatchObject({status: 404})
        expect(http.status).toBe('online')

        http.destroy()
        window.dispatchEvent(new Event('offline'))
        expect(http.status).toBe('online')
    })

    test('default/URL ping probe applies beforeRequest hooks and wraps network and timeout failures', async () => {
        const config = new GlueConfig({
            http: {
                timeoutSeconds: 0.015,
                beforeRequest(req) {
                    req.headers['X-Probe'] = 'yes'
                },
            },
        })
        const http = new GlueHttp(config)
        const seenHeaders = []

        globalThis.fetch = async (_url, options) => {
            seenHeaders.push(options.headers)
            throw new TypeError('Failed to fetch')
        }
        try {
            expect(await http.ping()).toBeFalse()
            expect(seenHeaders).toEqual([{'X-Probe': 'yes'}])
            expect(http.lastError).toBeInstanceOf(GlueNetworkError)
            expect(isGlueTransportError(http.lastError)).toBeTrue()

            globalThis.fetch = (_url, options) => new Promise((_resolve, reject) => {
                options.signal.addEventListener('abort', () => {
                    reject(new DOMException('Probe aborted', 'AbortError'))
                })
            })
            expect(await http.ping()).toBeFalse()
            expect(http.lastError).toBeInstanceOf(GlueTimeoutError)
            expect(isGlueTransportError(http.lastError)).toBeTrue()
        } finally {
            http.destroy()
        }
    })

    test('onStatusChange carries previousStatus across checking and onReconnect fires only after an offline period', async () => {
        const config = new GlueConfig({
            http: {
                pingTarget: async () => {},
            },
        })
        const http = new GlueHttp(config)
        const transitions = []
        const reconnects = []

        http.onStatusChange(state => transitions.push(`${state.previousStatus}->${state.status}`))
        const stopReconnect = http.onReconnect(state => reconnects.push(state))

        // Online ping (online -> checking -> online) is NOT a reconnect.
        expect(await http.ping()).toBeTrue()
        expect(transitions).toEqual(['online->checking', 'checking->online'])
        expect(reconnects).toEqual([])

        // Offline recovery (offline -> checking -> online) IS a reconnect.
        const downError = new GlueNetworkError('down')
        http.markOffline(downError)
        expect(await http.ping()).toBeTrue()
        expect(transitions).toEqual([
            'online->checking',
            'checking->online',
            'online->offline',
            'offline->checking',
            'checking->online',
        ])
        expect(reconnects).toEqual([
            {status: 'online', previousStatus: 'checking', online: true, offline: false, lastError: null},
        ])

        // Direct markOffline -> markOnline triggers onReconnect with previousStatus: 'offline'.
        reconnects.length = 0
        http.markOffline(downError)
        http.markOnline()
        expect(reconnects).toEqual([
            {status: 'online', previousStatus: 'offline', online: true, offline: false, lastError: null},
        ])

        // Ping initiated while online that turns offline and later recovers still reconnects.
        reconnects.length = 0
        config.http.pingTarget = async () => {
            throw downError
        }
        expect(await http.ping()).toBeFalse()
        config.http.pingTarget = async () => {}
        expect(await http.ping()).toBeTrue()
        expect(reconnects).toHaveLength(1)

        expect(stopReconnect()).toBeTrue()
        http.markOffline(downError)
        http.markOnline()
        expect(reconnects).toHaveLength(1)

        expect(() => http.onReconnect(null)).toThrow(TypeError)
        expect(() => http.onReconnect('bad')).toThrow(TypeError)
        http.destroy()
    })
})
