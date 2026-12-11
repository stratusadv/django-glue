import {describe, expect, test} from "bun:test"
import Alpine from "alpinejs"
import GlueClient from "../src/client"
import {attributeResponse, createEntry} from "./testUtils"

function deferred() {
    let resolve
    let reject
    const promise = new Promise((res, rej) => {
        resolve = res
        reject = rej
    })
    return {promise, resolve, reject}
}

describe('reactive loading state', () => {
    test('tracks proxy.$loading, proxy.$calling.<attr>, and Glue.$loading across calls', async () => {
        const client = new GlueClient({
            objects: [
                createEntry({policy: {name: 'alpha', address: 'alpha#1'}}),
                createEntry({policy: {name: 'beta', address: 'beta#1'}}),
            ],
        })
        const alpha = client.model.alpha
        const beta = client.model.beta
        const d1 = deferred()
        const d2 = deferred()

        client.http.sendAttributeRequest = async req => {
            if (req.address === 'alpha#1') await d1.promise
            else await d2.promise
            return attributeResponse(req.address, {result: null, effects: {messages: []}})
        }

        expect(alpha.$loading).toBe(false)
        expect(alpha.$calling.save).toBe(false)
        expect(alpha.$calling.$refresh).toBe(false)
        expect(alpha.$calling.unknown_action).toBe(false)
        expect(String(alpha.$calling)).toBe('[object Object]')
        expect(await Promise.resolve(alpha.$calling)).toBe(alpha.$calling)
        expect(client.$loading).toBe(false)

        const observedSave = []
        const runner = Alpine.effect(() => {
            observedSave.push(alpha.$calling.save)
        })

        try {
            const p1 = alpha.save()
            const p2 = beta.$refresh()

            expect(alpha.$loading).toBe(true)
            expect(alpha.$calling.save).toBe(true)
            expect(alpha.$calling.$refresh).toBe(false)
            expect(beta.$loading).toBe(true)
            expect(beta.$calling.$refresh).toBe(true)
            expect(client.$loading).toBe(true)

            d1.resolve()
            await p1
            expect(alpha.$loading).toBe(false)
            expect(alpha.$calling.save).toBe(false)
            expect(observedSave).toEqual([false, true, false])
            expect(client.$loading).toBe(true)

            d2.resolve()
            await p2
            expect(beta.$loading).toBe(false)
            expect(beta.$calling.$refresh).toBe(false)
            expect(client.$loading).toBe(false)
        } finally {
            Alpine.release(runner)
            client.destroy()
        }
    })

    test('supports nested namespace paths and keys on proxy.$calling', async () => {
        const client = new GlueClient({
            objects: [
                createEntry({
                    policy: {
                        name: 'panel',
                        namespace: 'component',
                        address: 'panel#1',
                        attributes: ['billing.charge'],
                    },
                    static_data: {
                        value_attributes: {},
                        callables: {'billing.charge': {allowed_arguments: []}},
                    },
                }),
            ],
        })
        const panel = client._registry.getProxy('panel#1')
        const d = deferred()

        client.http.sendAttributeRequest = async () => {
            await d.promise
            return attributeResponse('panel#1', {result: null, effects: {messages: []}})
        }

        try {
            expect(panel.$calling.billing).toBe(panel.$calling.billing)
            expect(panel.$calling.billing.charge).toBe(false)
            expect(panel.$calling['billing.charge']).toBe(false)
            expect(Object.keys(panel.$calling)).toEqual(['$refresh', 'billing'])
            expect(Object.keys(panel.$calling.billing)).toEqual(['charge'])

            const call = panel.billing.charge()
            expect(panel.$calling.billing.charge).toBe(true)
            expect(panel.$calling['billing.charge']).toBe(true)

            d.resolve()
            await call
            expect(panel.$calling.billing.charge).toBe(false)
            expect(panel.$calling['billing.charge']).toBe(false)
        } finally {
            client.destroy()
        }
    })

    test('silent: true calls do not flip loading state and failures reset flags', async () => {
        const client = new GlueClient({
            objects: [createEntry({policy: {name: 'alpha', address: 'alpha#1'}})],
        })
        const alpha = client.model.alpha
        const d1 = deferred()

        client.http.sendAttributeRequest = async () => {
            await d1.promise
            throw new Error('boom')
        }

        const quietRefresh = alpha.$refresh({silent: true})
        expect(alpha.$loading).toBe(false)
        expect(client.$loading).toBe(false)
        d1.resolve()
        await expect(quietRefresh).rejects.toThrow('boom')
        expect(alpha.$loading).toBe(false)
        expect(client.$loading).toBe(false)

        const d2 = deferred()
        client.http.sendAttributeRequest = async () => {
            await d2.promise
            throw new Error('save-failed')
        }
        const loudSave = alpha.save()
        expect(alpha.$loading).toBe(true)
        expect(client.$loading).toBe(true)
        d2.resolve()
        await expect(loudSave).rejects.toThrow('save-failed')
        expect(alpha.$loading).toBe(false)
        expect(alpha.$calling.save).toBe(false)
        expect(client.$loading).toBe(false)
    })

    test('disposing a proxy resets its record loading state cleanly', () => {
        const client = new GlueClient({
            objects: [createEntry({policy: {name: 'alpha', address: 'alpha#1'}})],
        })
        const alpha = client.model.alpha
        alpha._record.beginCall('save', false)
        expect(alpha.$loading).toBe(true)

        alpha.$dispose()
        expect(alpha.$loading).toBe(false)
        expect(alpha.$calling.save).toBe(false)
    })
})
