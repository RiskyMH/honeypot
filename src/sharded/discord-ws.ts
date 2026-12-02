import { GatewayDispatchEvents, type GatewayDispatchPayload } from "discord-api-types/v10";
import { Routes, type RESTGetAPIGatewayBotResult } from "discord-api-types/v10";
import { WebSocketManager, WebSocketShardEvents } from "@discordjs/ws";
import { REST } from "@discordjs/rest";
import type { WsBotConfig, WsEventPriority, WsEvents } from "../utils/discord-proxy-ws";

// https://github.com/RiskyMH/discord-proxy compatible gateway server
// Doesn't implement the full feature set, but enough to get honeypot working without needing the full proxy 

process.title = "Honeypot Bot (riskymh.dev) - Websocket Shard Worker";

process.on('uncaughtException', (err) => console.error(`Unhandled Exception: ${err}`));
process.on('unhandledRejection', (reason, promise) => console.error(`Unhandled Rejection at: ${promise}, reason: ${reason}`));

const WS_SOCKET = process.env.WS_SOCKET ?? "9090";

/** events filtered for bot-message policy, matching discord-proxy-ws. */
const MESSAGE_EVENTS = new Set<string>([
    GatewayDispatchEvents.MessageCreate,
    GatewayDispatchEvents.MessageUpdate,
]);

/** `READY` / `RESUMED` are lifecycle-only unless named explicitly. */
const LIFECYCLE_EVENTS = new Set<string>([GatewayDispatchEvents.Ready, GatewayDispatchEvents.Resumed]);

/** events filtered by `WATCHED MESSAGE_CHANNELS`. */
const MESSAGE_CHANNEL_EVENTS = new Set<string>([
    GatewayDispatchEvents.MessageCreate,
    GatewayDispatchEvents.MessageUpdate,
    GatewayDispatchEvents.MessageDelete,
    GatewayDispatchEvents.MessageDeleteBulk,
    GatewayDispatchEvents.MessageReactionAdd,
    GatewayDispatchEvents.MessageReactionRemove,
    GatewayDispatchEvents.MessageReactionRemoveAll,
    GatewayDispatchEvents.MessageReactionRemoveEmoji,
    GatewayDispatchEvents.MessagePollVoteAdd,
    GatewayDispatchEvents.MessagePollVoteRemove,
]);

/** events filtered by `WATCHED CHANNELS`. */
const CHANNELS_FILTER_EVENTS = new Set<string>([
    GatewayDispatchEvents.ChannelCreate,
    GatewayDispatchEvents.ChannelUpdate,
    GatewayDispatchEvents.ChannelDelete,
    GatewayDispatchEvents.ThreadCreate,
    GatewayDispatchEvents.ThreadUpdate,
    GatewayDispatchEvents.ThreadDelete,
    GatewayDispatchEvents.ThreadMembersUpdate,
    GatewayDispatchEvents.ChannelPinsUpdate,
]);

/** snowflake ids arrive as numeric strings; `0` is the reserved "no channel" key. */
const CHANNEL_ZERO = "0";

export interface WsProxyOptions {
    /** listen on this unix socket path. */
    unix?: string;
    /** listen on TCP instead: port (and optional hostname, default `0.0.0.0`). */
    port?: number;
    hostname?: string;
    /** optional log sink. */
    onLog?(message: string): void;
}

export interface WsProxyServer {
    /** socket path or `host:port` clients should connect to. */
    address: string;
    stop(closeActiveConnections?: boolean): void;
    /** registered bots. */
    bots?: Map<string, WsProxyBot>;
}

interface QueuedEvent {
    event: GatewayDispatchPayload;
    priority: WsEventPriority;
}

/** a parked blocking reader; `done` resolves it, tagged with its `socket`. */
interface Waiter { done: (event: GatewayDispatchPayload | null) => void; socket?: unknown }

/** per-connection socket state. */
interface SockData { inBuffer: string; queue: Promise<void>; out: Buffer[]; decoder: TextDecoder }

/** max buffered bytes for a single un-terminated line before we drop it. */
const MAX_LINE_BYTES = 4 * 1024 * 1024;

export class WsProxyBot {
    readonly id: string;
    token: string;
    config: Required<Pick<WsBotConfig, "events" | "intents">> & WsBotConfig;
    private gateway: WebSocketManager | null = null;
    private queues: Record<WsEventPriority, GatewayDispatchPayload[]> = { high: [], medium: [], low: [] };
    private waiters = new Set<Waiter>();
    /** `READY.d.guilds` ids to consume for ready_creates=false replay suppression. */
    private pendingReadyGuilds: Set<string> | null = null;
    /** per-guild watched message channels (WATCHED MESSAGE_CHANNELS); absent guild = open. */
    watchedMessageChannels = new Map<string, Set<string>>();
    /** per-guild watched channels (WATCHED CHANNELS); absent guild = open. */
    watchedChannels = new Map<string, Set<string>>();

    private readonly onLog: (m: string) => void;

    constructor(id: string, token: string, config: WsBotConfig, onLog: (m: string) => void) {
        this.id = id;
        this.token = token;
        this.onLog = onLog;
        this.config = normalizeConfig(config);
        this.startGateway();
    }

    private startGateway(): void {
        void this.gateway?.destroy({});
        this.pendingReadyGuilds = null; // reset replay tracking per (re)connect
        const manager = new WebSocketManager({
            token: this.token,
            intents: this.config.intents ?? 0,
            shardCount: null,
            initialPresence: this.config.presence ?? undefined,

        });
        manager.on(WebSocketShardEvents.Dispatch, (event) => this.enqueue(event));
        manager.on(WebSocketShardEvents.Error, (err) => this.onLog(`[bot ${this.id}] shard error: ${err.message}`));
        this.gateway = manager;
        void (async () => {
            const rest = new REST().setToken(this.token);
            const gatewayInformation = await rest.get(Routes.gatewayBot()) as RESTGetAPIGatewayBotResult;
            await manager.connect({ gatewayInformation });
        })().catch((err) => this.onLog(`[bot ${this.id}] gateway start failed: ${err}`));
    }

    stop(): void {
        void this.gateway?.destroy({});
        this.gateway = null;
        for (const w of this.waiters) w.done(null);
        this.waiters.clear();
    }

    /**
     * `SET_BOT` on an existing bot: merge partial config over current (like
     * discord-proxy-ws), no-op when nothing relevant changed, keep the queue;
     * token change / intents / presence change restarts the gateway.
     */
    reapply(token: string, incoming: WsBotConfig): void {
        const prevToken = this.token;
        const prevIntents = this.config.intents ?? 0;
        const prevPresence = JSON.stringify(this.config.presence ?? null);
        this.token = token;
        this.config = mergeConfig(this.config, incoming);
        const tokenChanged = token !== prevToken;
        const intentsChanged = (this.config.intents ?? 0) !== prevIntents;
        const presenceChanged = JSON.stringify(this.config.presence ?? null) !== prevPresence;
        if (tokenChanged || intentsChanged || presenceChanged) this.startGateway();
    }

    setConfig(config: WsBotConfig): void {
        const prevIntents = this.config.intents ?? 0;
        const prevPresence = JSON.stringify(this.config.presence ?? null);
        this.config = mergeConfig(this.config, config);
        if ((this.config.intents ?? 0) !== prevIntents || JSON.stringify(this.config.presence ?? null) !== prevPresence) {
            this.startGateway();
        }
    }

    getConfig(): WsBotConfig {
        return this.config;
    }

    queueStats(): { high: number; medium: number; low: number } {
        return { high: this.queues.high.length, medium: this.queues.medium.length, low: this.queues.low.length };
    }

    /** drop all queued events (e.g. on memory pressure). */
    clearQueue(): void {
        this.queues.high.length = 0;
        this.queues.medium.length = 0;
        this.queues.low.length = 0;
    }

    /** pop highest-priority queued event. */
    popEvent(): GatewayDispatchPayload | null {
        for (const lane of ["high", "medium", "low"] as const) {
            const event = this.queues[lane].shift();
            if (event) return event;
        }
        return null;
    }

    /** blocking pop; parks a callback in `waiters`, resolves `null` on timeout. */
    blockingPop(secs?: number, socket?: unknown): Promise<GatewayDispatchPayload | null> {
        const immediate = this.popEvent();
        if (immediate) return Promise.resolve(immediate);
        return new Promise((resolve) => {
            let timer: ReturnType<typeof setTimeout> | null = null;
            const waiter: Waiter = { socket, done: (_event) => { } };
            waiter.done = (event) => { if (timer) clearTimeout(timer); this.waiters.delete(waiter); resolve(event); };
            if (secs !== undefined && secs > 0) timer = setTimeout(() => waiter.done(null), secs * 1000);
            this.waiters.add(waiter);
        });
    }

    /** release parked waiters belonging to a disconnected socket (resolve `null`). */
    releaseWaiters(socket: unknown): void {

        for (const waiter of [...this.waiters]) if (waiter.socket === socket) waiter.done(null);
    }

    /** dispatch an event (gateway callback target; also usable directly). */
    enqueue(event: GatewayDispatchPayload): void {
        if (!this.shouldDeliver(event)) return;
        // hand straight to a parked blocking reader if there is one (FIFO fairness)
        const waiter = this.waiters.values().next().value;
        if (waiter) { this.waiters.delete(waiter); waiter.done(event); return; }
        // (no parked reader -> event is queued)
        const queued: QueuedEvent = { event, priority: priorityFor(event, this.config.events) };
        this.queues[queued.priority].push(queued.event);
    }

    private shouldDeliver(event: GatewayDispatchPayload): boolean {
        const t = event.t ?? "";
        const d = (event as { d?: any }).d;

        // lifecycle events are only forwarded when named explicitly
        if (LIFECYCLE_EVENTS.has(t) && !namesEvent(this.config.events, t)) return false;

        // ---- guild_create.ready_creates=false: suppress GUILD_CREATE replay ----
        // Discord replays GUILD_CREATE for guilds in READY.d.guilds; with
        // ready_creates=false we drop only those replays (per reconnect), not
        // genuine later guilds; GUILD_DELETE still passes + consumes the id.
        if (t === GatewayDispatchEvents.Ready) {
            if (this.config.event_config?.guild_create?.ready_creates === false) {
                const ids = Array.isArray(d?.guilds) ? d.guilds : [];
                const set = new Set<string>();
                for (const g of ids) { const id = snowflake(g?.id); if (id) set.add(id); }
                this.pendingReadyGuilds = set.size ? set : null;
            } else { this.pendingReadyGuilds = null; }
        }
        if (this.pendingReadyGuilds && (t === GatewayDispatchEvents.GuildCreate || t === GatewayDispatchEvents.GuildDelete)) {
            const id = snowflake(d?.id);
            if (id && this.pendingReadyGuilds.has(id)) {
                this.pendingReadyGuilds.delete(id);
                if (t === GatewayDispatchEvents.GuildCreate) return false; // replay suppressed
                // GUILD_DELETE is a real state change: consume id but forward
            }
        }

        // event-name filter
        if (this.config.events !== null && this.config.events !== undefined && !namesEvent(this.config.events, t)) return false;

        // ---- channel filters (match discord-proxy-ws FilterKind) ----
        const kind = channelFilterKind(t);
        if (kind !== null) {
            const guildId = snowflake(d?.guild_id);
            if (guildId !== null) { // DMs (no guild_id) always delivered
                const key = channelKeyFor(t, d, kind);
                const watched = kind === "message_channels" ? this.watchedMessageChannels.get(guildId) : this.watchedChannels.get(guildId);
                if (watched !== undefined) {
                    if (!watched.has(key)) return false;
                } else {
                    // no per-guild entry: `filtered_list` policy (default open)
                    const filteredList = kind === "message_channels"
                        ? this.config.event_config?.messages?.filtered_list
                        : this.config.event_config?.channels?.filtered_list;
                    if (filteredList === "closed") return false;
                }
            }
        }

        // messages.bot_messages policy (only create/update carry author)
        if (MESSAGE_EVENTS.has(t)) {
            const policy = this.config.event_config?.messages?.bot_messages ?? false;
            const isBot = d?.author?.bot === true;
            if (isBot && policy !== true) {
                // `"interactions"` = only interaction-tied bot messages; upstream checks `interaction_metadata`
                const interactionTied = policy === "interactions" && d?.interaction_metadata != null;
                if (!interactionTied) return false;
            }
        }

        return true;
    }
}

/** resolved defaults for `event_config` (matches discord-proxy-ws `EventConfig::resolved`). */
function defaultEventConfig(): NonNullable<WsBotConfig["event_config"]> {
    return {
        messages: { bot_messages: false, filtered_list: "open" },
        channels: { filtered_list: "open" },
        guild_create: { ready_creates: true },
    };
}

function normalizeConfig(config: WsBotConfig | null | undefined): WsProxyBot["config"] {
    const intents = typeof config?.intents === "number" ? config.intents : 0;
    return {
        ...config,
        events: normalizeEvents(config?.events),
        intents,
        event_config: mergeEventConfig(defaultEventConfig(), config?.event_config ?? null),
        auto_resharding: config?.auto_resharding ?? false,
    };
}

/** `events` null/absent = everything; arrays/sets accepted; stored as `Set`. */
function normalizeEvents(events: WsEvents | undefined): WsEvents {
    if (events === null || events === undefined) return null;
    if (events instanceof Set) return events.size ? events : null; // empty array/set => all events
    if (Array.isArray(events)) return events.length ? new Set(events) : null; // `[]` => all events (upstream)
    // object form; an object with no usable high/medium/low keys keeps current -> `null`(all) when fresh
    const out: { high?: Set<string>; medium?: Set<string>; low?: Set<string> } = {};
    let any = false;
    for (const lane of ["high", "medium", "low"] as const) {
        const v = (events as any)[lane];
        if (v === undefined) continue;
        any = true;
        const list = v instanceof Set ? [...v] : Array.isArray(v) ? v : [];
        out[lane] = new Set(list.filter((x): x is string => typeof x === "string"));
    }
    return any ? out : null;
}

function has(o: unknown, k: string): boolean { return !!o && Object.prototype.hasOwnProperty.call(o, k); }

/**
 * merge a partial `SET_BOT`/`SET_CONFIG` update over current config, matching
 * discord-proxy-ws: **omitted fields keep current; explicit `null` resets to
 * the documented default**; nested `event_config` sections merge; `events`
 * `[]`/`{}`-empty ⇒ all events; `intents` omitted/`null` keeps current,
 * `intents:0` clears; `presence:null` clears; `auto_resharding:null` resets `false`.
 */
function mergeConfig(base: WsBotConfig, incoming: WsBotConfig | null | undefined): WsProxyBot["config"] {
    const b = base as WsBotConfig;
    if (!incoming) return normalizeConfig(b);

    const out: WsBotConfig = { ...b };

    // events
    if (has(incoming, "events")) {
        const parsed = parseEventsValue((incoming as any).events);
        if (!parsed.keep) out.events = parsed.value;
    }
    // intents: omitted/`null` keeps current; `0` clears; non-number keeps current
    if (has(incoming, "intents")) {
        const v = (incoming as any).intents;
        if (typeof v === "number" && Number.isFinite(v)) out.intents = v;
    }
    // presence: omitted keeps; `null` clears
    if (has(incoming, "presence")) out.presence = ((incoming as any).presence ?? null) as WsBotConfig["presence"];
    // auto_resharding: omitted keeps; `null` resets to `false`; bool sets; malformed keeps current (matches discord-proxy-ws)
    if (has(incoming, "auto_resharding")) {
        const v = (incoming as any).auto_resharding;
        out.auto_resharding = v === null ? false : (typeof v === "boolean" ? v : out.auto_resharding);
    }
    // event_config: omitted keeps; `null` resets all sections to defaults; object merges per-field
    if (has(incoming, "event_config")) out.event_config = mergeEventConfig(b.event_config ?? defaultEventConfig(), (incoming as any).event_config ?? null);

    return normalizeConfig(out);
}

/** parse an incoming `events` value; `keep` = leave current untouched. */
function parseEventsValue(value: unknown): { keep: true } | { keep: false; value: WsEvents } {
    if (value === null) return { keep: false, value: null };           // explicit null => all events
    if (value === undefined) return { keep: true };                     // omitted => keep
    if (Array.isArray(value)) {
        if (value.length === 0) return { keep: false, value: null };    // `[]` => all
        // a non-string item poisons the whole value => keep current (matches discord-proxy-ws `events_value_to_filter`)
        if (!value.every((x): x is string => typeof x === "string")) return { keep: true };
        return { keep: false, value: new Set(value) };
    }
    if (value instanceof Set) return { keep: false, value: value.size ? value : null };
    if (typeof value === "object") {
        const o = value as Record<string, unknown>;
        if (!has(o, "high") && !has(o, "medium") && !has(o, "low")) return { keep: true }; // `{}` => keep current
        const out: { high?: Set<string>; medium?: Set<string>; low?: Set<string> } = {};
        for (const lane of ["high", "medium", "low"] as const) {
            if (!has(o, lane)) continue;
            const list = o[lane];
            const arr = list instanceof Set ? [...list] : Array.isArray(list) ? list : [];
            out[lane] = new Set(arr.filter((x): x is string => typeof x === "string"));
        }
        return { keep: false, value: out };
    }
    return { keep: true }; // malformed => keep current
}

/** nested `event_config` merge with null-reset + keep-on-omit (matches discord-proxy-ws). */
function mergeEventConfig(
    base: WsBotConfig["event_config"],
    incoming: WsBotConfig["event_config"] | null,
): NonNullable<WsBotConfig["event_config"]> {
    const b = base ?? defaultEventConfig();
    if (incoming === null) return defaultEventConfig();          // `event_config:null` resets all sections
    if (incoming === undefined) return b;                        // omitted keeps
    const out = { ...b };
    const inc = incoming as Record<string, any>;

    if (has(inc, "messages")) {
        if (inc.messages === null) out.messages = { bot_messages: false, filtered_list: "open" };
        else {
            const m = inc.messages ?? {};
            const bm = { ...(b.messages ?? { bot_messages: false as const, filtered_list: "open" as const }) };
            // null→drop, true→all, "interactions"; null→open/"closed"; malformed keeps current (matches discord-proxy-ws)
            if (has(m, "bot_messages")) {
                const v = m.bot_messages;
                bm.bot_messages = v === null ? false : (v === true || v === "interactions" ? v : (v === false ? false : bm.bot_messages));
            }
            if (has(m, "filtered_list")) {
                const v = m.filtered_list;
                bm.filtered_list = v === null ? "open" : (v === "closed" ? "closed" : (v === "open" ? "open" : bm.filtered_list));
            }
            out.messages = bm;
        }
    }
    if (has(inc, "channels")) {
        if (inc.channels === null) out.channels = { filtered_list: "open" };
        else {
            const c = inc.channels ?? {};
            const bc = { ...(b.channels ?? { filtered_list: "open" as const }) };
            if (has(c, "filtered_list")) {
                const v = c.filtered_list;
                bc.filtered_list = v === null ? "open" : (v === "closed" ? "closed" : (v === "open" ? "open" : bc.filtered_list)); // null=>open, malformed keeps
            }
            out.channels = bc;
        }
    }
    if (has(inc, "guild_create")) {
        if (inc.guild_create === null) out.guild_create = { ready_creates: true };
        else {
            const g = inc.guild_create ?? {};
            const bg = { ...(b.guild_create ?? { ready_creates: true }) };
            // null→true, bool sets, malformed keeps current
            if (has(g, "ready_creates")) {
                const v = g.ready_creates;
                bg.ready_creates = v === null ? true : (typeof v === "boolean" ? v : bg.ready_creates);
            }
            out.guild_create = bg;
        }
    }
    return out;
}

/** `events` null/absent = everything; array or object form both count. */
function namesEvent(events: WsEvents | undefined, t: string): boolean {
    if (events === null || events === undefined) return true;
    if (events instanceof Set) return events.has(t);
    if (Array.isArray(events)) return events.includes(t);
    return Boolean(hasEvent(events.high, t) || hasEvent(events.medium, t) || hasEvent(events.low, t));
}

/** convert `events` Sets back to JSON-serializable arrays for GET_CONFIG. */
function serializeConfigEvents(config: WsBotConfig): WsBotConfig {
    const ev = config.events;
    const events =
        !ev ? [] // events `null`(all) emitted as `[]`, never `null` (matches discord-proxy-ws `as_socket_config`)
            : ev instanceof Set ? [...ev]
                : Array.isArray(ev) ? ev
                    : {
                        ...(ev.high !== undefined ? { high: [...ev.high] } : {}),
                        ...(ev.medium !== undefined ? { medium: [...ev.medium] } : {}),
                        ...(ev.low !== undefined ? { low: [...ev.low] } : {}),
                    };
    // only known keys; no unknown echo
    return {
        events,
        event_config: config.event_config,
        intents: config.intents ?? 0,
        presence: config.presence ?? null,
        auto_resharding: config.auto_resharding ?? false,
    };
}

function hasEvent(set: string[] | Set<string> | undefined, t: string): boolean {
    if (!set) return false;
    return set instanceof Set ? set.has(t) : set.includes(t);
}

/** which channel-filter kind governs this event (matches discord-proxy-ws `FilterKind::from_key`). */
function channelFilterKind(t: string): "message_channels" | "channels" | null {
    if (MESSAGE_CHANNEL_EVENTS.has(t)) return "message_channels";
    if (CHANNELS_FILTER_EVENTS.has(t)) return "channels";
    return null;
}

/** the watched-channel key for an event; missing/null id => `0`. */
function channelKeyFor(t: string, d: any, kind: "message_channels" | "channels"): string {
    if (kind === "message_channels") return snowflake(d?.channel_id) ?? CHANNEL_ZERO;
    // WATCHED CHANNELS: create matches parent, update/delete match own id, pins match channel_id
    if (t === GatewayDispatchEvents.ChannelCreate || t === GatewayDispatchEvents.ThreadCreate) return snowflake(d?.parent_id) ?? CHANNEL_ZERO;
    if (t === GatewayDispatchEvents.ChannelPinsUpdate) return snowflake(d?.channel_id) ?? CHANNEL_ZERO;
    return snowflake(d?.id) ?? CHANNEL_ZERO; // CHANNEL_UPDATE/DELETE, THREAD_UPDATE/DELETE, THREAD_MEMBERS_UPDATE
}

/** snowflake id as string, or `null`. */
function snowflake(v: unknown): string | null {
    if (v === null || v === undefined) return null;
    if (typeof v === "number" && Number.isFinite(v)) return String(v);
    if (typeof v === "string" && v.length > 0) return v;
    return null;
}

function priorityFor(event: GatewayDispatchPayload, events: WsEvents | undefined): WsEventPriority {
    const t = event.t ?? "";
    // pinned priorities win
    if (events && !Array.isArray(events) && !(events instanceof Set)) {
        if (hasEvent(events.high, t)) return "high";
        if (hasEvent(events.medium, t)) return "medium";
        if (hasEvent(events.low, t)) return "low";
    }
    // defaults matching discord-proxy-ws: interactions high, messages medium, rest low
    if (t === GatewayDispatchEvents.InteractionCreate) return "high";
    if (channelFilterKind(t) === "message_channels") return "medium"; // discord-proxy-ws `FilterKind::MessageChannels`
    return "low";
}

/**
 * Start the thin backup discord-proxy-ws-compatible proxy on `Bun.listen`.
 * Clients register bots with `SET_BOT` exactly like the real proxy; gateway
 * connections are opened per bot on demand. Not persistent; minimal command
 * subset.
 */
export function listenWs(options: WsProxyOptions): WsProxyServer {
    const onLog = options.onLog ?? ((m) => console.log(`[discord-proxy-ws.ts] ${m}`));
    const bots = new Map<string, WsProxyBot>();

    const socketHandler = {
        open(socket: Bun.Socket<SockData>) {
            socket.data = { inBuffer: "", queue: Promise.resolve(), out: [], decoder: new TextDecoder() };
        },
        data(socket: Bun.Socket<SockData>, chunk: Buffer) {
            socket.data.inBuffer += socket.data.decoder.decode(chunk, { stream: true });
            let nl: number;
            while ((nl = socket.data.inBuffer.indexOf("\n")) !== -1) {
                const line = socket.data.inBuffer.slice(0, nl).replace(/\r$/, "");
                socket.data.inBuffer = socket.data.inBuffer.slice(nl + 1);
                if (line.length === 0) continue;
                // replies ordered per connection: chain commands
                socket.data.queue = socket.data.queue
                    .then(() => handleLine(socket, line, bots, onLog))
                    .catch((err) => onLog(`command error: ${err}`));
            }
            // guard against a client streaming an unbounded line
            if (socket.data.inBuffer.length > MAX_LINE_BYTES) {
                onLog(`dropping oversized line (${socket.data.inBuffer.length} bytes)`);
                socket.data.inBuffer = "";
            }
        },
        drain(socket: Bun.Socket<SockData>) { drainOut(socket); },
        close(socket: Bun.Socket<SockData>) {
            // release any parked BLOCKING_GET_EVENT on this socket so it can't steal events from a reconnect
            for (const bot of bots.values()) bot.releaseWaiters(socket);
        },
        error(_socket: Bun.Socket<SockData>, err: Error) { onLog(`socket error: ${err.message}`); },

    };

    const listener = options.unix !== undefined
        ? Bun.listen<SockData>({ unix: options.unix, socket: socketHandler })
        : Bun.listen<SockData>({
            hostname: options.hostname ?? "0.0.0.0",
            port: options.port ?? 9090,
            socket: socketHandler,
        });

    const address = options.unix ?? `${options.hostname ?? "0.0.0.0"}:${options.port ?? 9090}`;
    onLog(`listening on ${address}`);

    // OS memory pressure -> drop queued events before we're OOM-killed
    const onMemoryPressure = (level?: string) => {
        if (level !== "critical") return;
        let cleared = 0;
        for (const bot of bots.values()) { const st = bot.queueStats(); cleared += st.high + st.medium + st.low; bot.clearQueue(); }
        onLog(`memoryPressure${level ? ` (${level})` : ""}: cleared ${cleared} queued event(s)`);
    };
    process.on("memoryPressure", onMemoryPressure);

    return {
        address,
        /** test/inspect: registered bots. */
        bots,
        stop(closeActiveConnections = true) {
            process.off("memoryPressure", onMemoryPressure);
            listener.stop(closeActiveConnections);
            for (const bot of bots.values()) bot.stop();
            bots.clear();
        },
    };
}

type WsSocket = Bun.Socket<SockData>;

/** split next ASCII-whitespace token, trimming leading whitespace (matches discord-proxy-ws `split_token`). */
function splitToken(s: string): [string, string] | null {
    const t = s.replace(/^[\t\n\r\f\v ]+/, "");
    if (t.length === 0) return null;
    const m = /[\t\n\r\f\v ]/.exec(t);
    if (!m) return [t, ""];
    return [t.slice(0, m.index), t.slice(m.index).replace(/^[\t\n\r\f\v ]+/, "")];
}

/**
 * `socket.write` is unbuffered + non-blocking and can write fewer bytes
 * (backpressure); big `GUILD_CREATE`/`EVENT` lines would be truncated. Queue
 * + flush on `drain`.
 */
function sendSocket(socket: Bun.Socket<SockData>, line: string): void {
    socket.data.out.push(Buffer.from(line, "utf8"));
    drainOut(socket);
}
function drainOut(socket: Bun.Socket<SockData>): void {
    const out = socket.data.out;
    while (out.length > 0) {
        const cur = out[0]!;
        const n = socket.write(cur);
        if (n < 0) return; // closed
        if (n < cur.length) { out[0] = cur.subarray(n); return; } // backpressure; resume on drain
        out.shift();
    }
}

async function handleLine(socket: WsSocket, line: string, bots: Map<string, WsProxyBot>, onLog: (m: string) => void): Promise<void> {
    // `<id> <...>`; correlation id echoed back (matches discord-proxy-ws `split_token`: any ASCII whitespace + leading-trim)
    const first = splitToken(line);
    if (!first) { sendSocket(socket, `0 ERR missing correlation id\n`); return; }
    const id = first[0];
    const rest = first[1];
    const reply = (payload: string) => { try { sendSocket(socket, `${id} ${payload}\n`); } catch (e) { onLog(`Error writing to socket: ${e}`); /* closed */ } };

    // global commands
    if (rest === "PING") return reply("PONG");
    if (rest === "LIST_BOTS") return reply(`BOTS ${JSON.stringify([...bots.keys()])}`);

    if (rest.startsWith("SET_BOT ")) {
        // SET_BOT <bot_id> <token> <config_json>
        const p1 = rest.indexOf(" ", "SET_BOT ".length);
        if (p1 === -1) return reply("ERR invalid SET_BOT");
        const botId = rest.slice("SET_BOT ".length, p1);
        const p2 = rest.indexOf(" ", p1 + 1);
        const token = p2 === -1 ? rest.slice(p1 + 1) : rest.slice(p1 + 1, p2);
        const configJson = p2 === -1 ? "{}" : rest.slice(p2 + 1);
        let config: WsBotConfig;
        try { config = JSON.parse(configJson || "{}") as WsBotConfig; } catch { return reply("ERR invalid config"); }
        if (!botId || !token) return reply("ERR invalid bot_id");
        const existing = bots.get(botId);
        if (existing) existing.reapply(token, config);
        else bots.set(botId, new WsProxyBot(botId, token, config, onLog));
        return reply("OK");
    }

    if (rest.startsWith("DEL_BOT ")) {
        const botId = rest.slice("DEL_BOT ".length);
        bots.get(botId)?.stop();
        bots.delete(botId);
        return reply("OK");
    }

    // bot-scoped commands: `<bot_id> <command...>`
    const sp2 = rest.indexOf(" ");
    const botId = sp2 === -1 ? rest : rest.slice(0, sp2);
    const command = sp2 === -1 ? "" : rest.slice(sp2 + 1);
    const bot = bots.get(botId);
    if (!bot) return reply("ERR bot not found");

    if (command === "GET_EVENT") {
        const event = bot.popEvent();
        return reply(event ? `EVENT ${JSON.stringify(event)}` : "EMPTY");
    }
    if (command === "BLOCKING_GET_EVENT" || command.startsWith("BLOCKING_GET_EVENT ")) {
        const secsRaw = command.slice("BLOCKING_GET_EVENT".length).trim();
        const secs = secsRaw === "" ? undefined : Number(secsRaw);
        if (secsRaw !== "" && !Number.isFinite(secs)) return reply("ERR usage: BLOCKING_GET_EVENT [timeout_secs]");
        const event = await bot.blockingPop(Number.isFinite(secs as number) ? secs : undefined, socket);
        return reply(event ? `EVENT ${JSON.stringify(event)}` : "TIMEOUT");
    }
    // `WATCHED <kind> <action>`, kind = MESSAGE_CHANNELS | CHANNELS; top-level `WATCHED RESET` clears all kinds.
    if (command === "WATCHED RESET") {
        bot.watchedMessageChannels.clear();
        bot.watchedChannels.clear();
        return reply("OK");
    }
    if (command.startsWith("WATCHED ")) {
        const after = command.slice("WATCHED ".length);
        const spKind = after.indexOf(" ");
        const kindName = spKind === -1 ? after : after.slice(0, spKind);
        const kindAction = spKind === -1 ? "" : after.slice(spKind + 1);
        const watched = kindName === "MESSAGE_CHANNELS" ? bot.watchedMessageChannels
            : kindName === "CHANNELS" ? bot.watchedChannels
                : null;
        if (!watched) return reply(`ERR unknown WATCHED type: ${kindName}`);
        // per-kind RESET
        if (kindAction === "RESET") { watched.clear(); return reply("OK"); }
        if (kindAction.startsWith("SET ") || kindAction === "SET") {
            const rest = kindAction === "SET" ? "" : kindAction.slice("SET ".length).trim();
            const sp = rest.indexOf(" ");
            const guild = sp === -1 ? rest : rest.slice(0, sp);
            const chans = sp === -1 ? "" : rest.slice(sp + 1);
            const list = chans.split(",").map((c) => c.trim()).filter(Boolean);
            if (!guild) return reply(`ERR usage: WATCHED ${kindName} SET <guild_id> <ch1,ch2,...>`);
            if (list.length === 0) return reply("ERR no valid channel_ids");
            // a lone `0` blocks every channel in that guild
            watched.set(guild, new Set(list.length ? list : [CHANNEL_ZERO]));
            return reply("OK");
        }
        if (kindAction.startsWith("DEL ")) {
            const guild = kindAction.slice("DEL ".length).trim();
            if (!guild) return reply("ERR invalid guild_id");
            watched.delete(guild);
            return reply("OK");
        }
        return reply(`ERR unknown WATCHED ${kindName} action: ${kindAction || after.slice(spKind + 1)}`);
    }
    if (command === "QUEUE_STATS") return reply(`STATS ${JSON.stringify(bot.queueStats())}`);
    if (command === "GET_CONFIG") return reply(`CONFIG ${JSON.stringify(serializeConfigEvents(bot.getConfig()))}`);
    if (command.startsWith("SET_CONFIG ")) {
        let config: WsBotConfig;
        try { config = JSON.parse(command.slice("SET_CONFIG ".length)) as WsBotConfig; } catch { return reply("ERR invalid config"); }
        bot.setConfig(config);
        return reply("OK");
    }

    return reply(`ERR unknown command: ${command}`);
}


// ---------------------------------------------------------------------------
// run as a standalone server
// ---------------------------------------------------------------------------

if (import.meta.main) {
    const isTcp = /^\d+$/.test(WS_SOCKET);
    const unix = WS_SOCKET.replace(/^unix:\/\//, "").replace(/^tcp:\/\//, ""); // tolerate scheme prefix
    const server = listenWs(
        isTcp
            ? { port: Number(WS_SOCKET), hostname: process.env.WS_HOSTNAME ?? "0.0.0.0" }
            : { unix },
    );
    console.log(`discord-ws server listening on ${server.address}`);
    const shutdown = () => { server.stop(); process.exit(0); };
    process.on("SIGTERM", shutdown);
    process.on("SIGINT", shutdown);
}
