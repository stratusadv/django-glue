import type GlueAddressRecord from "../../runtime/addressRecord"
import type {GlueChoice, GlueRelatedModelChoicesResult} from "../../wire"
import type {GlueValueAttributeOwner} from "./base"
import GlueChoiceAttribute from "./choice"

// A relation's owner serves its choices through a `foreign_key_choices`
// callable, materialized on the proxy when the server declares it, and its
// record's policy names the model or form the choices belong to.
interface GlueRelationAttributeOwner extends GlueValueAttributeOwner {
    _record: GlueAddressRecord
    foreign_key_choices?(kwargs: {
        field_name: string
        search?: string
        offset?: number
    }): Promise<GlueRelatedModelChoicesResult | null | undefined>
}

// The choices every field with the same cache key shares.
interface GlueChoicesCache {
    loaded: boolean
    generation: number
    promise: Promise<GlueChoice[]> | null
    loadMorePromise: Promise<GlueChoice[]> | null
    choices: GlueChoice[]
    offset: number
    hasMore: boolean
    fields: Set<GlueRelationAttribute>
}

function mergeChoiceList(current: GlueChoice[], incoming: GlueChoice[]): GlueChoice[] {
    const merged = [...current]
    incoming.forEach(choice => {
        if (!choice || typeof choice !== 'object') return
        const existing = merged.find(item => item.value === choice.value)
        if (existing) {
            Object.assign(existing, choice)
        } else {
            merged.push(choice)
        }
    })
    return merged
}

function unpackChoicePage(
    result: GlueRelatedModelChoicesResult | null | undefined,
): {normalized: GlueChoice[]; hasMore: boolean} {
    const {results = [], has_more = false} = result || {}
    const normalized = Array.isArray(results) ? results : []
    return {normalized, hasMore: Boolean(has_more) && normalized.length > 0}
}

class GlueRelationAttribute extends GlueChoiceAttribute {
    // Static cache tracks loading state only, not data
    static loadingCache = new Map<string, GlueChoicesCache>()

    declare owner: GlueRelationAttributeOwner
    declare _choices: GlueChoice[] | undefined
    declare _choicesOverridden: boolean | undefined
    declare _hasMoreChoices: boolean | undefined
    declare _isLoadingMoreChoices: boolean | undefined
    declare _searchQuery: string | undefined
    declare _searchChoices: GlueChoice[] | null | undefined
    declare _searchPromise: Promise<GlueChoice[]> | null | undefined
    declare _searchLoadMorePromise: Promise<GlueChoice[]> | null | undefined
    declare _searchGeneration: number | undefined
    declare _searchOffset: number | undefined
    declare _searchHasMoreChoices: boolean | undefined
    declare _retainedSelectedChoice: GlueChoice | undefined

    get choices(): GlueChoice[] {
        if (this._searchQuery) {
            return this._searchChoices || []
        }
        if (this.choice_model_path && !this._choicesOverridden) {
            this.ensureChoices()
        }
        return this._choices || []
    }

    set choices(value: GlueChoice[]) {
        this._choices = value
    }

    // Explicitly assigns this field's choices and keeps them from being
    // clobbered by ensureChoices() -- the choices getter otherwise
    // self-heals from a shared, cache-key-scoped cache on every read
    // (including incidental reads from template re-renders), which
    // silently overwrites anything assigned outside that cache. Use this
    // when a caller (e.g. a glue-callable-backed dependent-choices reload)
    // is the authoritative source for this field's choices right now,
    // instead of the field's own default foreign_key_choices() lookup.
    // Independent of search -- see searchChoices()/clearSearch(), which
    // hold their own results and leave this override alone.
    overrideChoices(choices: GlueChoice[]): GlueChoice[] {
        this._choices = Array.isArray(choices) ? choices : []
        this._choicesOverridden = true
        this._hasMoreChoices = false
        this._isLoadingMoreChoices = false
        return this._choices
    }

    // Reverts to the default cache-backed behavior -- the next read of
    // `choices` calls ensureChoices() again as normal.
    clearChoicesOverride(): void {
        this._choicesOverridden = false
    }

    get pk(): unknown {
        const value = this.value
        if (value && typeof value === 'object') {
            return (value as {value?: unknown}).value
        }
        return value
    }

    set pk(value: unknown) {
        this.value = value
    }

    get selectedChoice(): GlueChoice | undefined {
        const pk = this.pk
        if (pk == null) return undefined

        const loaded = (this.choices || []).find(choice => String(choice.value) === String(pk))
        if (loaded) return loaded

        if (
            this._retainedSelectedChoice
            && String(this._retainedSelectedChoice.value) === String(pk)
        ) {
            return this._retainedSelectedChoice
        }

        // selected_choice presentation seeds the current value of a searchable
        // relation before the user has issued a query.
        if (this.selected_choice && String(this.selected_choice.value) === String(pk)) {
            return this.selected_choice
        }

        return undefined
    }

    get isSearchingChoices(): boolean {
        return Boolean(this._searchPromise)
    }

    get hasMoreChoices(): boolean {
        if (this._searchQuery) {
            return Boolean(this._searchHasMoreChoices)
        }
        if (this._choicesOverridden) {
            return false
        }
        return Boolean(this._hasMoreChoices)
    }

    get isLoadingMoreChoices(): boolean {
        if (this._searchQuery) {
            return Boolean(this._searchLoadMorePromise)
        }
        if (this._choicesOverridden) {
            return false
        }
        return Boolean(this._isLoadingMoreChoices)
    }

    ensureChoices(): Promise<GlueChoice[]> {
        const cacheKey = this._getChoicesCacheKey()
        const cache = this._getOrCreateCache(cacheKey)
        cache.fields.add(this)

        if (this._choices !== cache.choices) {
            this._choices = cache.choices
        }
        if (Boolean(this._hasMoreChoices) !== cache.hasMore) {
            this._hasMoreChoices = cache.hasMore
        }
        const loadingMore = Boolean(cache.loadMorePromise)
        if (Boolean(this._isLoadingMoreChoices) !== loadingMore) {
            this._isLoadingMoreChoices = loadingMore
        }

        if (cache.loaded) {
            return cache.promise || Promise.resolve(this._choices || [])
        }

        if (cache.promise) {
            return cache.promise
        }

        return this._loadChoicesFromServer(cache, {replace: false})
    }

    // Re-fetches choices from the server, replaces the shared cache in server
    // order, and updates every field subscribed to the same cache key (e.g.
    // after a related record is created or edited in a modal).
    reloadChoices(): Promise<GlueChoice[]> {
        if (typeof this.owner.foreign_key_choices !== 'function') {
            return Promise.resolve(this._choices || [])
        }

        const cacheKey = this._getChoicesCacheKey()
        const cache = this._getOrCreateCache(cacheKey)
        cache.fields.add(this)
        this._choicesOverridden = false

        return this._loadChoicesFromServer(cache, {replace: true})
    }

    _loadChoicesFromServer(
        cache: GlueChoicesCache,
        {replace}: {replace: boolean},
    ): Promise<GlueChoice[]> {
        if (typeof this.owner.foreign_key_choices !== 'function') {
            return Promise.resolve(this._choices || [])
        }

        const generation = ++cache.generation
        if (replace && cache.loadMorePromise) {
            cache.loadMorePromise = null
            this._syncCacheFields(cache)
        }
        const request = this.owner.foreign_key_choices({
            field_name: this.choice_field || this.name,
        }).then(result => {
            if (cache.generation !== generation) {
                return this._choices || []
            }
            const {normalized, hasMore} = unpackChoicePage(result)
            cache.offset = normalized.length
            cache.hasMore = hasMore
            cache.loaded = true
            if (replace) {
                this._replaceChoices(normalized)
            } else {
                this._mergeChoices(normalized)
            }
            return this._choices || []
        }).finally(() => {
            if (cache.promise === request) {
                cache.promise = null
            }
        })

        cache.promise = request
        return request
    }

    loadMoreChoices(): Promise<GlueChoice[]> {
        if (this._searchQuery) {
            return this._loadMoreSearchChoices()
        }
        if (typeof this.owner.foreign_key_choices !== 'function' || this._choicesOverridden) {
            return Promise.resolve(this._choices || [])
        }

        const cache = this._getOrCreateCache(this._getChoicesCacheKey())
        cache.fields.add(this)

        if (cache.promise) {
            return cache.promise
        }
        if (!cache.loaded) {
            return this.ensureChoices()
        }
        if (cache.loadMorePromise) {
            return cache.loadMorePromise
        }
        if (!cache.hasMore) {
            return Promise.resolve(this._choices || [])
        }

        const generation = cache.generation
        const requestOffset = cache.offset
        const request = this.owner.foreign_key_choices({
            field_name: this.choice_field || this.name,
            offset: requestOffset,
        }).then(result => {
            if (cache.generation !== generation) {
                return this._choices || []
            }
            const {normalized, hasMore} = unpackChoicePage(result)
            cache.offset = requestOffset + normalized.length
            cache.hasMore = hasMore
            this._mergeChoices(normalized)
            return this._choices || []
        }).finally(() => {
            if (cache.loadMorePromise === request) {
                cache.loadMorePromise = null
                this._syncCacheFields(cache)
            }
        })

        cache.loadMorePromise = request
        this._syncCacheFields(cache)
        return request
    }

    // Runs a server-side search over the fields declared by Glue.choices()
    // and takes over this field's choices via a dedicated _searchChoices
    // slot (read by the choices getter above whenever _searchQuery is set)
    // until clearSearch() runs. This is deliberately independent of
    // overrideChoices()/_choicesOverridden -- those track a caller-supplied
    // choice list (e.g. a dependent-choices reload) that has nothing to do
    // with search and must survive a search starting and ending around it.
    async searchChoices(query: string): Promise<GlueChoice[]> {
        if (!query) {
            return this.clearSearch()
        }
        if (typeof this.owner.foreign_key_choices !== 'function') {
            return Promise.resolve(this._choices || [])
        }

        this._rememberSelectedChoice()
        this._searchGeneration = (this._searchGeneration || 0) + 1
        const searchGeneration = this._searchGeneration
        this._searchQuery = query
        this._searchOffset = 0
        this._searchHasMoreChoices = false
        this._searchLoadMorePromise = null

        const searchPromise = this.owner.foreign_key_choices({
            field_name: this.choice_field || this.name,
            search: query,
        }).then(result => {
            if (
                searchGeneration !== this._searchGeneration
                || query !== this._searchQuery
            ) {
                return this._searchChoices || []
            }
            const {normalized, hasMore} = unpackChoicePage(result)
            this._searchChoices = normalized
            this._searchOffset = normalized.length
            this._searchHasMoreChoices = hasMore
            return this._searchChoices
        }).finally(() => {
            if (this._searchPromise === searchPromise) {
                this._searchPromise = null
            }
        })
        this._searchPromise = searchPromise

        return searchPromise
    }

    _loadMoreSearchChoices(): Promise<GlueChoice[]> {
        if (typeof this.owner.foreign_key_choices !== 'function') {
            return Promise.resolve(this._searchChoices || [])
        }
        if (this._searchPromise) {
            return this._searchPromise
        }
        if (this._searchLoadMorePromise) {
            return this._searchLoadMorePromise
        }
        if (!this._searchHasMoreChoices || !this._searchQuery) {
            return Promise.resolve(this._searchChoices || [])
        }

        const searchGeneration = this._searchGeneration
        const query = this._searchQuery
        const requestOffset = this._searchOffset || 0
        const request = this.owner.foreign_key_choices({
            field_name: this.choice_field || this.name,
            search: query,
            offset: requestOffset,
        }).then(result => {
            if (
                searchGeneration !== this._searchGeneration
                || query !== this._searchQuery
            ) {
                return this.choices
            }
            const {normalized, hasMore} = unpackChoicePage(result)
            this._searchChoices = mergeChoiceList(this._searchChoices || [], normalized)
            this._searchOffset = requestOffset + normalized.length
            this._searchHasMoreChoices = hasMore
            return this._searchChoices
        }).finally(() => {
            if (this._searchLoadMorePromise === request) {
                this._searchLoadMorePromise = null
            }
        })

        this._searchLoadMorePromise = request
        return request
    }

    // Reverts to the default (override- or cache-backed) choices list, as
    // they stood before searchChoices() took over -- e.g. when the user
    // clears the search box or closes the dropdown. Only touches search
    // state; a choice list assigned via overrideChoices() is untouched and
    // reasserts itself once _searchQuery is cleared (see the choices
    // getter).
    clearSearch(): GlueChoice[] {
        this._rememberSelectedChoice()
        this._searchGeneration = (this._searchGeneration || 0) + 1
        this._searchQuery = ''
        this._searchPromise = null
        this._searchLoadMorePromise = null
        this._searchChoices = null
        this._searchOffset = 0
        this._searchHasMoreChoices = false
        return this.choices
    }

    _rememberSelectedChoice(): void {
        const selectedChoice = this.selectedChoice
        if (selectedChoice) {
            this._retainedSelectedChoice = selectedChoice
        }
    }

    _dispose(): void {
        if (!this.owner?._record) return
        const cache = GlueRelationAttribute.loadingCache.get(this._getChoicesCacheKey())
        cache?.fields.delete(this)
    }

    _getChoicesCacheKey(): string {
        return this.choices_cache_key || [
            this.owner._record.policy.identity.model_class_path,
            this.owner._record.policy.identity.form_class_path,
            this.choice_model_path,
            this.name,
        ].filter(Boolean).join(':')
    }

    _getOrCreateCache(cacheKey: string): GlueChoicesCache {
        let cache = GlueRelationAttribute.loadingCache.get(cacheKey)
        if (!cache) {
            cache = {
                loaded: false,
                generation: 0,
                promise: null,
                loadMorePromise: null,
                choices: [],
                offset: 0,
                hasMore: false,
                fields: new Set(),
            }
            GlueRelationAttribute.loadingCache.set(cacheKey, cache)
        }
        return cache
    }

    _syncCacheFields(cache: GlueChoicesCache): void {
        const loadingMore = Boolean(cache.loadMorePromise)
        for (const field of cache.fields) {
            if (!field._choicesOverridden) {
                // Write _choices rather than going through the `choices` setter:
                // assigning via the setter on a @vue/reactivity proxy reads
                // target['choices'] on the raw unwrapped object, invoking
                // ensureChoices() on the raw target and mutating _hasMoreChoices /
                // _isLoadingMoreChoices before the reactive proxy writes run.
                field._choices = cache.choices
                field._hasMoreChoices = cache.hasMore
                field._isLoadingMoreChoices = loadingMore
            }
        }
    }

    _mergeChoices(newChoices: GlueChoice[]): void {
        const cache = this._getOrCreateCache(this._getChoicesCacheKey())
        cache.choices = mergeChoiceList(cache.choices, newChoices)
        this._syncCacheFields(cache)
    }

    _replaceChoices(newChoices: GlueChoice[]): void {
        const cache = this._getOrCreateCache(this._getChoicesCacheKey())
        cache.choices = newChoices.filter(
            (choice): choice is GlueChoice => Boolean(choice && typeof choice === 'object')
        )

        this._syncCacheFields(cache)
    }
}

export type {GlueRelationAttributeOwner}
export default GlueRelationAttribute
