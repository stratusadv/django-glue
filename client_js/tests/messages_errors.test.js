import {afterEach, describe, expect, test} from "bun:test"
import GlueClient from "../src/client"
import {attributeResponse, createEntry} from "./testUtils"

describe('multi-subscriber messages/errors and effects.download', () => {
    afterEach(() => {
        delete globalThis.Glue
    })

    test('Glue.onMessage and proxy.onMessage support multiple subscribers, unsubscribe, null clear, and proxy interception', async () => {
        const client = new GlueClient({objects: [createEntry()]})
        globalThis.Glue = client
        const proxy = client.model.gorilla

        const g1 = []
        const g2 = []
        const stopG1 = client.onMessage(({messages}) => g1.push(messages[0].message))
        client.onMessage(() => {
            throw new Error('subscriber-1-boom')
        })
        const stopG2 = client.onMessage(({messages}) => g2.push(messages[0].message))

        expect(typeof client._onMessage).toBe('function')

        const origConsoleError = console.error
        console.error = () => {}
        try {
            client.http.sendAttributeRequest = async () => attributeResponse('gorilla#test', {
                result: null,
                effects: {messages: [{level: 25, level_tag: 'success', message: 'Saved 1', tags: 'success'}]},
            })
            await proxy.save()
        } finally {
            console.error = origConsoleError
        }

        expect(g1).toEqual(['Saved 1'])
        expect(g2).toEqual(['Saved 1'])

        stopG1()
        client.http.sendAttributeRequest = async () => attributeResponse('gorilla#test', {
            result: null,
            effects: {messages: [{level: 25, level_tag: 'success', message: 'Saved 2', tags: 'success'}]},
        })
        await proxy.save()
        expect(g1).toEqual(['Saved 1'])
        expect(g2).toEqual(['Saved 1', 'Saved 2'])

        // Proxy-level handlers intercept global handlers and support multiple subscribers
        const p1 = []
        const p2 = []
        const stopP1 = proxy.onMessage(({messages}) => p1.push(messages[0].message))
        proxy.onMessage(({messages}) => p2.push(messages[0].message))
        client.http.sendAttributeRequest = async () => attributeResponse('gorilla#test', {
            result: null,
            effects: {messages: [{level: 25, level_tag: 'success', message: 'Local 1', tags: 'success'}]},
        })
        await proxy.save()

        expect(p1).toEqual(['Local 1'])
        expect(p2).toEqual(['Local 1'])
        expect(g2).toEqual(['Saved 1', 'Saved 2'])

        stopP1()
        proxy.onMessage(null)
        stopG2()
        client.onMessage(null)
        expect(client._onMessage).toBeNull()
    })

    test('Glue.onError and proxy.onError support multiple subscribers, unsubscribe, null clear, and proxy interception', async () => {
        const client = new GlueClient({objects: [createEntry()]})
        globalThis.Glue = client
        const proxy = client.model.gorilla

        const globalErrors = []
        const stopGlobal = client.onError(({error}) => globalErrors.push(error.message))

        client.http.sendAttributeRequest = async () => {
            throw new Error('e1')
        }
        await expect(proxy.save()).rejects.toThrow('e1')
        expect(globalErrors).toEqual(['e1'])

        const localA = []
        const localB = []
        const stopA = proxy.onError(({error}) => localA.push(error.message))
        proxy.onError(({error}) => localB.push(error.message))
        client.http.sendAttributeRequest = async () => {
            throw new Error('e2')
        }
        await expect(proxy.save()).rejects.toThrow('e2')

        expect(localA).toEqual(['e2'])
        expect(localB).toEqual(['e2'])
        expect(globalErrors).toEqual(['e1'])

        stopA()
        proxy.onError(null)
        stopGlobal()
        client.onError(null)
    })

    test('effects.download dispatches URL downloads to http.download and inline base64 downloads to triggerBlobDownload', async () => {
        const client = new GlueClient({objects: [createEntry()]})
        const proxy = client.model.gorilla

        const urlCalls = []
        const blobCalls = []
        client.http.download = async (url, options) => {
            urlCalls.push({url, options})
            return {blob: new Blob(), filename: options.filename || 'f', response: null}
        }
        client.http.triggerBlobDownload = (blob, filename) => {
            blobCalls.push({size: blob.size, type: blob.type, filename})
        }

        client.http.sendAttributeRequest = async () => attributeResponse('gorilla#test', {
            result: null,
            effects: {
                messages: [],
                download: {url: '/exports/report.csv', filename: 'report.csv'},
            },
        })
        await proxy.save()
        await Promise.resolve()
        expect(urlCalls).toEqual([{url: '/exports/report.csv', options: {filename: 'report.csv'}}])

        client.http.sendAttributeRequest = async () => attributeResponse('gorilla#test', {
            result: null,
            effects: {
                messages: [],
                download: {
                    content_base64: btoa('id,name\n1,Koko\n'),
                    content_type: 'text/csv',
                    filename: 'inline.csv',
                },
            },
        })
        await proxy.save()
        expect(blobCalls).toEqual([{size: 15, type: 'text/csv', filename: 'inline.csv'}])

        // Empty inline content encodes as "" and must still trigger a download.
        client.http.sendAttributeRequest = async () => attributeResponse('gorilla#test', {
            result: null,
            effects: {
                messages: [],
                download: {
                    content_base64: '',
                    content_type: 'text/plain',
                    filename: 'empty.txt',
                },
            },
        })
        await proxy.save()
        expect(blobCalls).toEqual([
            {size: 15, type: 'text/csv', filename: 'inline.csv'},
            {size: 0, type: 'text/plain', filename: 'empty.txt'},
        ])
    })
})
