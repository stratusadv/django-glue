import type {GlueAttributeResponse} from "./http"
import type {GlueRequestEntry, GlueResponseEntry} from "./wire"

interface GlueBatchTransport {
    _postEntries(
        entries: GlueRequestEntry[],
        files: Record<string, never>,
        signal: AbortSignal | null,
    ): Promise<GlueAttributeResponse>
}

interface GluePendingRequest {
    entries: GlueRequestEntry[]
    resolve: (response: GlueAttributeResponse) => void
    reject: (error: unknown) => void
}

// Collects attribute requests into one POST and hands each caller its own share
// of the response (ADR 025). In fixed-size mode (`size` is a number), it sends
// when `size` requests arrive or on the next task. In dynamic mode (`size` is
// null), callers hold open reservations with `reserve()`/`settleReservation()`
// and call `close()` once all participants have decided.
class GlueRequestBatch {
    _http: GlueBatchTransport
    _size: number | null
    _pending: GluePendingRequest[]
    _timer: ReturnType<typeof setTimeout> | null
    _sent: boolean
    _reservations: number
    _closed: boolean

    constructor(http: GlueBatchTransport, size: number | null = null) {
        this._http = http
        this._size = size
        this._pending = []
        this._timer = null
        this._sent = false
        this._reservations = 0
        this._closed = false
    }

    get isOpen(): boolean {
        return !this._sent && !this._closed
    }

    reserve(): this {
        if (this._sent || this._closed) return this
        this._reservations += 1
        if (this._timer !== null) {
            clearTimeout(this._timer)
            this._timer = null
        }
        return this
    }

    settleReservation(): this {
        if (this._reservations > 0) {
            this._reservations -= 1
        }
        this._maybeFlush()
        return this
    }

    close(): this {
        this._closed = true
        this._maybeFlush()
        return this
    }

    // A batch takes no request after it is sent (or closed with no open
    // reservations), and never two entries for one address, which the endpoint
    // rejects as a whole.
    accepts(entries: GlueRequestEntry[]): boolean {
        if (this._sent || (this._closed && this._reservations === 0)) return false
        const addresses = new Set(this._pending.flatMap(item => item.entries.map(entry => entry.address)))
        return entries.every(entry => !addresses.has(entry.address))
    }

    add(entries: GlueRequestEntry[]): Promise<GlueAttributeResponse> {
        return new Promise((resolve, reject) => {
            this._pending.push({entries, resolve, reject})
            this._maybeFlush()
        })
    }

    _maybeFlush(): void {
        if (this._sent || this._reservations > 0) return
        if (this._closed) {
            void this._send()
            return
        }
        if (this._size !== null && this._pending.length >= this._size) {
            void this._send()
            return
        }
        if (this._pending.length > 0 && this._timer === null) {
            this._timer = setTimeout(() => {
                this._timer = null
                if (!this._sent && this._reservations === 0) {
                    void this._send()
                }
            }, 0)
        }
    }

    async _send(): Promise<void> {
        if (this._sent) return
        if (this._timer !== null) {
            clearTimeout(this._timer)
            this._timer = null
        }
        this._sent = true
        const pending = this._pending
        if (!pending.length) return
        try {
            const response = await this._http._postEntries(pending.flatMap(item => item.entries), {}, null)
            // The response lists each requested entry followed by the
            // children it introduced; hand each caller its own run.
            const owners = new Map(pending.flatMap((item, index) => (
                item.entries.map((entry): [string, number] => [entry.address, index])
            )))
            const shares: GlueResponseEntry[][] = pending.map(() => [])
            let owner = 0
            ;(response.data?.objects || []).forEach(object => {
                owner = owners.get(object?.address) ?? owner
                shares[owner].push(object)
            })
            pending.forEach((item, index) => item.resolve({
                ...response,
                data: {...response.data, objects: shares[index]},
            }))
        } catch (error) {
            pending.forEach(item => item.reject(error))
        }
    }
}

export type {GlueBatchTransport}
export {GlueRequestBatch}
export default GlueRequestBatch

