import {describe, expect, test} from "bun:test"
import GlueClient from "../src/client"
import {createEntry} from "./testUtils"

function makeEntries() {
    const a = createEntry({policy: {name: 'alpha', address: 'alpha#1'}})
    const b = createEntry({policy: {name: 'beta', address: 'beta#1'}})
    return [a, b]
}

describe('Glue.batch and Glue.refreshAll', () => {
    test('Glue.batch combines independent proxy calls into one POST request', async () => {
        const client = new GlueClient({objects: makeEntries()})
        const alpha = client.model.alpha
        const beta = client.model.beta

        const postRequests = []
        client.http._postEntries = async entries => {
            postRequests.push(entries)
            return {
                ok: true,
                payload: '',
                httpResponse: new Response(null, {status: 200}),
                data: {
                    objects: entries.map(entry => ({
                        address: entry.address,
                        result: {saved: entry.address},
                        effects: {messages: []},
                    })),
                },
            }
        }

        const [resA, resB] = await client.batch(() => Promise.all([
            alpha.save(),
            beta.save(),
        ]))

        expect(postRequests).toHaveLength(1)
        expect(postRequests[0].map(e => e.address)).toEqual(['alpha#1', 'beta#1'])
        expect(resA).toEqual({saved: 'alpha#1'})
        expect(resB).toEqual({saved: 'beta#1'})
    })

    test('Glue.batch supports nested batches and same-proxy sequential calls without deadlocking', async () => {
        const client = new GlueClient({objects: makeEntries()})
        const alpha = client.model.alpha
        const beta = client.model.beta

        const postRequests = []
        client.http._postEntries = async entries => {
            postRequests.push(entries)
            return {
                ok: true,
                payload: '',
                httpResponse: new Response(null, {status: 200}),
                data: {
                    objects: entries.map(entry => ({
                        address: entry.address,
                        result: entry.call?.attribute || 'refreshed',
                        effects: {messages: []},
                    })),
                },
            }
        }

        const results = await client.batch(async () => {
            const p1 = alpha.save()
            const p2 = alpha.$refresh()
            const nested = client.batch(() => beta.save())
            return await Promise.all([p1, p2, nested])
        })

        // Outer batch groups alpha.save() and the sequential p2?
        // Actually beta.save() runs inside the inner nested batch (1 POST),
        // alpha.save() runs in outer batch (1 POST), and sequential alpha.$refresh() runs after p1.
        expect(results[0]).toBe('save')
        expect(results[1]).toBe(alpha)
        expect(results[2]).toBe('save')
        expect(postRequests.length).toBe(3)
    })

    test('Glue.batch lets file uploads travel alone without deadlocking non-file siblings', async () => {
        const entryWithFileCall = createEntry({
            policy: {
                name: 'uploader',
                address: 'uploader#1',
                attributes: ['upload'],
            },
            staticData: {
                callables: {upload: {allowed_arguments: ['doc']}},
            },
        })
        const [a] = makeEntries()
        const client = new GlueClient({objects: [a, entryWithFileCall]})

        const postRequests = []
        client.http._postEntries = async (entries, files) => {
            postRequests.push({
                addresses: entries.map(e => e.address),
                fileKeys: Object.keys(files),
            })
            return {
                ok: true,
                payload: '',
                httpResponse: new Response(null, {status: 200}),
                data: {
                    objects: entries.map(entry => ({
                        address: entry.address,
                        result: {ok: true},
                        effects: {messages: []},
                    })),
                },
            }
        }

        const file = new File(['hello'], 'hello.txt', {type: 'text/plain'})
        const [uploadRes, saveRes] = await client.batch(() => Promise.all([
            client.model.uploader.upload({doc: file}),
            client.model.alpha.save(),
        ]))

        expect(uploadRes).toEqual({ok: true})
        expect(saveRes).toEqual({ok: true})
        expect(postRequests).toEqual([
            {addresses: ['uploader#1'], fileKeys: ['call_kwargs.doc']},
            {addresses: ['alpha#1'], fileKeys: []},
        ])
    })

    test('Glue.batch does not deadlock when a call hits a disposed proxy or synchronous error', async () => {
        const [a, b] = makeEntries()
        const client = new GlueClient({objects: [a, b]})
        const alpha = client.model.alpha
        const beta = client.model.beta
        alpha.$dispose()

        const postRequests = []
        client.http._postEntries = async entries => {
            postRequests.push(entries.map(e => e.address))
            return {
                ok: true,
                payload: '',
                httpResponse: new Response(null, {status: 200}),
                data: {
                    objects: entries.map(entry => ({
                        address: entry.address,
                        result: 'ok',
                        effects: {messages: []},
                    })),
                },
            }
        }

        const results = await client.batch(() => Promise.allSettled([
            alpha.save(),
            beta.save(),
        ]))

        expect(results[0].status).toBe('rejected')
        expect(results[1]).toEqual({status: 'fulfilled', value: 'ok'})
        expect(postRequests).toEqual([['beta#1']])
    })

    test('Glue.refreshAll deduplicates proxies, ignores falsy values, and batches in one request', async () => {
        const client = new GlueClient({objects: makeEntries()})
        const alpha = client.model.alpha
        const beta = client.model.beta

        const postRequests = []
        client.http._postEntries = async entries => {
            postRequests.push(entries.map(e => e.address))
            return {
                ok: true,
                payload: '',
                httpResponse: new Response(null, {status: 200}),
                data: {
                    objects: entries.map(entry => ({
                        address: entry.address,
                        result: null,
                        effects: {messages: []},
                    })),
                },
            }
        }

        const refreshed = await client.refreshAll([alpha, null, beta, alpha, undefined], {silent: true})

        expect(postRequests).toEqual([['alpha#1', 'beta#1']])
        expect(refreshed).toEqual([alpha, beta, alpha])
        expect(client.$loading).toBe(false)
    })

    test('Glue.refreshAll forwards includeChanges and warns once for deprecated submit', async () => {
        const client = new GlueClient({objects: makeEntries()})
        const alpha = client.model.alpha
        const beta = client.model.beta
        alpha.name = 'AlphaEdited'
        beta.name = 'BetaEdited'

        const sentEntries = []
        client.http._postEntries = async entries => {
            sentEntries.push(entries.map(e => ({address: e.address, updates: e.updates})))
            return {
                ok: true,
                payload: '',
                httpResponse: new Response(null, {status: 200}),
                data: {
                    objects: entries.map(entry => ({
                        address: entry.address,
                        result: null,
                        effects: {messages: []},
                    })),
                },
            }
        }

        await client.refreshAll([alpha, beta], {includeChanges: true})
        expect(sentEntries[0]).toEqual([
            {address: 'alpha#1', updates: {name: 'AlphaEdited'}},
            {address: 'beta#1', updates: {name: 'BetaEdited'}},
        ])

        const warnings = []
        const originalWarn = console.warn
        console.warn = (...args) => warnings.push(args.join(' '))
        try {
            alpha.name = 'AlphaAgain'
            beta.name = 'BetaAgain'
            await client.refreshAll([alpha, beta], {submit: true})
            expect(warnings).toHaveLength(1)
            expect(sentEntries[1]).toEqual([
                {address: 'alpha#1', updates: {name: 'AlphaAgain'}},
                {address: 'beta#1', updates: {name: 'BetaAgain'}},
            ])
        } finally {
            console.warn = originalWarn
        }
    })

    test('Glue.refreshAll joins an active outer Glue.batch into one POST', async () => {
        const client = new GlueClient({objects: makeEntries()})
        const alpha = client.model.alpha
        const beta = client.model.beta

        const postRequests = []
        client.http._postEntries = async entries => {
            postRequests.push(entries.map(e => ({address: e.address, attribute: e.call?.attribute || null})))
            return {
                ok: true,
                payload: '',
                httpResponse: new Response(null, {status: 200}),
                data: {
                    objects: entries.map(entry => ({
                        address: entry.address,
                        result: null,
                        effects: {messages: []},
                    })),
                },
            }
        }

        await client.batch(() => Promise.all([
            alpha.save(),
            client.refreshAll([beta], {silent: true}),
        ]))

        expect(postRequests).toEqual([[
            {address: 'alpha#1', attribute: 'save'},
            {address: 'beta#1', attribute: null},
        ]])
    })
})
