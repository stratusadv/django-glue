import {describe, expect, test} from "bun:test"
import GlueClient from "../src/client"
import {attributeResponse, createEntry} from "./testUtils"

function makeComponentEntry(address = 'card#test') {
    return createEntry({
        policy: {
            name: address,
            namespace: 'component',
            address,
            identity: {component_id: 'test', parameters: {}, ancestors: []},
            attributes: ['render', 'bump'],
            state_snapshot: {},
        },
        static_data: {
            value_attributes: {},
            callables: {
                render: {allowed_arguments: []},
                bump: {allowed_arguments: []},
            },
        },
    })
}

describe('component $onRender, glue:rendered, and html_hash', () => {
    test('picks up data-glue-html-hash from DOM, sends html_hash on $refresh, and omits on explicit render', async () => {
        const client = new GlueClient({objects: [makeComponentEntry()]})
        document.body.innerHTML = `<div data-glue-address="card#test" data-glue-html-hash="hash-v1">v1</div>`
        client.registerComponentsFromDom(document)
        const card = client._registry.getProxy('card#test')

        expect(card._record.lastHtmlHash).toBe('hash-v1')

        const requests = []
        client.http.sendAttributeRequest = async req => {
            requests.push(req)
            if (req.attribute === null) {
                return attributeResponse('card#test', {
                    result: null,
                    html: `<div data-glue-address="card#test">v2</div>`,
                    html_hash: 'hash-v2',
                    effects: {messages: []},
                })
            }
            return attributeResponse('card#test', {
                result: {html: `<div data-glue-address="card#test">v2</div>`},
                effects: {messages: []},
            })
        }

        await card.$refresh()
        expect(requests[0].htmlHash).toBe('hash-v1')
        expect(card._record.lastHtmlHash).toBe('hash-v2')

        await card.render()
        expect(requests[1].htmlHash).toBeUndefined()
    })

    test('$onRender and non-bubbling glue:rendered fire after HTML updates, and skip when html is omitted', async () => {
        const client = new GlueClient({objects: [makeComponentEntry()]})
        document.body.innerHTML = `<div id="wrap"><div data-glue-address="card#test" data-glue-html-hash="hash-v1">v1</div></div>`
        client.registerComponentsFromDom(document)
        const card = client._registry.getProxy('card#test')

        const hookCalls = []
        const domEvents = []
        const parentEvents = []
        const stop = card.$onRender(({element, proxy}) => {
            hookCalls.push([element.textContent, proxy === card])
        })
        card.$el.addEventListener('glue:rendered', event => {
            domEvents.push({
                address: event.detail.$address,
                text: event.detail.element.textContent,
                source: event.source,
                bubbles: event.bubbles,
            })
        })
        document.querySelector('#wrap').addEventListener('glue:rendered', event => {
            parentEvents.push(event)
        })

        client.http.sendAttributeRequest = async () => attributeResponse('card#test', {
            result: null,
            html: `<div data-glue-address="card#test">v2</div>`,
            html_hash: 'hash-v2',
            effects: {messages: []},
        })

        await card.bump()
        expect(hookCalls).toEqual([['v2', true]])
        expect(domEvents).toEqual([{address: 'card#test', text: 'v2', source: card, bubbles: false}])
        expect(parentEvents).toEqual([])

        // Server omits html when html_hash matches -> no $onRender / glue:rendered
        client.http.sendAttributeRequest = async () => attributeResponse('card#test', {
            result: null,
            effects: {messages: []},
        })
        await card.$refresh()
        expect(hookCalls).toHaveLength(1)
        expect(domEvents).toHaveLength(1)

        // Unsubscribe stops future hook callbacks
        stop()
        client.http.sendAttributeRequest = async () => attributeResponse('card#test', {
            result: null,
            html: `<div data-glue-address="card#test">v3</div>`,
            html_hash: 'hash-v3',
            effects: {messages: []},
        })
        await card.bump()
        expect(hookCalls).toHaveLength(1)
        expect(domEvents).toHaveLength(2)

        card.$dispose()
        expect(card._renderListeners.size).toBe(0)
    })
})
