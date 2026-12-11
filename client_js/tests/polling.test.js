import {afterEach, describe, expect, test} from "bun:test"
import GlueClient from "../src/client"
import {GlueAddressError} from "../src/errors"
import {attributeResponse, createEntry} from "./testUtils"

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

function componentEntry(address = 'stats#test', extra = {}) {
    return createEntry({
        policy: {
            name: address,
            namespace: 'component',
            address,
            attributes: ['tick'],
            state_snapshot: {},
            ...extra.policy,
        },
        static_data: {
            value_attributes: {},
            callables: {tick: {allowed_arguments: []}},
            ...extra.static_data,
        },
    })
}

describe('polling ($poll and x-glue-poll)', () => {
    const cleanups = []

    afterEach(() => {
        while (cleanups.length) {
            const fn = cleanups.pop()
            try {
                fn()
            } catch {
                // ignore
            }
        }
        document.body.innerHTML = ''
        Object.defineProperty(document, 'visibilityState', {
            value: 'visible',
            configurable: true,
        })
    })

    test('$poll refreshes quietly on interval, skips when predicate is false, and stops cleanly', async () => {
        const client = new GlueClient({objects: [componentEntry()]})
        const component = client._registry.getProxy('stats#test')
        cleanups.push(() => client.http.destroy())

        let enabled = true
        let calls = 0
        const loadingSamples = []
        client.http.sendAttributeRequest = async () => {
            calls += 1
            loadingSamples.push([component.$loading, client.$loading])
            return attributeResponse('stats#test', {result: null, effects: {messages: []}})
        }

        const stop = component.$poll(20, {
            when: () => enabled,
        })
        cleanups.push(stop)

        await wait(75)
        const countWhileEnabled = calls
        expect(countWhileEnabled).toBeGreaterThanOrEqual(2)
        expect(loadingSamples.every(([p, c]) => p === false && c === false)).toBe(true)

        enabled = false
        await wait(60)
        const countAfterDisable = calls
        expect(countAfterDisable - countWhileEnabled).toBeLessThanOrEqual(1)

        stop()
        enabled = true
        await wait(60)
        expect(calls).toBe(countAfterDisable)
    })

    test('$poll supports immediate execution, silent: false, and custom attribute/kwargs', async () => {
        const client = new GlueClient({objects: [componentEntry()]})
        const component = client._registry.getProxy('stats#test')
        cleanups.push(() => client.http.destroy())

        const requests = []
        const loadingSamples = []
        client.http.sendAttributeRequest = async req => {
            requests.push(req)
            loadingSamples.push([component.$loading, component.$calling.tick, client.$loading])
            return attributeResponse('stats#test', {result: null, effects: {messages: []}})
        }

        const stop = component.$poll(100, {
            attribute: 'tick',
            kwargs: () => ({seq: requests.length + 1}),
            immediate: true,
            silent: false,
        })
        cleanups.push(stop)

        await wait(25)
        stop()

        expect(requests.length).toBeGreaterThanOrEqual(1)
        expect(requests[0].attribute).toBe('tick')
        expect(requests[0].kwargs).toEqual({seq: 1})
        expect(loadingSamples[0]).toEqual([true, true, true])
        expect(component.$loading).toBe(false)
    })

    test('$poll prevents overlapping ticks when a poll request is still in flight', async () => {
        const client = new GlueClient({objects: [componentEntry()]})
        const component = client._registry.getProxy('stats#test')
        cleanups.push(() => client.http.destroy())

        let active = 0
        let maxActive = 0
        let total = 0
        client.http.sendAttributeRequest = async () => {
            active += 1
            maxActive = Math.max(maxActive, active)
            total += 1
            await wait(55)
            active -= 1
            return attributeResponse('stats#test', {result: null, effects: {messages: []}})
        }

        const stop = component.$poll(15, {immediate: true})
        cleanups.push(stop)

        await wait(90)
        stop()

        expect(maxActive).toBe(1)
        expect(total).toBeGreaterThanOrEqual(1)
    })

    test('$poll pauses when hidden and catches up on visibilitychange unless background', async () => {
        const client = new GlueClient({objects: [componentEntry()]})
        const component = client._registry.getProxy('stats#test')
        cleanups.push(() => client.http.destroy())

        let calls = 0
        client.http.sendAttributeRequest = async () => {
            calls += 1
            return attributeResponse('stats#test', {result: null, effects: {messages: []}})
        }

        Object.defineProperty(document, 'visibilityState', {value: 'hidden', configurable: true})
        const stop = component.$poll(20, {immediate: true})
        cleanups.push(stop)

        await wait(55)
        expect(calls).toBe(0)

        Object.defineProperty(document, 'visibilityState', {value: 'visible', configurable: true})
        document.dispatchEvent(new Event('visibilitychange'))
        await wait(20)
        stop()

        expect(calls).toBeGreaterThanOrEqual(1)
    })

    test('$poll pauses when offline and catches up when HTTP returns online', async () => {
        const client = new GlueClient({objects: [componentEntry()]})
        const component = client._registry.getProxy('stats#test')
        cleanups.push(() => client.http.destroy())

        let calls = 0
        client.http.sendAttributeRequest = async () => {
            calls += 1
            return attributeResponse('stats#test', {result: null, effects: {messages: []}})
        }

        client.http.markOffline(new Error('offline'))
        const stop = component.$poll(20, {immediate: true})
        cleanups.push(stop)

        await wait(50)
        expect(calls).toBe(0)

        client.http.markOnline()
        await wait(20)
        stop()

        expect(calls).toBeGreaterThanOrEqual(1)
    })

    test('$poll backs off on failures, calls onError, resets backoff on success, and stops on disposal', async () => {
        const client = new GlueClient({objects: [componentEntry()]})
        const component = client._registry.getProxy('stats#test')
        cleanups.push(() => client.http.destroy())

        let attempt = 0
        const errors = []
        client.http.sendAttributeRequest = async () => {
            attempt += 1
            if (attempt <= 2) throw new Error(`fail-${attempt}`)
            return attributeResponse('stats#test', {result: null, effects: {messages: []}})
        }

        const stop = component.$poll(15, {
            immediate: true,
            backoff: true,
            maxIntervalMs: 60,
            jitter: 0,
            onError: err => errors.push(err.message),
        })
        cleanups.push(stop)

        await wait(120)
        expect(errors).toEqual(['fail-1', 'fail-2'])
        expect(attempt).toBeGreaterThanOrEqual(3)

        component.$dispose()
        const countAtDispose = attempt
        await wait(50)
        expect(attempt).toBe(countAtDispose)
        expect(component._pollers.size).toBe(0)
    })

    test('$poll stops automatically when an in-flight call encounters a disposed error', async () => {
        const client = new GlueClient({objects: [componentEntry()]})
        const component = client._registry.getProxy('stats#test')
        cleanups.push(() => client.http.destroy())

        let calls = 0
        client.http.sendAttributeRequest = async () => {
            calls += 1
            throw new GlueAddressError('disposed', 'gone', 'stats#test')
        }

        const errors = []
        const stop = component.$poll(10, {immediate: true, onError: err => errors.push(err)})
        cleanups.push(stop)

        await wait(45)
        expect(calls).toBe(1)
        expect(errors).toEqual([])
    })

    test('$poll validates intervalMs, maxIntervalMs, and jitter', () => {
        const client = new GlueClient({objects: [componentEntry()]})
        const component = client._registry.getProxy('stats#test')
        cleanups.push(() => client.http.destroy())

        expect(() => component.$poll(0)).toThrow(RangeError)
        expect(() => component.$poll(-10)).toThrow(RangeError)
        expect(() => component.$poll(100, {maxIntervalMs: 50})).toThrow(RangeError)
        expect(() => component.$poll(100, {jitter: 1.5})).toThrow(RangeError)
    })

    test('x-glue-poll Alpine directive parses modifiers, runs quietly, supports expressions, and cleans up', async () => {
        const client = new GlueClient({objects: [componentEntry()]})
        globalThis.Glue = client
        cleanups.push(() => client.http.destroy())

        const calls = []
        client.http.sendAttributeRequest = async req => {
            calls.push({attribute: req.attribute, loading: client.$loading})
            return attributeResponse('stats#test', {result: null, effects: {messages: []}})
        }

        document.body.innerHTML = `
            <div data-glue-address="stats#test" x-data="{}" x-glue-poll.25ms.immediate></div>
        `
        client.registerComponentsFromDom(document)
        const el = document.querySelector('[data-glue-address="stats#test"]')
        globalThis.Alpine.initTree(el)

        await wait(65)
        expect(calls.length).toBeGreaterThanOrEqual(2)
        expect(calls.every(c => c.attribute === null && c.loading === false)).toBe(true)

        el.remove()
        await wait(10)
        const afterRemove = calls.length
        await wait(60)
        expect(calls.length).toBe(afterRemove)
    })

    test('x-glue-poll evaluates custom expressions quietly and honors .loading', async () => {
        const client = new GlueClient({objects: [componentEntry()]})
        globalThis.Glue = client
        cleanups.push(() => client.http.destroy())

        const calls = []
        client.http.sendAttributeRequest = async req => {
            calls.push({attribute: req.attribute, loading: client.$loading})
            return attributeResponse('stats#test', {result: null, effects: {messages: []}})
        }

        document.body.innerHTML = `
            <div data-glue-address="stats#test" x-data="{}" x-glue-poll.30ms.loading.immediate="component.tick()"></div>
        `
        client.registerComponentsFromDom(document)
        const el = document.querySelector('[data-glue-address="stats#test"]')
        globalThis.Alpine.initTree(el)

        await wait(45)
        el.remove()

        expect(calls.length).toBeGreaterThanOrEqual(1)
        expect(calls[0]).toEqual({attribute: 'tick', loading: true})
    })

    test('$poll forwards includeChanges: true on refresh ticks', async () => {
        const client = new GlueClient({
            objects: [componentEntry('stats#test', {
                policy: {state_snapshot: {filter: ''}},
                static_data: {
                    value_attributes: {filter: {value_path: 'filter', editable: true}},
                    callables: {tick: {allowed_arguments: []}},
                },
            })],
        })
        const component = client._registry.getProxy('stats#test')
        cleanups.push(() => client.http.destroy())
        component.filter = 'active'

        const requests = []
        client.http.sendAttributeRequest = async req => {
            requests.push(req)
            return attributeResponse('stats#test', {result: null, effects: {messages: []}})
        }

        const stop = component.$poll(100, {
            includeChanges: true,
            immediate: true,
        })
        cleanups.push(stop)

        await wait(25)
        stop()

        expect(requests.length).toBeGreaterThanOrEqual(1)
        expect(requests[0].attribute).toBeNull()
        expect(requests[0].updates).toEqual({filter: 'active'})
    })

    test('Glue.poll supports callback targets with silent/when/backoff and cleans up on stop() or client.destroy()', async () => {
        const client = new GlueClient({objects: [componentEntry('stats#a')]})
        const compA = client._registry.getProxy('stats#a')
        cleanups.push(() => client.destroy())

        let enabled = true
        let ticks = 0
        const loadingSamples = []
        const seenErrors = []
        client.http._postEntries = async entries => {
            loadingSamples.push(client.$loading)
            return {
                ok: true,
                payload: '',
                httpResponse: new Response(null, {status: 200}),
                data: {
                    objects: entries.map(e => ({address: e.address, result: null, effects: {messages: []}})),
                },
            }
        }

        const stop = client.poll(15, async ({silent}) => {
            ticks += 1
            expect(silent).toBe(true)
            if (ticks === 1) {
                throw new Error('transient boom')
            }
            await compA.$refresh()
        }, {
            immediate: true,
            backoff: true,
            maxIntervalMs: 30,
            when: () => enabled,
            onError: err => seenErrors.push(err.message),
        })
        cleanups.push(stop)

        await wait(65)
        expect(seenErrors).toEqual(['transient boom'])
        expect(ticks).toBeGreaterThanOrEqual(2)
        expect(loadingSamples.every(value => value === false)).toBe(true)

        enabled = false
        const countAtDisable = ticks
        await wait(45)
        expect(ticks - countAtDisable).toBeLessThanOrEqual(1)

        // silent: false flips client.$loading during calls started in the callback.
        stop()
        loadingSamples.length = 0
        const stopNonSilent = client.poll(20, async ({silent}) => {
            expect(silent).toBe(false)
            await compA.$refresh()
        }, {immediate: true, silent: false})
        cleanups.push(stopNonSilent)
        await wait(25)
        expect(loadingSamples[0]).toBe(true)
        stopNonSilent()

        // client.destroy() stops active client pollers.
        let afterDestroyCalls = 0
        client.poll(15, () => {
            afterDestroyCalls += 1
        })
        client.destroy()
        await wait(50)
        expect(afterDestroyCalls).toBe(0)

        expect(() => client.poll(20, null)).toThrow(TypeError)
        expect(() => client.poll(20, 123)).toThrow(TypeError)
        expect(() => client.poll(20, '#not-a-proxy')).toThrow(TypeError)
        expect(() => client.poll(20, [{}])).toThrow(TypeError)
    })

    test('Glue.poll supports proxy iterables, batches via refreshAll, forwards includeChanges, and auto-stops on disposal', async () => {
        const client = new GlueClient({
            objects: [
                componentEntry('panel#a', {
                    policy: {state_snapshot: {filter: ''}},
                    static_data: {value_attributes: {filter: {value_path: 'filter', editable: true}}, callables: {}},
                }),
                componentEntry('panel#b'),
            ],
        })
        const panelA = client._registry.getProxy('panel#a')
        const panelB = client._registry.getProxy('panel#b')
        cleanups.push(() => client.destroy())

        panelA.filter = 'open'
        const postRequests = []
        client.http._postEntries = async entries => {
            postRequests.push(entries.map(e => ({address: e.address, updates: e.updates})))
            return {
                ok: true,
                payload: '',
                httpResponse: new Response(null, {status: 200}),
                data: {
                    objects: entries.map(e => ({address: e.address, result: null, effects: {messages: []}})),
                },
            }
        }

        const stop = client.poll(25, [panelA, null, panelB], {
            immediate: true,
            includeChanges: true,
        })
        cleanups.push(stop)

        await wait(15)
        expect(postRequests).toHaveLength(1)
        expect(postRequests[0]).toEqual([
            {address: 'panel#a', updates: {filter: 'open'}},
            {address: 'panel#b', updates: {}},
        ])

        // Disposing one proxy keeps polling the remaining one.
        panelA.$dispose()
        await wait(35)
        expect(postRequests.length).toBeGreaterThanOrEqual(2)
        expect(postRequests[postRequests.length - 1]).toEqual([{address: 'panel#b', updates: {}}])

        // Disposing the last proxy auto-stops the poller cleanly.
        panelB.$dispose()
        const countAfterDispose = postRequests.length
        await wait(60)
        expect(postRequests.length).toBe(countAfterDispose)
    })

    test('pollers coalesce reconnect and visibilitychange catch-up ticks into a single POST', async () => {
        const client = new GlueClient({
            objects: [
                componentEntry('chat#1'),
                componentEntry('sessions#1'),
                componentEntry('chron#1'),
            ],
        })
        globalThis.Glue = client
        const chat = client._registry.getProxy('chat#1')
        const sessions = client._registry.getProxy('sessions#1')
        const chron = client._registry.getProxy('chron#1')
        cleanups.push(() => client.destroy())

        const batches = []
        client.http._postEntries = async entries => {
            batches.push(entries.map(e => ({address: e.address, attribute: e.call?.attribute || null})))
            return {
                ok: true,
                payload: '',
                httpResponse: new Response(null, {status: 200}),
                data: {
                    objects: entries.map(e => ({address: e.address, result: null, effects: {messages: []}})),
                },
            }
        }

        // Mix x-glue-poll and Glue.poll(callback -> refreshAll).
        document.body.innerHTML = '<div data-glue-address="chat#1" x-data="{}" x-glue-poll.2s="component.tick()"></div>'
        client.registerComponentsFromDom(document)
        const el = document.querySelector('[data-glue-address="chat#1"]')
        globalThis.Alpine.initTree(el)

        const stopSidebar = client.poll(2000, () => client.refreshAll([sessions, chron]))
        cleanups.push(stopSidebar)

        // Simulate going offline and recovering -> single coalesced POST for all 3 components.
        client.http.markOffline(new Error('offline'))
        await wait(10)
        expect(batches).toHaveLength(0)

        client.http.markOnline()
        await wait(25)
        expect(batches).toHaveLength(1)
        expect(batches[0]).toEqual([
            {address: 'chat#1', attribute: 'tick'},
            {address: 'sessions#1', attribute: null},
            {address: 'chron#1', attribute: null},
        ])

        // Simulate tab hidden and returning visible -> single coalesced POST again.
        batches.length = 0
        Object.defineProperty(document, 'visibilityState', {value: 'hidden', configurable: true})
        document.dispatchEvent(new Event('visibilitychange'))
        await wait(10)
        expect(batches).toHaveLength(0)

        Object.defineProperty(document, 'visibilityState', {value: 'visible', configurable: true})
        document.dispatchEvent(new Event('visibilitychange'))
        await wait(25)
        expect(batches).toHaveLength(1)
        expect(batches[0]).toEqual([
            {address: 'chat#1', attribute: 'tick'},
            {address: 'sessions#1', attribute: null},
            {address: 'chron#1', attribute: null},
        ])

        // Verify proxy.$poll + client.poll([proxy]) coalesce as well.
        batches.length = 0
        el.remove()
        const stopChat = chat.$poll(2000, {attribute: 'tick'})
        cleanups.push(stopChat)
        client.http.markOffline(new Error('offline 2'))
        await wait(10)
        client.http.markOnline()
        await wait(25)
        expect(batches).toHaveLength(1)
        expect(batches[0]).toEqual([
            {address: 'sessions#1', attribute: null},
            {address: 'chron#1', attribute: null},
            {address: 'chat#1', attribute: 'tick'},
        ])
    })

    test('x-glue-poll absorbs rejected promises cleanly without triggering Alpine error handler', async () => {
        const client = new GlueClient({objects: [componentEntry('stats#test')]})
        globalThis.Glue = client
        cleanups.push(() => client.destroy())

        let attempts = 0
        const consoleWarnings = []
        const origWarn = console.warn
        console.warn = (...args) => consoleWarnings.push(args.join(' '))
        cleanups.push(() => {
            console.warn = origWarn
        })

        client.http.sendAttributeRequest = async () => {
            attempts += 1
            if (attempts === 1) {
                throw new Error('503 service unavailable')
            }
            return attributeResponse('stats#test', {result: null, effects: {messages: []}})
        }

        document.body.innerHTML = `
            <div data-glue-address="stats#test" x-data="{}" x-glue-poll.20ms.immediate="component.tick()"></div>
        `
        client.registerComponentsFromDom(document)
        const el = document.querySelector('[data-glue-address="stats#test"]')
        globalThis.Alpine.initTree(el)

        await wait(65)
        el.remove()

        expect(attempts).toBeGreaterThanOrEqual(2)
        expect(consoleWarnings).toEqual([])
    })

    test('x-glue-poll supports comments, multi-statement bodies, and overlap-safe conditional return', async () => {
        const client = new GlueClient({objects: [componentEntry('stats#test')]})
        globalThis.Glue = client
        cleanups.push(() => client.destroy())

        let tickCount = 0
        client.http.sendAttributeRequest = async () => {
            tickCount += 1
            await wait(10)
            return attributeResponse('stats#test', {result: null, effects: {messages: []}})
        }

        // Trailing line comment on single expression + multi-statement without leading keyword.
        document.body.innerHTML = `
            <div id="a" data-glue-address="stats#test" x-data="{count: 0}" x-glue-poll.20ms.immediate="count++; component.tick() // poll"></div>
        `
        client.registerComponentsFromDom(document)
        const elA = document.getElementById('a')
        globalThis.Alpine.initTree(elA)
        await wait(35)
        elA.remove()
        await wait(15)
        expect(tickCount).toBeGreaterThanOrEqual(1)

        // Leading block comment + conditional return preserves in-flight overlap protection.
        let bActive = 0
        let bMaxActive = 0
        let bTickCount = 0
        client.http.sendAttributeRequest = async () => {
            bActive += 1
            bMaxActive = Math.max(bMaxActive, bActive)
            bTickCount += 1
            await wait(35)
            bActive -= 1
            return attributeResponse('stats#test', {result: null, effects: {messages: []}})
        }
        document.body.innerHTML = `
            <div id="b" data-glue-address="stats#test" x-data="{ready: true}" x-glue-poll.10ms.immediate="/* guard */ if (ready) return component.tick() // done"></div>
        `
        client.registerComponentsFromDom(document)
        const elB = document.getElementById('b')
        globalThis.Alpine.initTree(elB)
        await wait(55)
        elB.remove()
        expect(bTickCount).toBeGreaterThanOrEqual(1)
        expect(bMaxActive).toBe(1)
    })
})
