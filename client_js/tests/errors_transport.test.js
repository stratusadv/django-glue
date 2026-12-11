import {afterEach, describe, expect, test} from "bun:test"
import "./setup"
import GlueConfig from "../src/config"
import {
    GlueAddressError,
    GlueHttpError,
    GlueNetworkError,
    GlueProxyError,
    GlueTimeoutError,
    GlueTransportError,
    isGlueTransportError,
} from "../src/errors"
import GlueHttp from "../src/http"

const originalFetch = globalThis.fetch

afterEach(() => {
    globalThis.fetch = originalFetch
})

describe('Structured transport errors', () => {
    test('GlueTransportError, GlueNetworkError, and GlueTimeoutError preserve hierarchy and metadata', () => {
        const cause = new TypeError('socket hang up')
        const transport = new GlueTransportError('transport failed', {cause})
        const network = new GlueNetworkError('network failed', {cause})
        const timeout = new GlueTimeoutError('timed out', 12, {cause})

        expect(transport).toBeInstanceOf(Error)
        expect(transport).toBeInstanceOf(GlueTransportError)
        expect(transport.name).toBe('GlueTransportError')
        expect(transport.isTransportError).toBeTrue()
        expect(transport.cause).toBe(cause)

        expect(network).toBeInstanceOf(GlueTransportError)
        expect(network).toBeInstanceOf(GlueNetworkError)
        expect(network.name).toBe('GlueNetworkError')
        expect(network.isTransportError).toBeTrue()
        expect(network.cause).toBe(cause)

        expect(timeout).toBeInstanceOf(GlueTransportError)
        expect(timeout).toBeInstanceOf(GlueTimeoutError)
        expect(timeout.name).toBe('GlueTimeoutError')
        expect(timeout.isTransportError).toBeTrue()
        expect(timeout.timeoutSeconds).toBe(12)
        expect(timeout.cause).toBe(cause)

        const noCause = new GlueTransportError('plain')
        expect(noCause.cause).toBeUndefined()
    })

    test('isGlueTransportError identifies transport errors and 5xx GlueHttpErrors only', () => {
        expect(isGlueTransportError(new GlueTransportError('t'))).toBeTrue()
        expect(isGlueTransportError(new GlueNetworkError('n'))).toBeTrue()
        expect(isGlueTransportError(new GlueTimeoutError('to', 5))).toBeTrue()
        expect(isGlueTransportError(new GlueHttpError({message: 'err', status: 500}))).toBeTrue()
        expect(isGlueTransportError(new GlueHttpError({message: 'bad gw', status: 502}))).toBeTrue()
        expect(isGlueTransportError(new GlueHttpError({message: 'unavail', status: 503}))).toBeTrue()

        expect(isGlueTransportError(new GlueHttpError({message: 'bad req', status: 400}))).toBeFalse()
        expect(isGlueTransportError(new GlueHttpError({message: 'forbidden', status: 403}))).toBeFalse()
        expect(isGlueTransportError(new GlueHttpError({message: 'not found', status: 404}))).toBeFalse()
        expect(isGlueTransportError(new GlueProxyError('proxy'))).toBeFalse()
        expect(isGlueTransportError(new GlueAddressError('stale', 'stale', 'a#1'))).toBeFalse()
        expect(isGlueTransportError(new Error('generic'))).toBeFalse()
        expect(isGlueTransportError({isTransportError: true})).toBeFalse()
        expect(isGlueTransportError(null)).toBeFalse()
        expect(isGlueTransportError(undefined)).toBeFalse()
    })

    test('wraps fetch failures as GlueNetworkError and marks http offline', async () => {
        const rootCause = new TypeError('Failed to fetch')
        globalThis.fetch = async () => {
            throw rootCause
        }
        const config = new GlueConfig()
        const http = new GlueHttp(config)

        try {
            await http.sendRequest('/unreachable')
            expect.unreachable()
        } catch (error) {
            expect(error).toBeInstanceOf(GlueNetworkError)
            expect(error).toBeInstanceOf(GlueTransportError)
            expect(error.cause).toBe(rootCause)
            expect(http.status).toBe('offline')
            expect(http.offline).toBeTrue()
            expect(http.lastError).toBe(error)
        } finally {
            http.destroy()
        }
    })

    test('wraps request timeouts as GlueTimeoutError and marks http offline', async () => {
        globalThis.fetch = (_url, options) => new Promise((_resolve, reject) => {
            options.signal.addEventListener('abort', () => {
                reject(new DOMException('The operation was aborted due to timeout', 'AbortError'))
            })
        })
        const config = new GlueConfig({requestTimeoutSeconds: 0.015})
        const http = new GlueHttp(config)

        try {
            await http.sendRequest('/slow')
            expect.unreachable()
        } catch (error) {
            expect(error).toBeInstanceOf(GlueTimeoutError)
            expect(error).toBeInstanceOf(GlueTransportError)
            expect(error.timeoutSeconds).toBe(0.015)
            expect(http.status).toBe('offline')
            expect(http.lastError).toBe(error)
        } finally {
            http.destroy()
        }
    })

    test('rethrows caller-initiated aborts raw without wrapping or going offline', async () => {
        globalThis.fetch = (_url, options) => new Promise((_resolve, reject) => {
            options.signal.addEventListener('abort', () => {
                reject(new DOMException('Caller aborted', 'AbortError'))
            })
        })
        const config = new GlueConfig({requestTimeoutSeconds: 10})
        const http = new GlueHttp(config)
        const caller = new AbortController()

        try {
            const pending = http.sendRequest('/cancelled', {signal: caller.signal})
            caller.abort()
            await expect(pending).rejects.toMatchObject({name: 'AbortError'})
            expect(http.status).toBe('online')
            expect(http.lastError).toBeNull()
        } finally {
            http.destroy()
        }
    })

    test('wraps timeout while reading response body or blob as GlueTimeoutError', async () => {
        globalThis.fetch = async () => ({
            ok: true,
            status: 200,
            headers: new Headers({'Content-Type': 'application/json'}),
            clone() {
                return {
                    text: () => new Promise((_resolve, reject) => {
                        setTimeout(() => reject(new DOMException('Body read aborted', 'AbortError')), 25)
                    }),
                }
            },
            blob: () => new Promise((_resolve, reject) => {
                setTimeout(() => reject(new DOMException('Blob aborted', 'AbortError')), 25)
            }),
            json: async () => ({}),
        })
        const config = new GlueConfig({requestTimeoutSeconds: 0.01})
        const http = new GlueHttp(config)

        try {
            await expect(http.sendRequest('/slow-body')).rejects.toBeInstanceOf(GlueTimeoutError)
            expect(http.status).toBe('offline')
            expect(http.lastError).toBeInstanceOf(GlueTimeoutError)

            await expect(http.getBlob('/slow-blob')).rejects.toBeInstanceOf(GlueTimeoutError)
        } finally {
            http.destroy()
        }
    })
})
