import { GlueRequestBatch } from "./batch"
import type GlueConfig from "./config"
import type { GlueHttpErrorContext, GlueRequestContext } from "./config"
import { GlueHttpReachability } from "./reachability"
import type {
    GlueHttpStatus,
    GlueHttpStatusListener,
    GlueHttpStatusState,
} from "./reachability"
import {
    assertSameOriginUrl,
    base64ToBlob,
    filenameFromUrl,
    parseContentDispositionFilename,
    triggerBlobDownload,
} from "./downloads"
import type { GlueDownloadOptions, GlueDownloadResult } from "./downloads"
import {
    GlueHttpError,
    GlueNetworkError,
    GlueTimeoutError,
    GlueTransportError,
} from "./errors"
import { serializeValue, shouldJsonSerializePostData } from "./utils"
import type {
    GlueAttributeCallResponse,
    GlueChildSubmission,
    GlueErrorData,
    GlueReceiverEntry,
    GlueRequestEntry,
    GlueSubmittedForm,
} from "./wire"

interface GlueRequestOptions {
    method?: string
    headers?: Record<string, string>
    contentType?: string | null
    payload?: unknown
    body?: unknown
    csrfProtected?: boolean
    credentials?: RequestCredentials
    timeoutSeconds?: number
    signal?: AbortSignal | null
    responseType?: 'auto' | 'blob'
}

interface GlueHttpResponse<TData = unknown> {
    ok: boolean
    payload: string
    httpResponse: Response
    data: TData | null
}

type GlueFileValue = File | Blob | FileList | (File | Blob)[]

// Another address refreshed in the same request as the one being called.
interface GlueCompanion {
    address: string
    policyToken: string
}

interface GlueAttributeRequest {
    address: string
    policyToken: string
    updates?: Record<string, unknown>
    attribute?: string | null
    kwargs?: Record<string, unknown>
    reintroduce?: string[] | null
    companions?: GlueCompanion[]
    mounted?: string[]
    htmlHash?: string | null
    childSubmissions?: Record<string, GlueChildSubmission> | null
    receivers?: GlueReceiverRequest[]
    signal?: AbortSignal | null
    batch?: GlueRequestBatch | null
    onBatchSettled?: () => void
}

// A receiver the request names (ADR 044). One with files to upload is left
// out: its caller then delivers to it with a request of its own.
type GlueReceiverRequest = Pick<
    GlueAttributeRequest,
    'address' | 'policyToken' | 'updates' | 'mounted' | 'htmlHash' | 'childSubmissions'
>

type GlueAttributeResponse = GlueHttpResponse<GlueAttributeCallResponse>

function isReadableStream(value: unknown): boolean {
    return typeof ReadableStream !== 'undefined' && value instanceof ReadableStream
}

class GlueHttp {
    _config: GlueConfig
    _reachability: GlueHttpReachability

    constructor(config: GlueConfig) {
        this._config = config
        this._reachability = new GlueHttpReachability(this._config)
    }

    get status(): GlueHttpStatus {
        return this._reachability.status
    }

    get online(): boolean {
        return this._reachability.online
    }

    get offline(): boolean {
        return this._reachability.offline
    }

    get lastError(): unknown {
        return this._reachability.lastError
    }

    onStatusChange(listener: GlueHttpStatusListener): () => boolean {
        return this._reachability.onStatusChange(listener)
    }

    onReconnect(listener: GlueHttpStatusListener): () => boolean {
        return this._reachability.onReconnect(listener)
    }

    ping(): Promise<boolean> {
        return this._reachability.ping()
    }

    markOnline(): void {
        this._reachability.markOnline()
    }

    markOffline(error: unknown = null): void {
        this._reachability.markOffline(error)
    }

    destroy(): void {
        this._reachability.destroy()
    }

    getCookie(name: string): string | null {
        if (document?.cookie !== '') {
            const cookies = document.cookie.split(';').map(cookie => cookie.trim())
            for (const cookie of cookies) {
                if (cookie.substring(0, name.length + 1) === `${name}=`) {
                    return decodeURIComponent(cookie.substring(name.length + 1))
                }
            }
        }
        return null
    }

    assertSameOriginUrl(url: string): void {
        assertSameOriginUrl(url)
    }

    async sendRequest<TData = unknown>(url: string, requestOptions: GlueRequestOptions = {}): Promise<GlueHttpResponse<TData>> {
        const handleAttemptError = async (
            error: GlueHttpError | GlueTransportError,
            request: GlueRequestContext,
            attempt: number,
        ): Promise<GlueHttpResponse<TData>> => {
            const errorHooks = this._config.http.getErrorHooks()
            if (!errorHooks.length) {
                throw error
            }

            const rawBody = requestOptions.payload ?? requestOptions.body
            const canRetry = (
                attempt < this._config.http.maxRetries &&
                !isReadableStream(rawBody) &&
                !isReadableStream(request.body) &&
                !requestOptions.signal?.aborted
            )

            let retriedPromise: Promise<GlueHttpResponse<TData>> | null = null
            const retry = async (): Promise<GlueHttpResponse<TData>> => {
                if (!canRetry) {
                    throw error
                }
                if (!retriedPromise) {
                    retriedPromise = executeAttempt(attempt + 1)
                }
                return await retriedPromise
            }

            const context: GlueHttpErrorContext<TData> = {
                error,
                request,
                attempt,
                retry,
            }

            for (const hook of errorHooks) {
                const result = await hook(context as GlueHttpErrorContext)
                if (result && typeof result === 'object' && 'httpResponse' in result) {
                    return result as GlueHttpResponse<TData>
                }
            }

            if (retriedPromise) {
                return await retriedPromise
            }

            throw error
        }

        const executeAttempt = async (attempt: number): Promise<GlueHttpResponse<TData>> => {
            const controller = new AbortController()
            const onCallerAbort = () => controller.abort(requestOptions.signal?.reason)
            if (requestOptions.signal?.aborted) {
                controller.abort(requestOptions.signal.reason)
            } else {
                requestOptions.signal?.addEventListener('abort', onCallerAbort, { once: true })
            }

            try {
                const headers: Record<string, string> = {}
                for (const [key, value] of Object.entries(requestOptions.headers || {})) {
                    if (value !== null && value !== undefined) {
                        headers[key] = value
                    }
                }
                const method = requestOptions.method || 'GET'
                let contentType = requestOptions.contentType
                let payload = requestOptions.payload ?? requestOptions.body
                let csrfProtected = requestOptions.csrfProtected

                if (method === 'GET') {
                    contentType = null
                    payload = null
                    csrfProtected = false
                }

                if (contentType && contentType !== 'multipart/form-data') {
                    headers['Content-Type'] = contentType
                }

                if (contentType === 'application/json' && payload) {
                    payload = shouldJsonSerializePostData(payload)
                        ? JSON.stringify(payload)
                        : payload
                }

                if (csrfProtected !== false) {
                    const csrfToken = this.getCookie(this._config.csrfCookieName)
                    if (csrfToken !== null) {
                        headers['X-CSRFToken'] = csrfToken
                    }
                }

                const request: GlueRequestContext = {
                    url,
                    method,
                    headers,
                    body: payload as BodyInit | null | undefined,
                    timeoutSeconds: requestOptions.timeoutSeconds ?? this._config.requestTimeoutSeconds,
                    signal: controller.signal,
                }
                if (requestOptions.credentials !== undefined) {
                    request.credentials = requestOptions.credentials
                }

                const configured = this._config.http.applyBeforeRequest(request)
                if (configured) {
                    await configured
                }
                if (controller.signal.aborted) {
                    throw controller.signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
                }

                const requestHeaders: Record<string, string> = {}
                for (const [key, value] of Object.entries(request.headers || {})) {
                    if (value !== null && value !== undefined) {
                        requestHeaders[key] = value
                    }
                }

                const fetchInit: RequestInit = {
                    method: request.method,
                    body: request.body,
                    headers: requestHeaders,
                    signal: controller.signal,
                }
                if (request.credentials !== undefined) {
                    fetchInit.credentials = request.credentials
                }

                let timedOut = false
                const timeoutId = setTimeout(() => {
                    timedOut = true
                    controller.abort()
                }, request.timeoutSeconds * 1000)

                try {
                    const readTimedOrNetwork = async <T>(operation: () => Promise<T>): Promise<T> => {
                        try {
                            return await operation()
                        } catch (error) {
                            clearTimeout(timeoutId)
                            if (timedOut) {
                                const timeoutError = new GlueTimeoutError(
                                    `Request to ${request.url} timed out after ${request.timeoutSeconds}s.`,
                                    request.timeoutSeconds,
                                    { cause: error },
                                )
                                this._reachability.markOffline(timeoutError)
                                throw timeoutError
                            }
                            if (controller.signal.aborted) {
                                throw error
                            }
                            if (error instanceof TypeError) {
                                const networkError = new GlueNetworkError(error.message, { cause: error })
                                this._reachability.markOffline(networkError)
                                throw networkError
                            }
                            throw error
                        }
                    }

                    let response: Response
                    try {
                        response = await fetch(request.url, fetchInit)
                    } catch (error) {
                        clearTimeout(timeoutId)
                        if (timedOut) {
                            const timeoutError = new GlueTimeoutError(
                                `Request to ${request.url} timed out after ${request.timeoutSeconds}s.`,
                                request.timeoutSeconds,
                                { cause: error },
                            )
                            this._reachability.markOffline(timeoutError)
                            return await handleAttemptError(timeoutError, request, attempt)
                        }
                        if (controller.signal.aborted) {
                            throw error
                        }
                        const networkError = new GlueNetworkError(
                            error instanceof Error ? error.message : 'Network request failed.',
                            { cause: error },
                        )
                        this._reachability.markOffline(networkError)
                        return await handleAttemptError(networkError, request, attempt)
                    }

                    try {
                        response = await readTimedOrNetwork(
                            () => this._config.http.applyAfterResponse(response, request),
                        )

                        if (!response.ok) {
                            const httpError = await readTimedOrNetwork(() => this._buildRequestError(response))
                            if (httpError.status >= 500) {
                                this._reachability.markOffline(httpError)
                            } else {
                                this._reachability.markOnline()
                            }
                            clearTimeout(timeoutId)
                            return await handleAttemptError(httpError, request, attempt)
                        }

                        if (requestOptions.responseType === 'blob') {
                            const blob = await readTimedOrNetwork(() => response.blob())
                            this._reachability.markOnline()
                            return {
                                ok: response.ok,
                                payload: '',
                                httpResponse: response,
                                data: blob as TData,
                            }
                        }

                        const isJson = (response.headers.get('Content-Type') || '').includes('json')
                        const payload = await readTimedOrNetwork(() => response.clone().text())
                        const parsedData = isJson ? await readTimedOrNetwork(() => response.json()) : null
                        this._reachability.markOnline()
                        return {
                            ok: response.ok,
                            payload,
                            httpResponse: response,
                            data: parsedData,
                        }
                    } catch (error) {
                        if (error instanceof GlueTransportError) {
                            return await handleAttemptError(error, request, attempt)
                        }
                        throw error
                    }
                } finally {
                    clearTimeout(timeoutId)
                }
            } finally {
                requestOptions.signal?.removeEventListener('abort', onCallerAbort)
            }
        }

        return await executeAttempt(0)
    }

    async get<TData = unknown>(url: string, params?: unknown, headers: Record<string, string> = {}) {
        return await this.sendRequest<TData>(url, {
            payload: params,
            headers: headers,
        })
    }

    async postJson<TData = unknown>(url: string, data: unknown, headers: Record<string, string> = {}, csrfProtected = true) {
        return await this.sendRequest<TData>(url, {
            payload: data,
            method: 'POST',
            headers: headers,
            contentType: 'application/json',
            csrfProtected,
        })
    }

    async postForm<TData = unknown>(
        url: string,
        data: FormData,
        headers: Record<string, string> = {},
        csrfProtected = true,
        signal: AbortSignal | null = null,
    ) {
        return await this.sendRequest<TData>(url, {
            payload: data,
            method: 'POST',
            contentType: 'multipart/form-data',
            headers: headers,
            csrfProtected,
            signal,
        })
    }

    async getBlob(url: string, requestOptions: GlueRequestOptions = {}): Promise<GlueHttpResponse<Blob>> {
        this.assertSameOriginUrl(url)
        return await this.sendRequest<Blob>(url, {
            ...requestOptions,
            responseType: 'blob',
        })
    }

    async download(url: string, optionsOrFilename: string | GlueDownloadOptions = {}): Promise<GlueDownloadResult> {
        const options: GlueDownloadOptions = typeof optionsOrFilename === 'string'
            ? { filename: optionsOrFilename }
            : optionsOrFilename
        const { filename: explicitFilename, ...requestOptions } = options
        const response = await this.getBlob(url, requestOptions)
        const blob = response.data as Blob
        const headerFilename = parseContentDispositionFilename(
            response.httpResponse.headers.get('Content-Disposition'),
        )
        const filename = explicitFilename || headerFilename || filenameFromUrl(url) || 'download'
        this.triggerBlobDownload(blob, filename)
        return { blob, filename, response }
    }

    triggerBlobDownload(blob: Blob, filename = 'download'): void {
        triggerBlobDownload(blob, filename)
    }

    base64ToBlob(contentBase64: string, contentType = 'application/octet-stream'): Blob {
        return base64ToBlob(contentBase64, contentType)
    }

    async sendAttributeRequest({
        address,
        policyToken,
        updates = {},
        attribute = null,
        kwargs = {},
        reintroduce = null,
        companions = [],
        mounted = [],
        htmlHash = null,
        childSubmissions = null,
        receivers = [],
        signal = null,
        batch = null,
        onBatchSettled,
    }: GlueAttributeRequest): Promise<GlueAttributeResponse> {
        const { files, data } = this._extractFiles(serializeValue(updates) as Record<string, unknown>)

        const entry: GlueRequestEntry = {
            address,
            policy_token: policyToken,
            updates: data,
        }
        if (attribute !== null) {
            const extractedKwargs = this._extractFiles(kwargs, { preserveEmptyObjects: true })
            Object.entries(extractedKwargs.files).forEach(([key, fileValue]) => {
                files[`call_kwargs.${key}`] = fileValue
            })
            entry.call = { attribute, kwargs: extractedKwargs.data }
        }
        if (reintroduce) entry.reintroduce = reintroduce
        if (mounted.length) entry.mounted = mounted
        if (htmlHash) entry.html_hash = htmlHash
        if (childSubmissions) {
            const extracted = this._extractChildSubmissionFiles(childSubmissions)
            Object.assign(files, extracted.files)
            entry.child_submissions = extracted.data
        }
        const receiverEntries = receivers.flatMap((receiver): GlueReceiverEntry[] => {
            const extracted = this._extractFiles(serializeValue(receiver.updates || {}) as Record<string, unknown>)
            if (Object.keys(extracted.files).length) return []
            const receiverEntry: GlueReceiverEntry = {
                address: receiver.address,
                policy_token: receiver.policyToken,
                updates: extracted.data,
            }
            if (receiver.mounted?.length) receiverEntry.mounted = receiver.mounted
            if (receiver.htmlHash) receiverEntry.html_hash = receiver.htmlHash
            if (receiver.childSubmissions) {
                const childExtracted = this._extractChildSubmissionFiles(receiver.childSubmissions)
                if (Object.keys(childExtracted.files).length) return []
                receiverEntry.child_submissions = childExtracted.data
            }
            return [receiverEntry]
        })
        if (receiverEntries.length) entry.receivers = receiverEntries
        const entries = [entry, ...companions.map(companion => ({
            address: companion.address,
            policy_token: companion.policyToken,
            updates: {},
        }))]

        // A request with files travels alone, as does one its batch refuses.
        if (!batch?.accepts(entries) || Object.keys(files).length) {
            onBatchSettled?.()
            return await this._postEntries(entries, files, signal)
        }
        const pending = batch.add(entries)
        onBatchSettled?.()
        return await pending
    }

    async _postEntries(
        entries: GlueRequestEntry[],
        files: Record<string, GlueFileValue>,
        signal: AbortSignal | null,
    ): Promise<GlueAttributeResponse> {
        const formData = new FormData()
        formData.append('objects', JSON.stringify(entries))

        Object.entries(files).forEach(([key, value]) => {
            if (value instanceof FileList) {
                Array.from(value).forEach(file => formData.append(key, file))
            } else if (Array.isArray(value)) {
                value.forEach(file => formData.append(key, file))
            } else {
                formData.append(key, value)
            }
        })

        return await this.postForm(this._config.attributeUrlPath, formData, {}, true, signal)
    }

    _extractFiles(
        obj: Record<string, unknown> | null | undefined,
        { preserveEmptyObjects = false }: { preserveEmptyObjects?: boolean } = {},
    ) {
        const files: Record<string, GlueFileValue> = {}
        const data: Record<string, unknown> = {}

        const isFileValue = (value: unknown): value is File | Blob | FileList =>
            value instanceof File ||
            value instanceof Blob ||
            value instanceof FileList

        const extractArrayItem = (item: unknown): unknown => {
            if (typeof item === 'function') return undefined
            if (item instanceof Date) return item.toISOString()
            if (Array.isArray(item)) return item.map(extractArrayItem)
            if (item && typeof item === 'object') {
                return this._extractFiles(item as Record<string, unknown>, { preserveEmptyObjects }).data
            }
            return item
        }

        const extractFromValue = (value: unknown, key: string): unknown => {
            if (typeof value === 'function') {
                return undefined
            }

            if (value instanceof Date) {
                return value.toISOString()
            }

            if (isFileValue(value)) {
                files[key] = value
                return undefined
            }

            if (Array.isArray(value)) {
                const hasFiles = value.some(item => item instanceof File || item instanceof Blob)
                if (!hasFiles) {
                    return preserveEmptyObjects ? value.map(extractArrayItem) : value
                }
                files[key] = value.filter(item => item instanceof File || item instanceof Blob)
                const nonFiles = value.filter(item => !(item instanceof File || item instanceof Blob))
                return nonFiles.length > 0 ? nonFiles : undefined
            }

            if (value && typeof value === 'object') {
                const nested = this._extractFiles(value as Record<string, unknown>, { preserveEmptyObjects })
                const hadNestedFiles = Object.keys(nested.files).length > 0
                Object.entries(nested.files).forEach(([nestedKey, fileValue]) => {
                    files[`${key}.${nestedKey}`] = fileValue
                })
                if (Object.keys(nested.data).length > 0) {
                    return nested.data
                }
                return preserveEmptyObjects && !hadNestedFiles ? {} : undefined
            }

            return value
        }

        Object.entries(obj || {}).forEach(([key, value]) => {
            const wrapped = value && typeof value === 'object' ? (value as { value?: unknown }).value : undefined
            if (isFileValue(wrapped)) {
                files[key] = wrapped
                return
            }

            const extracted = extractFromValue(value, key)
            if (extracted !== undefined) {
                data[key] = extracted
            }
        })

        return { files, data }
    }

    _childSubmissionFileKey(path: string, fieldKey: string, rowKey?: string): string {
        return rowKey === undefined
            ? `child_submissions.${path}.${fieldKey}`
            : `child_submissions.${path}.forms.${rowKey}.${fieldKey}`
    }

    _extractChildSubmissionFiles(childSubmissions: Record<string, GlueChildSubmission>) {
        const files: Record<string, GlueFileValue> = {}
        const data: Record<string, GlueChildSubmission> = {}

        Object.entries(childSubmissions).forEach(([path, submission]) => {
            const extracted = this._extractFiles(
                serializeValue(submission.updates || {}) as Record<string, unknown>,
            )
            Object.entries(extracted.files).forEach(([fieldKey, fileValue]) => {
                files[this._childSubmissionFileKey(path, fieldKey)] = fileValue
            })

            const extractedSubmission: GlueChildSubmission = {
                policy_token: submission.policy_token,
                updates: extracted.data,
            }

            if (submission.forms) {
                const forms: Record<string, GlueSubmittedForm> = {}
                Object.entries(submission.forms).forEach(([rowKey, row]) => {
                    const rowExtracted = this._extractFiles(
                        serializeValue(row.updates || {}) as Record<string, unknown>,
                    )
                    Object.entries(rowExtracted.files).forEach(([fieldKey, fileValue]) => {
                        files[this._childSubmissionFileKey(path, fieldKey, rowKey)] = fileValue
                    })
                    forms[rowKey] = {
                        policy_token: row.policy_token,
                        updates: rowExtracted.data,
                    }
                })
                extractedSubmission.forms = forms
            }

            data[path] = extractedSubmission
        })

        return { files, data }
    }

    async _buildRequestError(response: Response): Promise<GlueHttpError> {
        const body = await response.text()
        let payload: { result?: { error?: GlueErrorData }, error?: GlueErrorData } | null = null

        try {
            payload = JSON.parse(body)
        } catch (_) {
            // Non-Glue failures may still be plain text.
        }

        const errorData = payload?.result?.error || payload?.error
        return new GlueHttpError({
            message: errorData?.message || body,
            status: response.status,
            code: errorData?.code,
            payload: errorData || null,
            responseBody: body,
        })
    }
}

export type {
    GlueAttributeRequest,
    GlueAttributeResponse,
    GlueCompanion,
    GlueDownloadOptions,
    GlueDownloadResult,
    GlueHttpResponse,
    GlueHttpStatus,
    GlueHttpStatusListener,
    GlueHttpStatusState,
    GlueReceiverRequest,
    GlueRequestOptions,
}
export { GlueRequestBatch }
export default GlueHttp
