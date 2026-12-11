import {afterEach, describe, expect, test} from "bun:test"
import "./setup"
import GlueConfig from "../src/config"
import GlueHttp, {GlueRequestBatch} from "../src/http"
import {mockOperationFetch} from "./testUtils"

const originalFetch = globalThis.fetch

afterEach(() => {
    globalThis.fetch = originalFetch
})

describe('Callable file uploads, htmlHash, and dynamic GlueRequestBatch', () => {
    test('extracts files from callable kwargs under call_kwargs.* and sends outside batch', async () => {
        const calls = mockOperationFetch({objects: [{address: 'gorilla#1', result: {ok: true}, effects: {messages: []}}]})
        const http = new GlueHttp(new GlueConfig())
        const batch = new GlueRequestBatch(http, 2)

        const avatar = new File(['avatar-bytes'], 'avatar.png', {type: 'image/png'})
        const doc = new File(['doc-bytes'], 'doc.pdf', {type: 'application/pdf'})
        const statePhoto = new File(['state-bytes'], 'state.png', {type: 'image/png'})
        Object.defineProperty(avatar, Symbol.toStringTag, {value: 'File'})
        Object.defineProperty(doc, Symbol.toStringTag, {value: 'File'})
        Object.defineProperty(statePhoto, Symbol.toStringTag, {value: 'File'})

        await http.sendAttributeRequest({
            address: 'gorilla#1',
            policyToken: 'token-1',
            updates: {photo: statePhoto, name: 'Koko'},
            attribute: 'upload_files',
            kwargs: {
                avatar,
                nested: {document: doc, caption: 'hello'},
                attachments: [avatar, 'keep-string'],
                note: 'done',
            },
            htmlHash: 'hash-abc',
            batch,
        })

        expect(calls).toHaveLength(1)
        const body = calls[0].options.body
        expect(body).toBeInstanceOf(FormData)
        expect(body.get('photo')).toBe(statePhoto)
        expect(body.get('call_kwargs.avatar')).toBe(avatar)
        expect(body.get('call_kwargs.nested.document')).toBe(doc)
        expect(body.getAll('call_kwargs.attachments')).toEqual([avatar])

        const sentEntries = JSON.parse(body.get('objects'))
        expect(sentEntries).toEqual([{
            address: 'gorilla#1',
            policy_token: 'token-1',
            updates: {name: 'Koko'},
            call: {
                attribute: 'upload_files',
                kwargs: {
                    nested: {caption: 'hello'},
                    attachments: ['keep-string'],
                    note: 'done',
                },
            },
            html_hash: 'hash-abc',
        }])
    })

    test('expands FileList in callable kwargs under call_kwargs.<key>', async () => {
        class TestFileList extends Array {}
        const previousFileList = global.FileList
        global.FileList = TestFileList
        const calls = mockOperationFetch()

        try {
            const files = new TestFileList(
                new File(['1'], 'one.txt'),
                new File(['2'], 'two.txt'),
            )
            const http = new GlueHttp(new GlueConfig())
            await http.sendAttributeRequest({
                address: 'gorilla#1',
                policyToken: 'token-1',
                attribute: 'attach',
                kwargs: {uploads: files, label: 'batch'},
            })

            const body = calls[0].options.body
            expect(body.getAll('call_kwargs.uploads')).toHaveLength(2)
            expect(JSON.parse(body.get('objects'))[0].call.kwargs).toEqual({label: 'batch'})
        } finally {
            global.FileList = previousFileList
        }
    })

    test('GlueRequestBatch dynamic mode holds reservations across async work and flushes on close/settle', async () => {
        const calls = mockOperationFetch({
            objects: [
                {address: 'a#1', result: 1},
                {address: 'b#2', result: 2},
            ],
        })
        const http = new GlueHttp(new GlueConfig())
        const batch = new GlueRequestBatch(http)

        batch.reserve()
        batch.reserve()
        batch.close()

        // Batch must still accept entries for open reservations even after close().
        expect(batch.accepts([{address: 'a#1', policy_token: 't1', updates: {}}])).toBeTrue()

        const p1 = http.sendAttributeRequest({address: 'a#1', policyToken: 't1', attribute: '$receive', batch})
        batch.settleReservation()
        await new Promise(resolve => setTimeout(resolve, 15))
        expect(calls).toHaveLength(0)

        const p2 = http.sendAttributeRequest({address: 'b#2', policyToken: 't2', attribute: '$receive', batch})
        batch.settleReservation()

        const [r1, r2] = await Promise.all([p1, p2])
        expect(calls).toHaveLength(1)
        expect(JSON.parse(calls[0].options.body.get('objects')).map(entry => entry.address)).toEqual(['a#1', 'b#2'])
        expect(r1.data.objects).toEqual([{address: 'a#1', result: 1}])
        expect(r2.data.objects).toEqual([{address: 'b#2', result: 2}])
        expect(batch.accepts([{address: 'c#3', policy_token: 't3', updates: {}}])).toBeFalse()
    })

    test('GlueRequestBatch dynamic mode sends nothing when closed with zero pending requests', async () => {
        const calls = mockOperationFetch()
        const http = new GlueHttp(new GlueConfig())
        const batch = new GlueRequestBatch(http)

        batch.reserve()
        batch.settleReservation()
        batch.close()

        await new Promise(resolve => setTimeout(resolve, 10))
        expect(calls).toHaveLength(0)
        expect(batch.accepts([{address: 'a#1', policy_token: 't1', updates: {}}])).toBeFalse()
    })

    test('preserves underscore-prefixed keys and empty plain objects in call.kwargs while stripping file-only objects', async () => {
        const calls = mockOperationFetch()
        const http = new GlueHttp(new GlueConfig())
        const fileOnly = new File(['only'], 'only.txt', {type: 'text/plain'})
        Object.defineProperty(fileOnly, Symbol.toStringTag, {value: 'File'})

        await http.sendAttributeRequest({
            address: 'formset#1',
            policyToken: 'token-1',
            attribute: 'pop',
            kwargs: {
                key: '0',
                initial: {},
                __submitted_forms: {
                    0: {policy_token: 'row-token', updates: {}},
                },
                file_only_group: {fileOnly},
            },
        })

        expect(calls).toHaveLength(1)
        const body = calls[0].options.body
        expect(body.get('call_kwargs.file_only_group.fileOnly')).toBe(fileOnly)
        expect(JSON.parse(body.get('objects'))[0].call).toEqual({
            attribute: 'pop',
            kwargs: {
                key: '0',
                initial: {},
                __submitted_forms: {
                    0: {policy_token: 'row-token', updates: {}},
                },
            },
        })
    })

    test('serializes an empty FileList as [] in call.kwargs without attaching files', async () => {
        const calls = mockOperationFetch()
        const http = new GlueHttp(new GlueConfig())

        class MockFileList {}
        const emptyFiles = new MockFileList()
        emptyFiles.length = 0

        const previousFileList = global.FileList
        global.FileList = MockFileList
        try {
            await http.sendAttributeRequest({
                address: 'comp#1',
                policyToken: 'token-1',
                attribute: 'attach',
                kwargs: {uploads: emptyFiles},
            })

            const body = calls[0].options.body
            expect(body.getAll('call_kwargs.uploads')).toHaveLength(0)
            expect(JSON.parse(body.get('objects'))[0].call.kwargs).toEqual({uploads: []})
        } finally {
            global.FileList = previousFileList
        }
    })
})
