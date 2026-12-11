import {GlueProxyError} from "./errors"
import type {GlueHttpResponse, GlueRequestOptions} from "./http"

interface GlueDownloadOptions extends GlueRequestOptions {
    filename?: string
}

interface GlueDownloadResult {
    blob: Blob
    filename: string
    response: GlueHttpResponse<Blob>
}

function sanitizeFilename(name: string): string | null {
    const base = name.trim().split(/[\\/]/).pop()?.trim() || ''
    return base || null
}

function parseContentDispositionFilename(header: string | null): string | null {
    if (!header) return null

    const extMatch = header.match(/(?:^|;)\s*filename\*\s*=\s*(?:"([^"]*)"|([^;]+))/i)
    if (extMatch) {
        const rawExt = (extMatch[1] ?? extMatch[2] ?? '').trim()
        const parts = rawExt.split("'")
        const encoded = parts.length >= 3 ? parts.slice(2).join("'") : rawExt
        let decoded = encoded
        try {
            decoded = decodeURIComponent(encoded)
        } catch {
            // Fall back to raw value if percent-encoding is malformed.
        }
        const sanitized = sanitizeFilename(decoded)
        if (sanitized) return sanitized
    }

    const basicMatch = header.match(/(?:^|;)\s*filename\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^;]+))/i)
    if (basicMatch) {
        const raw = basicMatch[1] !== undefined
            ? basicMatch[1].replace(/\\(.)/g, '$1')
            : (basicMatch[2] ?? '').trim()
        const sanitized = sanitizeFilename(raw)
        if (sanitized) return sanitized
    }

    return null
}

function filenameFromUrl(url: string): string | null {
    try {
        const parsed = new URL(url, 'http://glue.invalid')
        const segment = parsed.pathname.split('/').pop() || ''
        if (!segment) return null
        return sanitizeFilename(decodeURIComponent(segment))
    } catch {
        return null
    }
}

function assertSameOriginUrl(url: string): void {
    const trimmed = String(url ?? '').trim()
    if (!trimmed) {
        throw new GlueProxyError('Download URL must be a non-empty string.')
    }
    const hasWindowOrigin = (
        typeof window !== 'undefined' &&
        Boolean(window.location?.origin) &&
        window.location.origin !== 'null'
    )
    const baseOrigin = hasWindowOrigin ? window.location.origin : 'http://glue.invalid'
    const baseHref = hasWindowOrigin ? (window.location.href || baseOrigin) : baseOrigin

    let parsed: URL
    try {
        parsed = new URL(trimmed, baseHref)
    } catch {
        throw new GlueProxyError(`Invalid download URL "${url}".`)
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new GlueProxyError(`Unsupported download URL protocol "${parsed.protocol}" for "${url}".`)
    }
    if (parsed.origin !== baseOrigin) {
        throw new GlueProxyError(`Cross-origin URL "${url}" is not allowed.`)
    }
}

function resolveDownloadFilename(
    url: string,
    response: GlueHttpResponse<Blob>,
    explicitFilename?: string,
): string {
    const headerFilename = parseContentDispositionFilename(
        response.httpResponse.headers.get('Content-Disposition'),
    )
    return explicitFilename || headerFilename || filenameFromUrl(url) || 'download'
}

function triggerBlobDownload(blob: Blob, filename = 'download'): void {
    if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
        return
    }
    const objectUrl = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = objectUrl
    anchor.download = filename
    anchor.style.display = 'none'
    document.body?.appendChild(anchor)
    try {
        anchor.click()
    } finally {
        anchor.remove()
        URL.revokeObjectURL?.(objectUrl)
    }
}

function base64ToBlob(contentBase64: string, contentType = 'application/octet-stream'): Blob {
    const binary = atob(contentBase64.replace(/\s+/g, ''))
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index++) {
        bytes[index] = binary.charCodeAt(index)
    }
    return new Blob([bytes], {type: contentType || 'application/octet-stream'})
}

export type {GlueDownloadOptions, GlueDownloadResult}
export {
    assertSameOriginUrl,
    base64ToBlob,
    filenameFromUrl,
    parseContentDispositionFilename,
    resolveDownloadFilename,
    triggerBlobDownload,
}
