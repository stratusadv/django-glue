# Configuration

Set `DJANGO_GLUE_*` values in Django settings. The defaults live in
`django_glue/settings.py`.

| Setting | Default | Purpose |
| --- | ---: | --- |
| `DJANGO_GLUE_PROXY_POLICY_MAX_AGE_SECONDS` | `86400` | Fixed lifetime from token issuance |
| `DJANGO_GLUE_REQUEST_TIMEOUT_SECONDS` | `30` | Browser request timeout |
| `DJANGO_GLUE_QUERYSET_BATCH_SIZE` | `100` | Default rows returned per queryset query |
| `DJANGO_GLUE_MAX_UPDATES` | `200` | Editable paths in one addressed request |
| `DJANGO_GLUE_MAX_REQUEST_ADDRESSES` | `500` | Objects one call request addresses, its entries and their receivers together |
| `DJANGO_GLUE_DEFAULT_EXCLUDED_MODEL_FIELD_NAMES` | `('password',)` | Model fields `fields='__all__'` leaves out; naming one in `fields` still exposes it |
| `DJANGO_GLUE_MAX_UPDATES_ENCODED_BYTES` | `65536` | Encoded update payload size |
| `DJANGO_GLUE_MAX_POLICY_TOKEN_BYTES` | `131072` | Token size before signature verification; Glue refuses to issue a larger one |
| `DJANGO_GLUE_MAX_POLICY_DECODED_BYTES` | `131072` | Decoded token size before parsing |
| `DJANGO_GLUE_MAX_QUERY_ENCODED_BYTES` | `65536` | Encoded queryset continuation size |
| `DJANGO_GLUE_MAX_DOWNLOAD_BYTES` | `5242880` | Maximum byte size for inline `Glue.DownloadResponse(content=...)` payloads (5 MiB) |

The size and address limits bound the work one request can ask for, not how
many requests arrive. Rate-limit Glue's endpoint in front of Django, at the
proxy or the WAF, as you would any other.

A successor policy token gets a new issuance time only when retained values
change. An expired child may be reintroduced through its owner; an expired
page root requires a reload.

`DJANGO_GLUE_QUERYSET_BATCH_SIZE` controls query results, not introduction:
querysets introduce no rows until queried. A `Glue.choices()` queryset with
`search_fields` returns bounded matches for a query. Implicit relation choices
are capped and require an explicit choice source when the related table is
larger than the default search limit.

The JavaScript client sends CSRF tokens on POST requests. Include
`django_glue_urls()` for `POST /__dg__/callable_attribute/` (and `HEAD` for
connectivity probes) and put `django_glue.middleware.GlueViewMiddleware` last in
`MIDDLEWARE` for `Glue.view(url)`. That view API requests the actual Django URL.

## Client HTTP pipeline (`Glue.config.http`)

Configure request headers, response interception, retries, timeouts, and CSRF
cookie lookup via `Glue.config.http`. Each hook registration returns an
unsubscribe function:

```javascript
const stopBefore = Glue.config.http.beforeRequest(request => {
    request.headers['Authorization'] = `Bearer ${getAccessToken()}`
})

Glue.config.http.maxRetries = 1  // default

const stopError = Glue.config.http.onRequestError(async ({error, attempt, retry}) => {
    if (error instanceof Glue.errors.GlueHttpError && error.status === 401 && attempt === 0) {
        await refreshAccessToken()
        return await retry()
    }
})
```

- `Glue.config.http.beforeRequest(hook)` runs before every `fetch()` attempt and
  on each retry (replacing the deprecated `Glue.config.configureRequest(hook)` alias).
- `Glue.config.http.afterResponse(hook)` may inspect or replace the `Response`.
- `Glue.config.http.onRequestError({error, request, attempt, retry})` runs when a fetch
  fails or returns a non-OK response; calling `await retry()` re-runs
  `beforeRequest` and replays the request up to `maxRetries` times.

## Transport errors and HTTP reachability

Network failures and timeouts raise structured errors under `Glue.errors` rather
than raw `TypeError` or `AbortError`:

- `Glue.errors.GlueTransportError` (base), `GlueTransportError` subclasses
  `GlueNetworkError` and `GlueTimeoutError`, and
  `Glue.errors.isGlueTransportError(err)` (true for transport errors and 5xx HTTP
  responses). Caller-initiated aborts are not wrapped.

`Glue.$offline` and `Glue.$online` expose reactive top-level booleans (handy
for Alpine bindings such as `x-show="Glue.$offline"` or
`:disabled="Glue.$loading || Glue.$offline"`). Detailed HTTP reachability lives
on `Glue.http`: `status` (`'online' | 'offline' | 'checking'`), `online`,
`offline`, `lastError`, `ping()`, `onStatusChange(cb)` (receiving
`{status, previousStatus, online, offline, lastError}`), and `onReconnect(cb)`
(firing only when recovering to `'online'` after an `'offline'` period). Status
updates from request outcomes and browser `online`/`offline` events; `ping()` probes
`HEAD /__dg__/callable_attribute/` (`204 No Content`) unless a custom URL or
async target function is configured via `Glue.config.http` (`pingTarget`, `autoPing`,
`pingIntervalSeconds`, `maxPingIntervalSeconds`, with `autoPing` defaulting to `false`).
