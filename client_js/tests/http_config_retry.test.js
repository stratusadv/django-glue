import {afterEach, describe, expect, test} from "bun:test"
import "./setup"
import GlueConfig from "../src/config"
import {GlueHttpError, GlueNetworkError, GlueTimeoutError} from "../src/errors"
import GlueHttp from "../src/http"

const originalFetch = globalThis.fetch

afterEach(() => {
    globalThis.fetch = originalFetch
})

describe('GlueConfig.http and retry pipeline', () => {
    test('exposes defaults and keeps timeoutSeconds and csrfCookieName in sync with GlueConfig', () => {
        const config = new GlueConfig()
        expect(config.http.maxRetries).toBe(1)
        expect(config.http.timeoutSeconds).toBe(30)
        expect(config.http.csrfCookieName).toBe('csrftoken')

        config.http.timeoutSeconds = 12
        expect(config.requestTimeoutSeconds).toBe(12)
        config.requestTimeoutSeconds = 45
        expect(config.http.timeoutSeconds).toBe(45)

        config.http.csrfCookieName = 'custom_csrf'
        expect(config.csrfCookieName).toBe('custom_csrf')
        config.csrfCookieName = 'another_csrf'
        expect(config.http.csrfCookieName).toBe('another_csrf')

        const configured = new GlueConfig({
            http: {
                timeoutSeconds: 8,
                csrfCookieName: 'http_csrf',
                maxRetries: 3,
            },
        })
        expect(configured.requestTimeoutSeconds).toBe(8)
        expect(configured.csrfCookieName).toBe('http_csrf')
        expect(configured.http.maxRetries).toBe(3)
    })

    test('validates maxRetries and hook registrations', () => {
        const config = new GlueConfig()
        expect(() => {
            config.http.maxRetries = -1
        }).toThrow()
        expect(() => {
            config.http.maxRetries = 1.5
        }).toThrow()
        expect(() => {
            config.http.maxRetries = '2'
        }).toThrow()

        config.http.maxRetries = 0
        expect(config.http.maxRetries).toBe(0)

        expect(() => config.http.beforeRequest('bad')).toThrow(TypeError)
        expect(() => config.http.afterResponse(null)).toThrow(TypeError)
        expect(() => config.http.onRequestError(123)).toThrow(TypeError)
    })

    test('runs afterResponse hooks in order and allows replacing the Response', async () => {
        const order = []
        globalThis.fetch = async () => new Response(JSON.stringify({step: 0}), {
            status: 200,
            headers: {'Content-Type': 'application/json'},
        })

        const config = new GlueConfig({
            http: {
                afterResponse: [
                    async (response, request) => {
                        order.push(`first:${request.url}:${response.status}`)
                        return new Response(JSON.stringify({step: 1}), {
                            status: 200,
                            headers: {'Content-Type': 'application/json'},
                        })
                    },
                    async response => {
                        const data = await response.clone().json()
                        order.push(`second:${data.step}`)
                    },
                ],
            },
        })
        const http = new GlueHttp(config)

        const result = await http.sendRequest('/items/')
        expect(result.data).toEqual({step: 1})
        expect(order).toEqual(['first:/items/:200', 'second:1'])
    })

    test('retries via onRequestError hook up to maxRetries and refreshes request via beforeRequest', async () => {
        let token = 'expired'
        let callCount = 0
        const attemptsSeen = []

        globalThis.fetch = async (_url, options) => {
            callCount += 1
            if (options.headers.Authorization === 'Bearer expired') {
                return new Response(JSON.stringify({error: {message: 'Unauthorized', code: 'auth'}}), {status: 401})
            }
            return new Response(JSON.stringify({ok: true, callCount}), {
                status: 200,
                headers: {'Content-Type': 'application/json'},
            })
        }

        const config = new GlueConfig({
            http: {
                maxRetries: 2,
                beforeRequest: request => {
                    request.headers.Authorization = `Bearer ${token}`
                },
                onRequestError: async ({error, attempt, retry}) => {
                    attemptsSeen.push(attempt)
                    if (error instanceof GlueHttpError && error.status === 401) {
                        token = 'fresh'
                        return retry()
                    }
                },
            },
        })
        const http = new GlueHttp(config)

        const response = await http.postJson('/protected/', {hello: 'world'})
        expect(callCount).toBe(2)
        expect(attemptsSeen).toEqual([0])
        expect(response.data).toEqual({ok: true, callCount: 2})
    })

    test('stops retrying when maxRetries is exhausted and reports attempt numbers', async () => {
        let callCount = 0
        const seen = []
        globalThis.fetch = async () => {
            callCount += 1
            return new Response('server error', {status: 503})
        }

        const config = new GlueConfig({
            http: {
                maxRetries: 2,
                onRequestError: async ({error, attempt, retry}) => {
                    seen.push({attempt, status: error.status})
                    return retry()
                },
            },
        })
        const http = new GlueHttp(config)

        await expect(http.sendRequest('/flaky/')).rejects.toMatchObject({
            name: 'GlueHttpError',
            status: 503,
        })
        expect(callCount).toBe(3)
        expect(seen).toEqual([
            {attempt: 0, status: 503},
            {attempt: 1, status: 503},
            {attempt: 2, status: 503},
        ])
    })

    test('retries GlueNetworkError and GlueTimeoutError when an onRequestError hook calls retry()', async () => {
        let count = 0
        globalThis.fetch = async (_url, options) => {
            count += 1
            if (count === 1) {
                throw new TypeError('temporary drop')
            }
            if (count === 2) {
                return await new Promise((_resolve, reject) => {
                    options.signal.addEventListener('abort', () => {
                        reject(new DOMException('timed out', 'AbortError'))
                    })
                })
            }
            return new Response(JSON.stringify({recovered: true}), {
                status: 200,
                headers: {'Content-Type': 'application/json'},
            })
        }

        const errors = []
        const config = new GlueConfig({
            http: {
                timeoutSeconds: 0.01,
                maxRetries: 2,
                onRequestError: ({error, retry}) => {
                    errors.push(error)
                    return retry()
                },
            },
        })
        const http = new GlueHttp(config)

        const response = await http.sendRequest('/recover/')
        expect(errors[0]).toBeInstanceOf(GlueNetworkError)
        expect(errors[1]).toBeInstanceOf(GlueTimeoutError)
        expect(response.data).toEqual({recovered: true})
    })

    test('returns fallback response returned by an onRequestError hook and supports unsubscribe', async () => {
        globalThis.fetch = async () => new Response('fail', {status: 500})
        const config = new GlueConfig()
        const http = new GlueHttp(config)

        const stop = config.http.onRequestError(({error}) => ({
            ok: false,
            payload: '',
            httpResponse: new Response('{}', {status: error.status}),
            data: {fallback: true},
        }))

        const fallback = await http.sendRequest('/with-fallback/')
        expect(fallback.data).toEqual({fallback: true})

        expect(stop()).toBeTrue()
        await expect(http.sendRequest('/without-fallback/')).rejects.toBeInstanceOf(GlueHttpError)
    })

    test('does not retry ReadableStream bodies or caller-aborted requests', async () => {
        let calls = 0
        globalThis.fetch = async () => {
            calls += 1
            return new Response('unavailable', {status: 503})
        }
        const config = new GlueConfig({
            http: {
                maxRetries: 3,
                onRequestError: ({retry}) => retry(),
            },
        })
        const http = new GlueHttp(config)
        const stream = new ReadableStream({
            start(controller) {
                controller.enqueue(new TextEncoder().encode('chunk'))
                controller.close()
            },
        })

        await expect(http.sendRequest('/stream/', {method: 'POST', body: stream})).rejects.toMatchObject({
            status: 503,
        })
        expect(calls).toBe(1)

        calls = 0
        const caller = new AbortController()
        let hookCalled = false
        const abortConfig = new GlueConfig({
            http: {
                maxRetries: 3,
                onRequestError: ({retry}) => {
                    hookCalled = true
                    return retry()
                },
            },
        })
        const abortHttp = new GlueHttp(abortConfig)
        globalThis.fetch = async () => {
            calls += 1
            caller.abort()
            return new Response('unavailable', {status: 503})
        }

        await expect(abortHttp.sendRequest('/aborted-midflight/', {signal: caller.signal})).rejects.toMatchObject({
            status: 503,
        })
        expect(hookCalled).toBeTrue()
        expect(calls).toBe(1)
    })
})
