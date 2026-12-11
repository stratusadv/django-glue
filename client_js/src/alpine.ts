import Alpine from "alpinejs"
import morphPlugin from "@alpinejs/morph"
import {GlueAlpineError} from "./errors"
import type BaseGlueProxy from "./proxies/base"

// The morph options Glue passes. Alpine types its callbacks for any node;
// Glue morphs elements only.
interface GlueMorphOptions {
    key?: (node: Element) => string
    updating?: (node: Element, to: Element | undefined, childrenOnly: () => void, skip: () => void) => void
}

Alpine.plugin(morphPlugin)
Alpine.magic('glue', element => globalThis.Glue?.from(element) || null)

// Alpine runs directive handlers after walking the whole tree, parents first.
// Ordered before x-data, this attaches a component root's `component` scope
// after its ancestors' x-data exist, so the root inherits them, and before its
// own x-data, which layers on top.
Alpine.directive('glue-component', element => {
    const proxy = globalThis.Glue?.from(element)
    if (proxy) Alpine.addScopeToNode(element, {component: proxy})
}).before('data')

function parsePollIntervalMs(modifiers: string[]): number {
    for (const modifier of modifiers) {
        const match = modifier.match(/^(\d+)(ms|s)$/)
        if (!match) continue
        const amount = Number(match[1])
        return match[2] === 's' ? amount * 1000 : amount
    }
    return 2000
}

function wrapPollExpression(expression: string): string {
    const trimmed = expression.trim()
    if (!trimmed) return ''
    const exprCandidate = trimmed.replace(/;+\s*$/, '')
    if (exprCandidate) {
        const asExpression = `({ __gluePollResult: (\n${exprCandidate}\n) })`
        try {
            // Validate once at directive setup so multi-statement bodies or
            // leading statements fall back to the async block wrapper.
            new Function(`return ${asExpression}`)
            return asExpression
        } catch {
            // Fall through to async block wrapper below.
        }
    }
    return `({ __gluePollResult: (async () => {\n${trimmed}\n})() })`
}

Alpine.directive('glue-poll', (element, {modifiers, expression}, {evaluateLater, cleanup}) => {
    const proxy = globalThis.Glue?.from(element) as BaseGlueProxy | null | undefined
    if (!proxy) return

    const intervalMs = parsePollIntervalMs(modifiers)
    const pauseWhenHidden = !modifiers.includes('background')
    const onlyWhenVisible = modifiers.includes('visible')
    const silent = !modifiers.includes('loading')
    const immediate = modifiers.includes('immediate')

    let isVisible = true
    let observer: IntersectionObserver | null = null
    if (onlyWhenVisible && typeof IntersectionObserver !== 'undefined') {
        observer = new IntersectionObserver(entries => {
            if (entries.length) {
                isVisible = entries[entries.length - 1].isIntersecting
            }
        })
        observer.observe(element)
    }

    const wrappedExpression = wrapPollExpression(expression)
    const evaluate = wrappedExpression ? evaluateLater<{__gluePollResult?: unknown}>(wrappedExpression) : null
    const run = evaluate
        ? ({silent: runSilent}: {silent: boolean}) => new Promise<void>((resolve, reject) => {
            const invoke = () => evaluate(wrapper => {
                const raw = wrapper && typeof wrapper === 'object' && '__gluePollResult' in wrapper
                    ? wrapper.__gluePollResult
                    : wrapper
                const result = typeof raw === 'function' ? raw() : raw
                Promise.resolve(result).then(() => resolve(), reject)
            })
            if (runSilent && proxy._client) {
                proxy._client._runSilently(invoke)
            } else {
                invoke()
            }
        })
        : undefined

    const stop = proxy.$poll(intervalMs, {
        pauseWhenHidden,
        silent,
        immediate,
        when: () => element.isConnected && (!onlyWhenVisible || (isVisible && !(element as HTMLElement).hidden)),
        run,
    })

    cleanup(() => {
        stop()
        observer?.disconnect()
    })
})

let installed = false
let started = false

function installAlpine(): void {
    if (globalThis.Alpine && globalThis.Alpine !== Alpine) {
        throw new GlueAlpineError('Glue bundles Alpine.js. Remove the separate Alpine core script from this page.')
    }
    if (installed) return
    installed = true
    globalThis.Alpine = Alpine

    const start = () => {
        if (started) return
        if (globalThis.Alpine !== Alpine) {
            throw new GlueAlpineError('Another script replaced Glue\'s Alpine.js. Remove the separate Alpine core script.')
        }
        started = true
        Alpine.start()
    }

    // Deferred plugins and inline alpine:init handlers must register first.
    if (document.readyState === 'complete') {
        queueMicrotask(start)
    } else {
        document.addEventListener('DOMContentLoaded', start, {once: true})
        globalThis.addEventListener('load', start, {once: true})
    }
}

function reactive<T>(object: T): T {
    if (object === null || typeof object !== 'object') return object
    return Alpine.reactive(object)
}

function morph(element: Element, html: string | Element, options: GlueMorphOptions = {}): void {
    return Alpine.morph(element, html, options as Parameters<typeof Alpine.morph>[2])
}

// A root Alpine has not initialized yet gets its scope from the directive
// above. One Alpine already initialized gets it here, once.
function addComponentScope(element: Alpine.ElementWithXAttributes<Element>, proxy: object): void {
    if (!element._x_marker) {
        element.setAttribute('x-glue-component', '')
        return
    }
    if (element._x_dataStack?.some(scope => scope.component === proxy)) return
    Alpine.addScopeToNode(element, {component: proxy})
}

export {installAlpine, reactive, morph, addComponentScope}
