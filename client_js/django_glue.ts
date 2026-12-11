import GlueClient from "./src/client"
import {
    GlueAddressError,
    GlueAlpineError,
    GlueHttpError,
    GlueNetworkError,
    GlueProxyError,
    GlueTimeoutError,
    GlueTransportError,
    isGlueTransportError,
} from "./src/errors"
import {installAlpine} from "./src/alpine"
import { parseJsonScriptById, resolveUrl } from "./src/utils"

globalThis.GlueClient = GlueClient
globalThis.parseJsonScriptById = parseJsonScriptById
globalThis.resolveUrl = resolveUrl

installAlpine()

export {
    GlueAddressError,
    GlueAlpineError,
    GlueClient,
    GlueHttpError,
    GlueNetworkError,
    GlueProxyError,
    GlueTimeoutError,
    GlueTransportError,
    isGlueTransportError,
    parseJsonScriptById,
    resolveUrl,
}
