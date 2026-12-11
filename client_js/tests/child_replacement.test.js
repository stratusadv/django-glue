import {describe, expect, test} from "bun:test"
import Alpine from "alpinejs"
import GlueClient from "../src/client"
import {attributeResponse, createEntry, createPolicyToken} from "./testUtils"

describe('dynamic child slot replacement reactivity', () => {
    test('Alpine effect reacts when policy_token replaces a child address and disposes the old child', async () => {
        const childOne = createEntry({
            policy: {
                name: 'note',
                address: 'panel#1.note',
                attributes: ['body'],
                state_snapshot: {body: 'First'},
            },
            staticData: {
                value_attributes: {
                    body: {value_path: 'body', type: 'CharField', label: 'Body', editable: true},
                },
                callables: {},
            },
        })
        const childTwo = createEntry({
            policy: {
                name: 'note',
                address: 'panel#1["r0000000000000001:note"]',
                attributes: ['body'],
                state_snapshot: {body: 'Second'},
            },
            staticData: {
                value_attributes: {
                    body: {value_path: 'body', type: 'CharField', label: 'Body', editable: true},
                },
                callables: {},
            },
        })
        const owner = createEntry({
            policy: {
                name: 'panel',
                namespace: 'component',
                address: 'panel#1',
                attributes: ['swap'],
                children: {note: 'panel#1.note'},
                state_snapshot: {},
            },
            staticData: {
                value_attributes: {},
                children: {note: {kind: 'model', nullable: true}},
                callables: {swap: {allowed_arguments: []}},
            },
        })

        const client = new GlueClient({objects: [owner, childOne]})
        const panel = client._registry.getProxy('panel#1')
        const firstProxy = panel.note
        expect(firstProxy.body).toBe('First')

        const observed = []
        const runner = Alpine.effect(() => {
            observed.push(panel.note?.body ?? null)
        })
        try {
            expect(observed).toEqual(['First'])

        // Swap to childTwo
        const tokenWithChildTwo = createPolicyToken({
            name: 'panel',
            namespace: 'component',
            address: 'panel#1',
            attributes: ['swap'],
            children: {note: 'panel#1["r0000000000000001:note"]'},
            state_snapshot: {},
        })
        client.http.sendAttributeRequest = async () => ({
            data: {
                objects: [
                    {
                        address: 'panel#1',
                        policy_token: tokenWithChildTwo,
                        result: null,
                        effects: {messages: []},
                    },
                    childTwo,
                ],
            },
        })

        await panel.swap()
        expect(panel.note.body).toBe('Second')
        expect(observed).toEqual(['First', 'Second'])
        expect(firstProxy._record.disposed).toBe(true)

        // Swap nullable child to null
        const tokenWithNull = createPolicyToken({
            name: 'panel',
            namespace: 'component',
            address: 'panel#1',
            attributes: ['swap'],
            children: {},
            state_snapshot: {},
        })
        const secondProxy = panel.note
        client.http.sendAttributeRequest = async () => attributeResponse('panel#1', {
            policy_token: tokenWithNull,
            result: null,
            effects: {messages: []},
        })

            await panel.swap()
            expect(panel.note).toBeNull()
            expect(observed).toEqual(['First', 'Second', null])
            expect(secondProxy._record.disposed).toBe(true)
        } finally {
            Alpine.release(runner)
            client.http.destroy()
        }
    })

    test('disposes old child and grandchildren while keeping replacement grandchildren when html is omitted', async () => {
        const oldRow = createEntry({
            policy: {
                name: 'skills.0',
                namespace: 'form',
                address: 'panel#1.skills[0]',
                attributes: ['title'],
                state_snapshot: {title: 'Old Row'},
            },
            staticData: {
                value_attributes: {title: {value_path: 'title', type: 'CharField', label: 'Title', editable: true}},
                callables: {},
            },
        })
        const oldChild = createEntry({
            policy: {
                name: 'skills',
                namespace: 'formSet',
                address: 'panel#1.skills',
                attributes: ['forms'],
                children: {'0': 'panel#1.skills[0]'},
                state_snapshot: {},
            },
            staticData: {
                value_attributes: {},
                children: {'0': {kind: 'form', nullable: false}},
                callables: {},
            },
        })
        const newChildAddr = 'panel#1["r0000000000000002:skills"]'
        const newRowAddr = `${newChildAddr}[0]`
        const newRow = createEntry({
            policy: {
                name: 'skills.0',
                namespace: 'form',
                address: newRowAddr,
                attributes: ['title'],
                state_snapshot: {title: 'New Row'},
            },
            staticData: {
                value_attributes: {title: {value_path: 'title', type: 'CharField', label: 'Title', editable: true}},
                callables: {},
            },
        })
        const newChild = createEntry({
            policy: {
                name: 'skills',
                namespace: 'formSet',
                address: newChildAddr,
                attributes: ['forms'],
                children: {'0': newRowAddr},
                state_snapshot: {},
            },
            staticData: {
                value_attributes: {},
                children: {'0': {kind: 'form', nullable: false}},
                callables: {},
            },
        })
        const owner = createEntry({
            policy: {
                name: 'panel',
                namespace: 'component',
                address: 'panel#1',
                attributes: ['swap'],
                children: {skills: 'panel#1.skills'},
                state_snapshot: {},
            },
            staticData: {
                value_attributes: {},
                children: {skills: {kind: 'formset', nullable: false}},
                callables: {swap: {allowed_arguments: []}},
            },
        })

        const client = new GlueClient({objects: [owner, oldChild, oldRow]})
        const panel = client._registry.getProxy('panel#1')
        const oldChildProxy = panel.skills
        const oldRowProxy = oldChildProxy.forms[0]
        expect(oldRowProxy.title).toBe('Old Row')

        const successorOwnerToken = createPolicyToken({
            name: 'panel',
            namespace: 'component',
            address: 'panel#1',
            attributes: ['swap'],
            children: {skills: newChildAddr},
            state_snapshot: {},
        })
        client.http.sendAttributeRequest = async () => ({
            data: {
                objects: [
                    {address: 'panel#1', policy_token: successorOwnerToken, result: null, effects: {messages: []}},
                    newChild,
                    newRow,
                ],
            },
        })

        try {
            await panel.swap()
            expect(oldChildProxy._record.disposed).toBe(true)
            expect(oldRowProxy._record.disposed).toBe(true)
            expect(panel.skills._record.address).toBe(newChildAddr)
            expect(panel.skills.forms).toHaveLength(1)
            expect(panel.skills.forms[0].title).toBe('New Row')
            expect(panel.skills.forms[0]._record.disposed).toBe(false)
            expect(panel.skills.forms[0]._record.owner).toEqual({address: newChildAddr, path: '0'})
        } finally {
            client.http.destroy()
        }
    })
})
