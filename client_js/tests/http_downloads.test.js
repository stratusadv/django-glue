import {afterEach, describe, expect, test} from "bun:test"
import "./setup"
import GlueConfig from "../src/config"
import {GlueProxyError} from "../src/errors"
import GlueHttp from "../src/http"

const originalFetch = globalThis.fetch
const originalCreateObjectURL = URL.createObjectURL
const originalRevokeObjectURL = URL.revokeObjectURL
const originalCreateElement = document.createElement.bind(document)

afterEach(() => {
    globalThis.fetch = originalFetch
    URL.createObjectURL = originalCreateObjectURL
    URL.revokeObjectURL = originalRevokeObjectURL
    document.createElement = originalCreateElement
})

describe('GlueHttp blob, download, and same-origin helpers', () => {
    test('assertSameOriginUrl allows same-origin and relative URLs and rejects cross-origin or unsafe URLs', () => {
        happyDOM.setURL('https://app.example.com/dashboard/')
        const http = new GlueHttp(new GlueConfig())

        expect(() => http.assertSameOriginUrl('/exports/report.csv')).not.toThrow()
        expect(() => http.assertSameOriginUrl('https://app.example.com/exports/report.csv')).not.toThrow()

        expect(() => http.assertSameOriginUrl('https://evil.example.com/report.csv')).toThrow(GlueProxyError)
        expect(() => http.assertSameOriginUrl('//evil.example.com/report.csv')).toThrow(GlueProxyError)
        expect(() => http.assertSameOriginUrl('javascript:alert(1)')).toThrow(GlueProxyError)
        expect(() => http.assertSameOriginUrl('data:text/plain,hello')).toThrow(GlueProxyError)
        expect(() => http.assertSameOriginUrl('')).toThrow(GlueProxyError)
    })

    test('blob() enforces same-origin and returns a Blob response', async () => {
        happyDOM.setURL('https://app.example.com/')
        let fetched = false
        globalThis.fetch = async () => {
            fetched = true
            return new Response('pdf-bytes', {
                status: 200,
                headers: {'Content-Type': 'application/pdf'},
            })
        }
        const http = new GlueHttp(new GlueConfig())

        await expect(http.getBlob('https://other.example.com/file.pdf')).rejects.toBeInstanceOf(GlueProxyError)
        expect(fetched).toBeFalse()

        const result = await http.getBlob('/files/report.pdf')
        expect(result.ok).toBeTrue()
        expect(result.payload).toBe('')
        expect(result.data).toBeInstanceOf(Blob)
        expect(await result.data.text()).toBe('pdf-bytes')
    })

    test('download() parses RFC 5987 filename* and filename= headers and triggers anchor download', async () => {
        happyDOM.setURL('https://app.example.com/')
        const createdUrls = []
        const revokedUrls = []
        const clickedAnchors = []

        URL.createObjectURL = blob => {
            const url = `blob:mock-${createdUrls.length + 1}`
            createdUrls.push({url, size: blob.size})
            return url
        }
        URL.revokeObjectURL = url => revokedUrls.push(url)
        document.createElement = tagName => {
            const element = originalCreateElement(tagName)
            if (tagName.toLowerCase() === 'a') {
                element.click = () => {
                    clickedAnchors.push({href: element.href, download: element.download})
                }
            }
            return element
        }

        const http = new GlueHttp(new GlueConfig())

        // RFC 5987 filename* takes precedence over filename=.
        globalThis.fetch = async () => new Response('csv', {
            status: 200,
            headers: {
                'Content-Disposition': "attachment; filename=\"fallback.csv\"; filename*=UTF-8''my%20report%20%28Q1%29.csv",
            },
        })
        const first = await http.download('/export/1/')
        expect(first.filename).toBe('my report (Q1).csv')

        // Strips directory traversal from quoted filename=.
        globalThis.fetch = async () => new Response('txt', {
            status: 200,
            headers: {
                'Content-Disposition': 'attachment; filename="../../etc/passwd.txt"',
            },
        })
        const second = await http.download('/export/2/')
        expect(second.filename).toBe('passwd.txt')

        // Falls back to URL path segment when header is absent.
        globalThis.fetch = async () => new Response('bin', {status: 200})
        const third = await http.download('/media/archive.zip')
        expect(third.filename).toBe('archive.zip')

        // Explicit filename option wins.
        const fourth = await http.download('/export/4/', {filename: 'custom.json'})
        expect(fourth.filename).toBe('custom.json')

        expect(clickedAnchors).toEqual([
            {href: 'blob:mock-1', download: 'my report (Q1).csv'},
            {href: 'blob:mock-2', download: 'passwd.txt'},
            {href: 'blob:mock-3', download: 'archive.zip'},
            {href: 'blob:mock-4', download: 'custom.json'},
        ])
        expect(revokedUrls).toEqual(['blob:mock-1', 'blob:mock-2', 'blob:mock-3', 'blob:mock-4'])
    })

    test('base64ToBlob decodes base64 payloads into a typed Blob', async () => {
        const http = new GlueHttp(new GlueConfig())
        const encoded = btoa('Hello, Glue!')
        const blob = http.base64ToBlob(`\n${encoded}\n`, 'text/plain')

        expect(blob).toBeInstanceOf(Blob)
        expect(blob.type).toBe('text/plain')
        expect(await blob.text()).toBe('Hello, Glue!')

        const fallbackType = http.base64ToBlob(encoded)
        expect(fallbackType.type).toBe('application/octet-stream')
    })
})
