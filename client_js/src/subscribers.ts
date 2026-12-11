class GlueSubscriberSet<TPayload> {
    _handlers: Set<(payload: TPayload) => void>
    _label: string

    constructor(label: string) {
        this._handlers = new Set()
        this._label = label
    }

    get size(): number {
        return this._handlers.size
    }

    get first(): ((payload: TPayload) => void) | null {
        return this._handlers.values().next().value ?? null
    }

    subscribe(callback: ((payload: TPayload) => void) | null): () => boolean {
        if (callback === null) {
            this._handlers.clear()
            return () => false
        }
        if (typeof callback !== 'function') {
            throw new TypeError(`Glue ${this._label} callback must be a function or null.`)
        }
        this._handlers.add(callback)
        return () => this._handlers.delete(callback)
    }

    clear(): void {
        this._handlers.clear()
    }

    emit(payload: TPayload): boolean {
        if (this._handlers.size === 0) return false
        for (const handler of [...this._handlers]) {
            try {
                handler(payload)
            } catch (error) {
                console.error(error)
            }
        }
        return true
    }
}

export default GlueSubscriberSet

