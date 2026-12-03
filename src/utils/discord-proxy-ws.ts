/**
 * discord-proxy-ws.ts
 *
 * Thin TypeScript API matching `discord-proxy-ws` from
 * https://github.com/RiskyMH/discord-proxy (the `ws/` crate).
 *
 * Client only:
 *
 * {@link connectWs} — a client for the proxy's **line protocol** over TCP or
 *    a Unix socket (`Bun.connect`). Newline-delimited commands, every reply
 *    prefixed with the correlation id you sent, replies ordered per connection:
 *
 *      -> <id> PING                                      <- <id> PONG
 *      -> <id> SET_BOT <bot_id> <token> <config_json>    <- <id> OK
 *      -> <id> DEL_BOT <bot_id>                          <- <id> OK
 *      -> <id> LIST_BOTS                                 <- <id> BOTS [ids]
 *      -> <id> <bot_id> GET_EVENT                        <- <id> EVENT {json} | EMPTY
 *      -> <id> <bot_id> BLOCKING_GET_EVENT [secs]        <- <id> EVENT {json} | TIMEOUT
 *      -> <id> <bot_id> SET_CONFIG <json>                <- <id> OK
 *      -> <id> <bot_id> GET_CONFIG                       <- <id> CONFIG {json}
 *      -> <id> <bot_id> QUEUE_STATS                      <- <id> STATS {json}
 *
 *    Not every command of the real proxy is wrapped; {@link WsClient.sendRaw}
 *    / {@link WsClient.send} cover anything not.
 *
 * A server reconstruction of discord-proxy-ws lives in `src/sharded/discord-ws.ts`.
 */

import { type GatewayDispatchPayload, type GatewayPresenceUpdateData } from "discord-api-types/v10";

// ---------------------------------------------------------------------------
// shared types
// ---------------------------------------------------------------------------

/** Event priority lanes, matching discord-proxy-ws. */
export type WsEventPriority = "high" | "medium" | "low";

/**
 * `events` filter. `null`/absent = all dispatch events (`READY`/`RESUMED`
 * lifecycle events are only forwarded when named explicitly). Array form uses
 * default priorities; object form pins per-event priority.
 */
/** event-name filter; a `Set` is faster than an array. Wire form is still a JSON array. */
export type WsEvents =
    | string[] | Set<string>
    | { high?: string[] | Set<string>; medium?: string[] | Set<string>; low?: string[] | Set<string> }
    | null;

export interface WsBotConfig {
    /** event names to receive; `null` = all dispatch events. */
    events?: WsEvents;
    event_config?: {
        messages?: {
            /** `true` = keep bot-authored messages, `"interactions"` = only interaction-tied ones, `false` (default) = drop. */
            bot_messages?: boolean | "interactions";
            /** `"closed"` = guilds with no watched-channel entry get no message-channel events; `"open"` (default) = all. */
            filtered_list?: "open" | "closed";
        };
        /** `WATCHED CHANNELS` filtered_list policy. */
        channels?: {
            /** `"closed"` = guilds with no watched entry get no channel events; `"open"` (default) = all. */
            filtered_list?: "open" | "closed";
        };
        guild_create?: {
            /** `false` suppresses `GUILD_CREATE` replay after `READY`. */
            ready_creates?: boolean;
        };
    };
    /** gateway intents bitfield; default 0. */
    intents?: number;
    /** presence sent on identify; `null` = none. */
    presence?: GatewayPresenceUpdateData | null;
    /** enable daily automatic gradual resharding (real discord-proxy-ws; not implemented by the thin mock). */
    auto_resharding?: boolean;
}

// ---------------------------------------------------------------------------
// client half (Bun.connect)
// ---------------------------------------------------------------------------

export interface WsClientOptions {
    /** bot id this client sends commands as (matches `SET_BOT`'s `<bot_id>`). */
    botId?: string | number;
    /** unix socket path (e.g. `/run/discord/ws.sock`). */
    unix?: string;
    /** TCP hostname (default `127.0.0.1`). */
    hostname?: string;
    /** TCP port. */
    port?: number;
}

export interface WsClient {
    /** send a bot-scoped command: `"<id> <bot_id> <command>"`. */
    send(command: string): Promise<string>;
    /** send a global command without the bot id (`SET_BOT`, `DEL_BOT`, `LIST_BOTS`, `PING`). */
    sendRaw(command: string): Promise<string>;
    /** `SET_BOT <bot_id> <token> <config_json>`. */
    setBot(token: string, config?: WsBotConfig, botId?: string | number): Promise<void>;
    /** `DEL_BOT <bot_id>`. */
    delBot(botId?: string | number): Promise<void>;
    /** registered bot ids. */
    listBots(): Promise<string[]>;
    /** `GET_EVENT`: consume one queued event or `null`. */
    getEvent(): Promise<GatewayDispatchPayload | null>;
    /** `BLOCKING_GET_EVENT [secs]`: park this connection until an event or timeout; `null` on timeout. */
    blockingGetEvent(secs?: number): Promise<GatewayDispatchPayload | null>;
    /** `SET_CONFIG <json>`. */
    setConfig(config: WsBotConfig): Promise<void>;
    /** `GET_CONFIG`. */
    getConfig(): Promise<WsBotConfig>;
    /** `QUEUE_STATS`. */
    queueStats(): Promise<{ high: number; medium: number; low: number }>;
    /** `PING`. */
    ping(): Promise<void>;
    close(): void;
    /** stop keeping the process alive — call only during shutdown cleanup. */
    unref(): void;
    /**
     * Build a bot-scoped handle bound to `id` ("pass the id into the
     * children"). Commands issued through it carry `<id>` automatically; you
     * don't need to know or re-pass the bot id.
     */
    forBot(id: string | number): WsBot;
}

/** A bot-scoped view of a {@link WsClient}, bound to a single bot id. */
export interface WsBot {
    /** the bot id this is bound to. */
    readonly id: string;
    /** issue a bot-scoped command (`"<id> <command>"`; no id needed). */
    send(command: string): Promise<string>;
    /** `GET_EVENT`. */
    getEvent(): Promise<GatewayDispatchPayload | null>;
    /** `BLOCKING_GET_EVENT [secs]`. */
    blockingGetEvent(secs?: number): Promise<GatewayDispatchPayload | null>;
    /** `SET_CONFIG <json>` (edit this bot's config). */
    setConfig(config: WsBotConfig): Promise<void>;
    /** `GET_CONFIG`. */
    getConfig(): Promise<WsBotConfig>;
    /** `QUEUE_STATS`. */
    queueStats(): Promise<{ high: number; medium: number; low: number }>;
    /** `WATCHED MESSAGE_CHANNELS SET <guild> <ch1,ch2,...>` — set which channels in a guild produce message events. */
    setSubscribedMessageChannelCache(guildId: string, channelIds: string[] | null): Promise<void>;
    /** `WATCHED MESSAGE_CHANNELS DEL <guild>`. */
    removeGuildSubscribedMessageChannelCache(guildId: string): Promise<void>;
    /** `WATCHED MESSAGE_CHANNELS RESET`. */
    resetSubscribedMessageChannelCache(): Promise<void>;
    /** `WATCHED CHANNELS SET <guild> <ch1,ch2,...>` — set which channels in a guild produce channel events. */
    setSubscribedChannelCache(guildId: string, channelIds: string[] | null): Promise<void>;
    /** `WATCHED CHANNELS DEL <guild>`. */
    removeGuildSubscribedChannelCache(guildId: string): Promise<void>;
    /** `WATCHED CHANNELS RESET`. */
    resetSubscribedChannelCache(): Promise<void>;
}

/** Builder: bind a {@link WsClient} to a bot id, returning a {@link WsBot}. */
export function wsBot(client: Pick<WsClient, "sendRaw">, id: string | number): WsBot {
    const botId = String(id);
    // bot-scoped command on THIS bot id (not whatever the client was built with)
    const send = (command: string) => client.sendRaw(`${botId} ${command}`);
    return {
        id: botId,
        send,
        getEvent: () => send("GET_EVENT").then(parseEvent),
        blockingGetEvent: (secs) => send(`BLOCKING_GET_EVENT${secs !== undefined ? ` ${secs}` : ""}`).then(parseBlocking),
        setConfig: (config) => send(`SET_CONFIG ${JSON.stringify(serializeWsEvents(config))}`).then(assertOk("SET_CONFIG")),
        getConfig: () => send("GET_CONFIG").then((line) => {
            if (!line.startsWith("CONFIG ")) throw new Error(`GET_CONFIG failed: ${line}`);
            return JSON.parse(line.slice("CONFIG ".length)) as WsBotConfig;
        }),
        queueStats: () => send("QUEUE_STATS").then((line) => {
            if (!line.startsWith("STATS ")) throw new Error(`QUEUE_STATS failed: ${line}`);
            return JSON.parse(line.slice("STATS ".length)) as { high: number; medium: number; low: number };
        }),
        setSubscribedMessageChannelCache: (guildId, channelIds) =>
            send(`WATCHED MESSAGE_CHANNELS SET ${guildId} ${channelIds === null ? "0" : channelIds.join(",")}`).then(assertOk("WATCHED MESSAGE_CHANNELS SET")),
        removeGuildSubscribedMessageChannelCache: (guildId) =>
            send(`WATCHED MESSAGE_CHANNELS DEL ${guildId}`).then(assertOk("WATCHED MESSAGE_CHANNELS DEL")),
        resetSubscribedMessageChannelCache: () =>
            send("WATCHED MESSAGE_CHANNELS RESET").then(assertOk("WATCHED MESSAGE_CHANNELS RESET")),
        setSubscribedChannelCache: (guildId, channelIds) =>
            send(`WATCHED CHANNELS SET ${guildId} ${channelIds === null ? "0" : channelIds.join(",")}`).then(assertOk("WATCHED CHANNELS SET")),
        removeGuildSubscribedChannelCache: (guildId) =>
            send(`WATCHED CHANNELS DEL ${guildId}`).then(assertOk("WATCHED CHANNELS DEL")),
        resetSubscribedChannelCache: () =>
            send("WATCHED CHANNELS RESET").then(assertOk("WATCHED CHANNELS RESET")),
    };
}

function assertOk(what: string) { return (reply: string) => { if (!reply.startsWith("OK")) throw new Error(`${what} failed: ${reply}`); }; }

/** Sets can't JSON-serialize; convert event filters to arrays for the wire. */
export function serializeWsEvents<T extends { events?: WsEvents }>(config: T): T {
    if (!config || config.events === null || config.events === undefined) return config;
    const ev = config.events;
    if (ev instanceof Set) return { ...config, events: [...ev] };
    if (Array.isArray(ev)) return config;
    return {
        ...config,
        events: {
            ...(ev.high !== undefined ? { high: [...asSet(ev.high)] } : {}),
            ...(ev.medium !== undefined ? { medium: [...asSet(ev.medium)] } : {}),
            ...(ev.low !== undefined ? { low: [...asSet(ev.low)] } : {}),
        },
    };
}

function asSet(v: string[] | Set<string>): Set<string> { return v instanceof Set ? v : new Set(v); }
function parseEvent(line: string): GatewayDispatchPayload | null {
    if (line.startsWith("EMPTY")) return null;
    const event = eventFromLine(line, "EVENT ");
    if (event) return event;
    throw new Error(`GET_EVENT failed: ${line}`);
}
function parseBlocking(line: string): GatewayDispatchPayload | null {
    if (line.startsWith("TIMEOUT") || line.startsWith("EMPTY")) return null;
    const event = eventFromLine(line, "EVENT ");
    if (event) return event;
    throw new Error(`BLOCKING_GET_EVENT failed: ${line}`);
}

function eventFromLine(line: string, prefix: string): GatewayDispatchPayload | null {
    if (!line.startsWith(prefix)) return null;
    try {
        return JSON.parse(line.slice(prefix.length)) as GatewayDispatchPayload;
    } catch {
        return null;
    }
}

/**
 * Connect to a discord-proxy-ws line-protocol socket. One command per line;
 * responses are matched to requests by correlation id. (Same shape as the
 * `connectGateway` helper in discord-proxy's bun example, trimmed.)
 */
const SPACE_CHAR_CODE = " ".charCodeAt(0);

export async function connectWs(options: WsClientOptions): Promise<WsClient> {
    const botId = options.botId !== undefined ? String(options.botId) : "1";
    const decoder = new TextDecoder();
    const pending = new Map<number, { resolve: (payload: string) => void; reject: (e: Error) => void }>();
    let nextId = 1;
    let buffer = "";
    let scanFrom = 0;
    let dead: Error | null = null;

    const socketHandler = {
        data(_socket: unknown, chunk: Buffer) {
            buffer += decoder.decode(chunk, { stream: true });
            let start = 0;
            for (; ;) {
                const nl = buffer.indexOf("\n", scanFrom);
                if (nl === -1) {
                    scanFrom = buffer.length;
                    break;
                }
                const lineStart = start;
                let space = lineStart;
                while (space < nl && buffer.charCodeAt(space) !== SPACE_CHAR_CODE) space++;
                start = nl + 1;
                scanFrom = start;
                if (space === nl) continue;
                const id = Number.parseInt(buffer.slice(lineStart, space), 10);
                const waiter = pending.get(id);
                if (!waiter) continue;
                pending.delete(id);
                waiter.resolve(buffer.slice(space + 1, nl));
            }
            if (start > 0) {
                buffer = buffer.slice(start);
                scanFrom -= start;
            }
        },
        close() {
            dead ??= new Error(`ws connection closed`);
            for (const waiter of pending.values()) waiter.reject(dead);
            pending.clear();
        },
        error(_socket: unknown, err: Error) {
            dead ??= err;
            for (const waiter of pending.values()) waiter.reject(dead);
            pending.clear();
        },
    };

    const socket = options.unix !== undefined
        ? await Bun.connect({ unix: options.unix, socket: socketHandler })
        : await Bun.connect({ hostname: options.hostname ?? "127.0.0.1", port: options.port ?? 9090, socket: socketHandler });

    const write = (command: string): Promise<string> => {
        if (dead) return Promise.reject(dead);
        const id = nextId++;
        return new Promise<string>((resolve, reject) => {
            pending.set(id, { resolve, reject });
            socket.write(`${id} ${command}\n`);
        });
    };

    const sendRaw = (command: string) => write(command);
    const send = (command: string) => write(`${botId} ${command}`);

    const client: WsClient = {
        send,
        sendRaw,
        async setBot(token, config = {}, id = botId) {
            const reply = await sendRaw(`SET_BOT ${id} ${token} ${JSON.stringify(serializeWsEvents(config))}`);
            if (!reply.startsWith("OK")) throw new Error(`SET_BOT failed: ${reply}`);
        },
        async delBot(id = botId) {
            const reply = await sendRaw(`DEL_BOT ${id}`);
            if (!reply.startsWith("OK")) throw new Error(`DEL_BOT failed: ${reply}`);
        },
        async listBots() {
            const reply = await sendRaw("LIST_BOTS");
            if (!reply.startsWith("BOTS")) throw new Error(`LIST_BOTS failed: ${reply}`);
            try {
                return JSON.parse(reply.slice("BOTS".length).trim() || "[]") as string[];
            } catch {
                return reply.slice("BOTS".length).trim().split(",").filter(Boolean);
            }
        },
        async getEvent() {
            const line = await send("GET_EVENT");
            if (line.startsWith("EMPTY")) return null;
            const event = eventFromLine(line, "EVENT ");
            if (event) return event;
            throw new Error(`GET_EVENT failed: ${line}`);
        },
        async blockingGetEvent(secs) {
            const line = await send(`BLOCKING_GET_EVENT${secs !== undefined ? ` ${secs}` : ""}`);
            if (line.startsWith("TIMEOUT") || line.startsWith("EMPTY")) return null;
            const event = eventFromLine(line, "EVENT ");
            if (event) return event;
            throw new Error(`BLOCKING_GET_EVENT failed: ${line}`);
        },
        async setConfig(config) {
            const reply = await send(`SET_CONFIG ${JSON.stringify(serializeWsEvents(config))}`);
            if (!reply.startsWith("OK")) throw new Error(`SET_CONFIG failed: ${reply}`);
        },
        async getConfig() {
            const line = await send("GET_CONFIG");
            if (!line.startsWith("CONFIG ")) throw new Error(`GET_CONFIG failed: ${line}`);
            return JSON.parse(line.slice("CONFIG ".length)) as WsBotConfig;
        },
        async queueStats() {
            const line = await send("QUEUE_STATS");
            if (!line.startsWith("STATS ")) throw new Error(`QUEUE_STATS failed: ${line}`);
            return JSON.parse(line.slice("STATS ".length)) as { high: number; medium: number; low: number };
        },
        async ping() {
            const reply = await sendRaw("PING");
            if (!reply.startsWith("PONG")) throw new Error(`PING failed: ${reply}`);
        },
        close() {
            dead ??= new Error("ws connection closed by client");
            for (const waiter of pending.values()) waiter.reject(dead);
            pending.clear();
            socket.end();
        },
        unref() {
            socket.unref();
        },
        forBot(id) {
            return wsBot(client, id);
        },
    };

    return client;
}

/** a `WS_SOCKET`-style address: unix path, `unix://`, `tcp://host:port`, `host:port`, or bare port. */
export type WsSocketTarget = { unix: string } | { hostname: string; port: number };

/** parse a `WS_SOCKET` address into `Bun.connect` options. */
export function parseWsSocket(address: string): WsSocketTarget {
    if (/^\d+$/.test(address)) return { hostname: "127.0.0.1", port: Number(address) };
    const stripped = address.replace(/^(tcp:\/\/|unix:\/\/)/, "");
    if (address.startsWith("unix://")) return { unix: stripped };
    if (!address.startsWith("tcp://") && (address.includes("/") || address.endsWith(".sock"))) return { unix: address };
    const idx = stripped.lastIndexOf(":");
    if (idx !== -1 && /^\d+$/.test(stripped.slice(idx + 1))) {
        return { hostname: stripped.slice(0, idx) || "127.0.0.1", port: Number(stripped.slice(idx + 1)) };
    }
    return { unix: address };
}

// ---------------------------------------------------------------------------
// reconnectable client
// ---------------------------------------------------------------------------

export interface ReconnectableWsOptions extends WsClientOptions {
    /** `SET_BOT` replayed on every (re)connect so a restarted proxy re-registers. */
    token?: string;
    /** bot config paired with `token`; default `{}`. */
    config?: WsBotConfig;
}

/** a reconnectable socket: `sendRaw` reconnects + retries once on transport failure. */
export interface ReconnectableWs {
    sendRaw(command: string): Promise<string>;
    send(command: string): Promise<string>;
    setBot(token: string, config?: WsBotConfig, id?: string | number): Promise<void>;
    /** a stable bot-scoped handle bound to `id`. */
    forBot(id: string | number): WsBot;
    /** idempotent shutdown. */
    close(): void;
    /** `PING`. */
    ping(): Promise<void>;
}

/**
 * Like {@link connectWs}, but transport failures trigger one shared reconnect
 * (+ `SET_BOT` replay) and a single retry. `send`/`sendRaw` reject only if the
 * command itself can't be delivered after reconnecting. `close` is idempotent.
 */
export async function connectReconnectable(options: ReconnectableWsOptions, retryUntilReady = true): Promise<ReconnectableWs> {
    const botId = options.botId !== undefined ? String(options.botId) : "1";
    const connectOpts: WsClientOptions = { ...options };
    delete (connectOpts as ReconnectableWsOptions).token;
    delete (connectOpts as ReconnectableWsOptions).config;

    async function open(): Promise<WsClient> {
        const c = await connectWs(connectOpts);
        try {
            if (options.token !== undefined) await c.setBot(options.token, options.config ?? {}, botId);
            return c;
        } catch (e) { try { c.close(); } catch { /* ignore */ } throw e; } // don't leak the freshly opened socket
    }

    let reconnecting: Promise<void> | null = null;
    let pendingNext: WsClient | undefined;   // a socket still being opened; close() must reach it too
    let closed = false;
    const closedError = () => new Error("reconnectable ws closed");

    // retry the initial `open()` until ready (e.g. proxy socket not up yet) unless `retryUntilReady === false`
    let current: WsClient;
    for (let attempt = 1; ; attempt++) {
        if (closed) throw closedError();
        try { current = await open(); break; }
        catch (e) { if (!retryUntilReady) throw e; await Bun.sleep(Math.min(1000 * attempt, 10_000)); }
    }

    async function ensureReconnected(failed: WsClient): Promise<void> {
        if (closed || current !== failed) return;
        if (!reconnecting) {
            reconnecting = (async () => {
                try { failed.close(); } catch { /* ignore */ }
                const next = await open();
                pendingNext = next;
                if (closed) { try { next.close(); } catch { /* ignore */ } pendingNext = undefined; return; }
                current = next; pendingNext = undefined;
            })().finally(() => { reconnecting = null; });
        }
        await reconnecting;
    }

    async function runRaw(command: string): Promise<string> {
        if (closed) throw closedError();
        const failed = current;
        let first: Promise<string>;
        try { first = failed.sendRaw(command); } catch (e) { first = Promise.reject(e); }
        try { return await first; }
        catch {
            if (closed) throw closedError();
            await ensureReconnected(failed);
            if (closed) throw closedError();
            return current.sendRaw(command);
        }
    }

    return {
        sendRaw: runRaw,
        send: (command: string) => runRaw(`${botId} ${command}`),
        async setBot(token: string, config: WsBotConfig = {}, id: string | number = botId): Promise<void> {
            const reply = await runRaw(`SET_BOT ${id} ${token} ${JSON.stringify(serializeWsEvents(config))}`);
            if (!reply.startsWith("OK")) throw new Error(`SET_BOT failed: ${reply}`);
        },
        forBot(id: string | number): WsBot { return wsBot({ sendRaw: runRaw }, id); },
        ping(): Promise<void> { return runRaw("PING").then((r) => { if (!r.startsWith("PONG")) throw new Error(`PING failed: ${r}`); }); },
        close(): void {
            if (closed) return; closed = true; try { current.close(); } catch { /* ignore */ }
            try { pendingNext?.close(); } catch { /* ignore */ } pendingNext = undefined;
        },
    };
}
