import { REST } from "@discordjs/rest";
import { API } from "@discordjs/core/http-only";
import { ChannelType } from "discord-api-types/v10";
import { apiGuild, apiMember, ID } from "./fixtures";

export type ApiCall = {
    method: string;
    /** Path without the `/api/v10` prefix, e.g. `/channels/123/messages`. */
    route: string;
    query?: Record<string, string | string[]>;
    body?: any;
    reason?: string;
};

export type DbCall = { method: string; args: any[] };

type FakeResponse = { status?: number; body?: any; headers?: Record<string, string> };
type Responder = (call: ApiCall) => any;

export type FakeApi = API & {
    readonly calls: ApiCall[];
    readonly labels: Map<string, string>;
    /**
     * Queue a one-shot response for a request pattern such as
     * `"POST /channels/:id/messages"`. Return a body, or `{ status, body }`.
     */
    on(pattern: string, responder: Responder): void;
    /** Always respond with this for a pattern. */
    always(pattern: string, responder: Responder): void;
    /**
     * Make a pattern fail. `{ status: 403, code: 50013 }` becomes a real
     * DiscordAPIError; `{ status: 403 }` becomes a real HTTPError.
     */
    fail(pattern: string, error: { status: number; code?: number; message?: string } | Error): void;
    /** Allocate a deterministic id, labelled in snapshots as NEW_<KIND>_<n>. */
    alloc(kind?: string): string;
};

function splitRoute(route: string): string[] {
    return route.split("/").filter(Boolean);
}

function matchesPattern(pattern: string, call: Pick<ApiCall, "method" | "route">): boolean {
    const [methodPart, routePart] = pattern.includes(" ") ? pattern.split(/\s+/, 2) : [null, pattern];
    if (methodPart && methodPart.toUpperCase() !== call.method) return false;
    const patternSegments = splitRoute(routePart!);
    const actualSegments = splitRoute(call.route);
    if (patternSegments.length !== actualSegments.length) return false;
    return patternSegments.every((segment, i) => segment === "*" || segment.startsWith(":") || segment === actualSegments[i]);
}

function toResponse(result: any): Response {
    if (result === undefined) return new Response(null, { status: 204 });
    if (result instanceof Response) return result;

    if (result !== null && typeof result === "object" && "status" in result && ("body" in result || "headers" in result)) {
        const { status = 200, body, headers } = result as FakeResponse;
        if (body === undefined || status === 204) return new Response(null, { status, headers });
        return new Response(typeof body === "string" ? body : JSON.stringify(body), {
            status,
            headers: { "content-type": "application/json", ...headers },
        });
    }

    return new Response(JSON.stringify(result), { status: 200, headers: { "content-type": "application/json" } });
}

/**
 * A real `@discordjs/core` API backed by a real REST instance whose transport is
 * replaced by an in-memory recorder. Every call is snapshotted at the HTTP
 * boundary (method, url, query, body, audit-log reason), exactly like a network
 * capture, without any network.
 */
export function createFakeApi(): FakeApi {
    const calls: ApiCall[] = [];
    const labels = new Map<string, string>();
    const queues: { pattern: string; responder: Responder }[] = [];
    const permanent = new Map<string, Responder>();
    const counters = new Map<string, number>();
    let total = 0;

    const alloc = (kind = "id"): string => {
        const n = (counters.get(kind) ?? 0) + 1;
        counters.set(kind, n);
        total++;
        const id = (9_000_000_000_000_000_000n + BigInt(total)).toString();
        labels.set(id, `NEW_${kind.toUpperCase()}_${n}`);
        return id;
    };

    const defaultResponse = (call: ApiCall): any => {
        const { method, route, body } = call;
        const [resource, id, sub, subId] = splitRoute(route);
        if (method === "POST" && route === "/users/@me/channels") return { id: alloc("dm") };
        if (method === "POST" && resource === "channels" && sub === "messages") return { id: alloc("message"), channel_id: id };
        if (method === "PATCH" && resource === "channels" && sub === "messages") return { id: subId, channel_id: id, ...body };
        if (method === "GET" && resource === "guilds" && id && !sub) return apiGuild({ id });
        if (method === "GET" && resource === "guilds" && sub === "members") return apiMember(subId!, []);
        if (method === "PATCH" && resource === "guilds" && sub === "members") return apiMember(subId!);
        if (method === "GET" && resource === "guilds" && sub === "roles" && subId === "member-counts") return {};
        if (method === "GET" && resource === "guilds" && sub === "roles") return [];
        if (method === "POST" && resource === "guilds" && sub === "channels") return { ...body, id: alloc("channel"), guild_id: id };
        if (method === "GET" && resource === "channels" && id && !sub) return { id, guild_id: ID.guild, name: "honeypot", type: ChannelType.GuildText };
        if ((method === "PATCH" || method === "DELETE") && resource === "channels" && id && !sub) return { id, guild_id: ID.guild, name: "honeypot", type: ChannelType.GuildText, ...body };
        if (method === "GET" && resource === "channels" && sub === "messages") return [];
        if (method === "GET" && resource === "channels" && sub === "webhooks") return [];
        if (method === "POST" && resource === "channels" && sub === "webhooks") return { id: alloc("webhook"), channel_id: id, token: "webhook-token", ...body };
        if (method === "POST" && resource === "channels" && sub === "invites") return { code: "invite-code", channel: { id } };
        if (method === "POST" && resource === "webhooks") return { id: alloc("webhook-message") };
        if (method === "PUT" && resource === "applications" && sub === "commands") return [];
        return { status: 204 };
    };

    const makeRequest = async (url: string, init: any): Promise<Response> => {
        const parsed = new URL(url);
        const route = parsed.pathname.replace(/^\/api\/v10/, "");
        const method = (init.method ?? "GET").toUpperCase();
        const headers = new Headers(init.headers);
        const rawReason = headers.get("x-audit-log-reason");

        let body = init.body;
        if (typeof body === "string") {
            try { body = JSON.parse(body); } catch { /* keep raw text */ }
        }
        const query: Record<string, string | string[]> = {};
        for (const key of new Set(parsed.searchParams.keys())) {
            const values = parsed.searchParams.getAll(key);
            query[key] = values.length > 1 ? values : values[0]!;
        }

        const call: ApiCall = { method, route };
        if (Object.keys(query).length > 0) call.query = query;
        if (body !== undefined && body !== null) call.body = body;
        if (rawReason) call.reason = decodeURIComponent(rawReason);
        calls.push(call);

        const queuedIndex = queues.findIndex((entry) => matchesPattern(entry.pattern, call));
        const queued = queuedIndex === -1 ? null : queues.splice(queuedIndex, 1)[0]!;
        const responder = queued?.responder ?? [...permanent.entries()].find(([pattern]) => matchesPattern(pattern, call))?.[1];

        try {
            return toResponse(responder ? await responder(call) : defaultResponse(call));
        } catch (err) {
            if (err instanceof Error) throw err;
            throw new Error(String(err));
        }
    };

    const rest = new REST({ version: "10", api: "http://localhost/api", retries: 0, makeRequest })
        .setToken("test-token");
    const api = new API(rest);

    return Object.assign(api, {
        calls,
        labels,
        alloc,
        on: (pattern: string, responder: Responder) => { queues.push({ pattern, responder }); },
        always: (pattern: string, responder: Responder) => { permanent.set(pattern, responder); },
        fail: (pattern: string, error: { status: number; code?: number; message?: string } | Error) => {
            if (error instanceof Error) {
                permanent.set(pattern, () => { throw error; });
                return;
            }
            permanent.set(pattern, () => error.code !== undefined
                ? { status: error.status, body: { code: error.code, message: error.message ?? "Discord API error" } }
                : { status: error.status, body: error.message ?? "HTTP error" });
        },
    }) as FakeApi;
}
