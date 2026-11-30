import {describe, expect, test} from "bun:test"
import GlueClient from "../src/client"
import GlueConfig from "../src/config"
import GlueHttp from "../src/http"
import {createEntry, mockOperationFetch} from "./testUtils"

describe('GlueConfig.configureRequest', () => {
    test('runs sync and async configurers in order across attribute calls, views, and fetch', async () => {
        happyDOM.setURL('http://localhost/')
        let token = 'token-1'
        const calls = mockOperationFetch({
            objects: [{address: 'gorilla#test', result: {success: true}, effects: {messages: []}}],
        })
        const client = new GlueClient({objects: [createEntry()]})
        const order = []

        client.config.configureRequest(async request => {
            await Promise.resolve()
            order.push(`first:${request.method}:${request.url}`)
            request.headers.Authorization = `Bearer ${token}`
        })
        client.config.configureRequest(request => {
            order.push(`second:${request.headers.Authorization}`)
            request.headers['X-App'] = 'dandy'
        })

        await client.model.gorilla.save()
        token = 'token-2'
        await client.view('/panel/').get()
        await client.fetch('/custom/', {method: 'POST', contentType: 'application/json', payload: {ok: true}})

        expect(calls).toHaveLength(3)
        expect(calls[0].options.headers.Authorization).toBe('Bearer token-1')
        expect(calls[0].options.headers['X-App']).toBe('dandy')
        expect(calls[1].options.headers.Authorization).toBe('Bearer token-2')
        expect(calls[1].options.headers.Accept).toBe('application/vnd.django-glue.view+json')
        expect(calls[2].options.headers.Authorization).toBe('Bearer token-2')
        expect(calls[2].options.headers['Content-Type']).toBe('application/json')
        expect(order).toEqual([
            'first:POST:/__dg__/callable_attribute/',
            'second:Bearer token-1',
            'first:GET:/panel/',
            'second:Bearer token-2',
            'first:POST:/custom/',
            'second:Bearer token-2',
        ])
    })

    test('returns an unsubscribe function and tolerates self-removal during execution', async () => {
        const calls = mockOperationFetch()
        const config = new GlueConfig()
        const http = new GlueHttp(config)

        const stop = config.configureRequest(request => {
            request.headers['X-Once'] = 'yes'
            stop()
        })
        config.configureRequest(request => {
            request.headers['X-Always'] = 'yes'
        })

        await http.sendRequest('/first')
        await http.sendRequest('/second')

        expect(calls[0].options.headers).toEqual({'X-Once': 'yes', 'X-Always': 'yes'})
        expect(calls[1].options.headers).toEqual({'X-Always': 'yes'})
        expect(stop()).toBeFalse()
    })

    test('omits X-CSRFToken when no CSRF cookie exists and strips nullish headers', async () => {
        const calls = mockOperationFetch()
        const config = new GlueConfig({csrfCookieName: 'missing_csrftoken'})
        const http = new GlueHttp(config)

        config.configureRequest(request => {
            request.headers.Authorization = 'Bearer embed-token'
            request.headers['X-Null'] = null
            request.headers['X-Undefined'] = undefined
        })

        await http.sendRequest('/endpoint', {method: 'POST'})

        expect(calls[0].options.headers).toEqual({Authorization: 'Bearer embed-token'})
        expect('X-CSRFToken' in calls[0].options.headers).toBeFalse()
    })

    test('allows configurers to modify url, credentials, headers, and timeoutSeconds', async () => {
        document.cookie = 'csrftoken=cookie-token'
        const calls = mockOperationFetch()
        const config = new GlueConfig()
        const http = new GlueHttp(config)

        config.configureRequest(request => {
            request.url = '/rewritten'
            request.credentials = 'omit'
            request.timeoutSeconds = 5
            delete request.headers['X-CSRFToken']
            request.headers['X-Custom'] = 'value'
        })

        await http.sendRequest('/original', {method: 'POST'})

        expect(calls[0].url).toBe('/rewritten')
        expect(calls[0].options.credentials).toBe('omit')
        expect(calls[0].options.headers).toEqual({'X-Custom': 'value'})
    })

    test('accepts configureRequest in GlueConfig constructor as a function or array', async () => {
        const calls = mockOperationFetch()
        const single = new GlueHttp(new GlueConfig({
            configureRequest: request => {
                request.headers['X-Single'] = '1'
            },
        }))
        const multiple = new GlueHttp(new GlueConfig({
            configureRequest: [
                request => {
                    request.headers['X-First'] = '1'
                },
                request => {
                    request.headers['X-Second'] = '2'
                },
            ],
        }))

        await single.sendRequest('/one')
        await multiple.sendRequest('/two')

        expect(calls[0].options.headers).toEqual({'X-Single': '1'})
        expect(calls[1].options.headers).toEqual({'X-First': '1', 'X-Second': '2'})
    })

    test('rejects non-function configurers', () => {
        const config = new GlueConfig()
        expect(() => config.configureRequest('not-a-function')).toThrow(TypeError)
    })

    test('routes configurer failures through Glue.onError without calling fetch', async () => {
        const calls = mockOperationFetch()
        const client = new GlueClient({objects: [createEntry()]})
        const previousGlue = globalThis.Glue
        globalThis.Glue = client
        const errors = []
        client.onError(({error}) => errors.push(error))
        client.config.configureRequest(async () => {
            throw new Error('token expired')
        })

        try {
            await expect(client.model.gorilla.save()).rejects.toThrow('token expired')
        } finally {
            globalThis.Glue = previousGlue
        }
        expect(calls).toHaveLength(0)
        expect(errors).toHaveLength(1)
        expect(errors[0].message).toBe('token expired')
    })

    test('exposes already-aborted caller signal to configurers and skips fetch', async () => {
        const calls = mockOperationFetch()
        const config = new GlueConfig()
        const http = new GlueHttp(config)
        let seenAborted = null
        config.configureRequest(request => {
            seenAborted = request.signal.aborted
        })
        const caller = new AbortController()
        caller.abort()

        await expect(http.sendRequest('/aborted', {signal: caller.signal})).rejects.toThrow()
        expect(seenAborted).toBeTrue()
        expect(calls).toHaveLength(0)
    })

    test('aborts without calling fetch if cancelled while an async configurer is running', async () => {
        const calls = mockOperationFetch()
        const config = new GlueConfig()
        const http = new GlueHttp(config)
        const caller = new AbortController()
        config.configureRequest(async () => {
            caller.abort()
            await Promise.resolve()
        })

        await expect(http.sendRequest('/aborted-async', {signal: caller.signal})).rejects.toThrow()
        expect(calls).toHaveLength(0)
    })
})
