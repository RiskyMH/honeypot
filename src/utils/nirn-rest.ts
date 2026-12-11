import {
    DiscordAPIError as DiscordAPIError_,
    HTTPError as HTTPError_,
    REST,
    parseResponse,
    type InternalRequest,
    type RequestData,
    type ResponseLike,
    type RESTOptions,
    type RouteLike,
    type RouteData,
} from "@discordjs/rest";

/**
 * Options for {@link NirnRest} / {@link createRest}.
 */
export interface NirnRestOptions extends Partial<RESTOptions> {
    /**
     * Base URL of the proxy instance, e.g. `http://discord-proxy-http:3000`.
     * Also accepts a **unix socket path** (e.g. `/run/discord/http.sock`, or
     * `unix:///run/discord/http.sock`) for `discord-proxy-http`'s `HTTP_SOCKET`
     * — requests are then sent over the socket to `http://localhost/api/...`.
     * Falls back to the `DISCORD_HTTP_PROXY_URL` then `NIRN_PROXY_URL`
     * environment variables when omitted. When neither is set, no proxy is
     * used (see {@link createRest}).
     */
    proxyUrl?: string | null;

}

/**
 * Parse a proxy address into either a `unix` socket path or a `base` URL.
 * `unix:///path`, a bare path (`/path`, `./path`, `~/path`) => unix socket;
 * `http(s)://...` => base URL (trailing slashes trimmed).
 */
function parseProxyAddress(proxyUrl: string): { unix?: string; base: string } {
    const raw = proxyUrl.replace(/\/+$/, "");
    if (raw.startsWith("unix://")) return { unix: raw.slice("unix://".length), base: "http://localhost" };
    if (raw.startsWith("http://") || raw.startsWith("https://")) return { base: raw };
    // not an http(s) URL -> treat as a unix socket path
    return { unix: raw, base: "http://localhost" };
}

/** Same normalization as upstream: number -> exponential backoff, function -> as returned (`null` = give up). */
function normalizeBackoff(
    retryBackoff: RESTOptions["retryBackoff"],
    route: string,
    statusCode: number | null,
    retryCount: number,
    body: unknown,
): number | null {
    if (typeof retryBackoff === "number") return Math.max(0, retryBackoff) * 2 ** retryCount;
    return retryBackoff(route, statusCode, retryCount, body);
}

// ensure naming is right even with minification
class DiscordAPIError extends DiscordAPIError_ {
    override get name() {
        return `DiscordAPIError[${this.code}]`;
    }
}
class HTTPError extends HTTPError_ {
    override get name() {
        return "HTTPError";
    }
}

/**
 * Drop-in replacement for `REST` from `@discordjs/rest` that sends traffic
 * through a proxy instead of discord directly.
 *
 * Supports [nirn-proxy](https://github.com/davfsa/nirn-proxy) **and**
 * [discord-proxy-http](https://github.com/RiskyMH/discord-proxy) (`http/`
 * crate) — both are transparent passthroughs
 * (`discord.com/api/v10/<route>` -> `<proxy>/api/v10/<route>`), and riskymh
 * honour `x-reject-on-ratelimit`. discord-proxy-http additionally supports a
 * Unix socket — pass its path as `proxyUrl`.
 *
 * It extends `REST`, so it satisfies the `rest: REST` parameter that
 * `@discordjs/core/http-only`'s `API` (and `Client`) expect — no call-site type
 * changes needed. Request building (auth headers, query, reason, files, …),
 * `cdn`, and `setToken` are all inherited; only the transport is overridden to
 * point at the proxy. Ratelimit queueing is the proxy's job — this class does
 * none of that — but transient failures (network errors, 429s, 5xx, proxy
 * 408s) are retried per the `retries` / `retryBackoff` options. A
 * per-request `rejectOnRateLimit: true` only skips retries for 429s (i.e.
 * don't wait out a rate limit); network and server errors are still retried,
 * as in upstream `REST`. It also sets `x-reject-on-ratelimit` for the proxy.
 *
 * Error semantics match `@discordjs/rest` so existing
 * `instanceof DiscordAPIError` checks keep working.
 */
export class NirnRest extends REST {
    readonly proxyUrl: string;

    constructor(token: string, proxyUrl: string, options: Partial<RESTOptions> = {}) {
        // transparent proxy: discord.com/api/v10/<route> -> <proxy>/api/v10/<route> (+ unix socket)
        const { unix, base } = parseProxyAddress(proxyUrl);
        super({
            ...options,
            api: unix ? `http://localhost/api` : `${base}/api`,
            // we never create local handlers/hashes, don't bother sweeping
            handlerSweepInterval: 0,
            hashSweepInterval: 0,
            makeRequest: async (url: string, init: import('undici').RequestInit & RequestInit) => {
                return fetch(url, { ...init, unix, timeout: 30 * 60 * 1000 });
            },
        });
        this.proxyUrl = base;
        this.setToken(token);
    }

    override async queueRequest(request: InternalRequest): Promise<ResponseLike> {
        // `resolveRequest` is TS-private upstream but a normal method at runtime
        const { resolveRequest } = this as unknown as {
            resolveRequest(req: InternalRequest): Promise<{ fetchOptions: RequestInit; url: string }>;
        };
        if (request.rejectOnRateLimit === true) { // discord-proxy-http reads this header
            (request.headers ??= {})["x-reject-on-ratelimit"] = "true";
        }
        const { url, fetchOptions } = await resolveRequest.call(this, request);
        const method = fetchOptions.method ?? request.method;

        let attempt = 0;
        for (; ;) {
            let res: ResponseLike;
            try {
                res = await this.options.makeRequest(url, fetchOptions as object);
            } catch (error) {
                if (request.signal?.aborted !== true) {
                    const route = (REST as any).generateRouteData(request.fullRoute, request.method) as RouteData;
                    console.log(`Error making request ${route.bucketRoute}: ${error}`);
                }

                // network failure / abort: retry per `retries` + `retryBackoff` (`statusCode: null`)
                if (attempt < this.options.retries && request.signal?.aborted !== true) {
                    const backoff = normalizeBackoff(this.options.retryBackoff, request.fullRoute, null, attempt, request.body);
                    if (backoff === null) throw error;
                    if (backoff > 0) await Bun.sleep(backoff);
                    attempt++;
                    continue;
                }
                throw error;
            }

            if (res.ok) return res;

            // retryable: 429s (proxy only returns them in edge cases), 5xx,
            // and proxy-specific 408s (discord slow / request aborted).
            // exhausted retries (or `null` backoff) fall through to the error shaping below.
            if (
                (res.status === 429 || (res.status >= 500 && res.status < 600) || res.status === 408) &&
                attempt < this.options.retries &&
                request.signal?.aborted !== true &&
                !(request.rejectOnRateLimit === true && res.status === 429) &&
                // if POST /webhooks/<id>/<token> errord and we have enforce_nonce in body, then dont retry.
                !(request.method === "POST" && request.fullRoute.startsWith("/webhooks/") && request.body && typeof request.body === "object" && "enforce_nonce" in request.body)
            ) {
                const backoff = normalizeBackoff(this.options.retryBackoff, request.fullRoute, res.status, attempt, request.body);
                if (backoff !== null) {
                    if (backoff > 0) await Bun.sleep(backoff);
                    attempt++;
                    continue;
                }
            }

            const data = (await parseResponse(res).catch(() => null)) as Record<string, unknown> | null;
            const isDiscordError = data !== null && typeof data === "object" && "code" in data;
            if (isDiscordError) {
                throw new DiscordAPIError(data as never, data["code"] as number, res.status, method, url, request);
            }
            throw new HTTPError(res.status, res.statusText, method, url, request);
        }
    }
}

/**
 * Create a `REST` instance that routes through a proxy when
 * `DISCORD_HTTP_PROXY_URL` / `NIRN_PROXY_URL` (or `options.proxyUrl`) is set,
 * and behaves like a plain `REST` otherwise. `proxyUrl` may be a unix socket
 * path for discord-proxy-http. The return type is `REST`, so it plugs straight
 * into `new API(rest)` / `new Client({ rest, ... })`.
 */
export function createRest(token: string, options: NirnRestOptions = {}): REST {
    const { proxyUrl, ...restOptions } = options;
    const resolved = proxyUrl ?? process.env.DISCORD_HTTP_PROXY_URL ?? process.env.NIRN_PROXY_URL ?? null;
    if (resolved) return new NirnRest(token, resolved, restOptions);
    console.warn("No HTTP proxy configured (DISCORD_HTTP_PROXY_URL / NIRN_PROXY_URL unset), using direct Discord API access (no proxy).");
    return new REST(restOptions).setToken(token);
}

export type { RequestData, RouteLike };
