import {describe, expect, test} from "bun:test"
import GlueClient from "../src/client"
import {attributeResponse, createEntry, createPolicyToken} from "./testUtils"

function model() {
    const client = new GlueClient({objects: [createEntry({
        computedData: {value_attributes: {name: {errors: []}}},
    })]})
    return {client, proxy: client.model.gorilla}
}

describe('$refresh', () => {
    test('sends a call-less entry without updates and keeps local edits', async () => {
        const {client, proxy} = model()
        const requests = []
        client.http.sendAttributeRequest = async request => {
            requests.push(request)
            return attributeResponse('gorilla#test', {
                policy_token: createPolicyToken({
                    state_snapshot: {id: 1, name: 'Koko', birthday: '1980-01-01'},
                }),
                result: null,
                effects: {messages: []},
            })
        }
        proxy.name = 'Typing'

        const refreshed = await proxy.$refresh()

        expect(refreshed).toBe(proxy)
        expect(requests).toHaveLength(1)
        expect(requests[0].attribute).toBeNull()
        expect(requests[0].updates).toEqual({})
        expect(proxy.name).toBe('Typing')
        expect(proxy.birthday).toBe('1980-01-01')
    })

    test('includeChanges sends pending edits for admission', async () => {
        const {client, proxy} = model()
        const requests = []
        client.http.sendAttributeRequest = async request => {
            requests.push(request)
            return attributeResponse('gorilla#test', {
                policy_token: createPolicyToken({
                    state_snapshot: {id: 1, name: 'Submitted', birthday: '1971-07-04'},
                }),
                result: null,
                effects: {messages: []},
            })
        }
        proxy.name = 'Submitted'

        await proxy.$refresh({includeChanges: true})

        expect(requests[0].updates).toEqual({name: 'Submitted'})
        expect(proxy._record.canonical.name).toBe('Submitted')
    })

    test('deprecated submit option warns and falls back while includeChanges takes precedence', async () => {
        const {client, proxy} = model()
        const requests = []
        client.http.sendAttributeRequest = async request => {
            requests.push(request)
            return attributeResponse('gorilla#test', {
                policy_token: createPolicyToken({
                    state_snapshot: {id: 1, name: request.updates.name || 'Koko', birthday: '1971-07-04'},
                }),
                result: null,
                effects: {messages: []},
            })
        }

        const warnings = []
        const originalWarn = console.warn
        console.warn = (...args) => warnings.push(args.join(' '))
        try {
            proxy.name = 'ViaSubmit'
            await proxy.$refresh({submit: true})
            expect(requests[0].updates).toEqual({name: 'ViaSubmit'})
            expect(warnings).toHaveLength(1)
            expect(warnings[0]).toContain('includeChanges')

            proxy.name = 'Ignored'
            await proxy.$refresh({includeChanges: false, submit: true})
            expect(requests[1].updates).toEqual({})
            expect(warnings).toHaveLength(2)
        } finally {
            console.warn = originalWarn
        }
    })

    test('queues behind an in-flight call on the same address', async () => {
        const {client, proxy} = model()
        const order = []
        let release
        client.http.sendAttributeRequest = async request => {
            order.push(request.attribute ?? 'refresh')
            if (request.attribute === 'save') await new Promise(resolve => { release = resolve })
            return attributeResponse('gorilla#test', {result: null, effects: {messages: []}})
        }

        const saving = proxy.save()
        const refreshing = proxy.$refresh()
        await Promise.resolve()
        expect(order).toEqual(['save'])
        release()
        await Promise.all([saving, refreshing])

        expect(order).toEqual(['save', 'refresh'])
    })
})
