import { jest } from "bun:test";
import { inspect } from "node:util";
import * as db from "../../src/utils/db";
import { errorfulChannels } from "../../src/events/message-create";
import { getEnsureMsgDeleteQueue, invalidateCommandIdCache, invalidateGuildInfoCache, removeFromEnsureMsgDeleteQueue } from "../../src/utils/cache";
import { wsBot } from "../../src/utils/discord-proxy-ws";
import type { EventHandler } from "../../src/events/events";
import { createFakeApi, type ApiCall, type FakeApi } from "./fake-api";
import { createFakeRedis, formatCommandArg, type FakeRedis } from "./fake-redis";
import { ID, ID_LABELS, NOW } from "./fixtures";
import { createNormalizer } from "./normalize";

let initialized = false;

async function ensureDb() {
    if (initialized) return;
    await db.initDb();
    initialized = true;
}

async function resetDb() {
    for (const table of ["honeypot_webhooks", "honeypot_reinvite", "honeypot_messages", "honeypot_events", "honeypot_channels", "honeypot_config"]) {
        await db.db.unsafe(`DELETE FROM ${table}`);
    }
}

export type FakeGateway = {
    readonly calls: string[];
    setSubscribedMessageChannelCache(guildId: string, channelIds: string[] | null): Promise<void>;
    setSubscribedChannelCache(guildId: string, channelIds: string[] | null): Promise<void>;
    removeGuildSubscribedMessageChannelCache(guildId: string): Promise<void>;
    removeGuildSubscribedChannelCache(guildId: string): Promise<void>;
};

/** Fake gateway built on the real wsBot builder, recording the exact wire lines sent. */
export function createFakeGateway(): FakeGateway {
    const calls: string[] = [];
    const bot = wsBot({
        sendRaw: async (line: string) => {
            calls.push(line);
            return "OK";
        },
    }, ID.app);
    return { ...bot, calls } as FakeGateway;
}

/** Wraps the real db module so every call a handler makes is recorded as a raw string. */
function createRecordingDb(target: any, calls: string[]): any {
    return new Proxy(target, {
        get(t, prop, receiver) {
            const value = Reflect.get(t, prop, receiver);
            if (typeof value !== "function") return value;
            return (...args: any[]) => {
                calls.push(`${String(prop)}(${args.map(formatCommandArg).join(", ")})`);
                return value.apply(t, args);
            };
        },
    });
}

export type App = {
    api: FakeApi;
    db: typeof db;
    _db: typeof db;
    redis: FakeRedis;
    gateway: FakeGateway;
    logs: string[];
    dbCalls: string[];
    dispatch(handler: EventHandler<any>, data: any, overrides?: { redis?: any; gateway?: any; db?: any }): Promise<void>;
    /** Drive an arbitrary promise with the virtual clock. */
    run<T>(promise: Promise<T>): Promise<T>;
    advance(ms: number): Promise<void>;
    apiSnapshot(): (string | { request: string; reason?: string; body?: any })[];
    dbSnapshot(): string[];
    redisSnapshot(): string[];
    gatewaySnapshot(): string[];
    snapshot(): { api: (string | { request: string; reason?: string; body?: any })[]; db: string[]; redis?: string[]; gateway?: string[]; logs: string[] };
    [Symbol.dispose](): void;
};

export type AppOptions = {
    now?: number;
    seed?: number;
    redis?: boolean;
    gateway?: boolean;
};

function mulberry32(seed: number) {
    let a = seed >>> 0;
    return () => {
        a |= 0;
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

async function flushMicrotasks() {
    for (let i = 0; i < 20; i++) await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    for (let i = 0; i < 20; i++) await Promise.resolve();
}

/** Advances virtual time only while the promise is still pending. */
async function drive<T>(promise: Promise<T>, { maxMs = 300_000, step = 50 } = {}): Promise<T> {
    let settled = false;
    let value!: T;
    let failure!: unknown;
    promise.then((v) => { settled = true; value = v; }, (e) => { settled = true; failure = e; });

    let elapsed = 0;
    while (!settled && elapsed < maxMs) {
        await flushMicrotasks();
        if (settled) break;
        jest.advanceTimersByTime(step);
        elapsed += step;
    }
    await flushMicrotasks();
    if (failure !== undefined) throw failure;
    if (!settled) throw new Error(`drive: handler still pending after ${elapsed}ms of virtual time`);
    return value;
}

function formatLogArg(arg: unknown): string {
    if (arg instanceof Error) return `${arg.name}: ${arg.message}`;
    if (typeof arg === "string") return arg;
    return inspect(arg, { depth: 4, breakLength: Infinity, colors: false });
}

/**
 * Sets up a fake API, redis, gateway, in-memory DB, fake clock, seeded
 * randomness and captured console output, returning a disposable app handle.
 * Dispose (via `using`) restores the real timers and mocks:
 * ```typescript
 * using app = await withApp();
 * // ... use app ...
 * ```
 */
export async function withApp(options: AppOptions = {}): Promise<App> {
    await ensureDb();
    await resetDb();
    errorfulChannels.clear();
    invalidateGuildInfoCache(ID.guild);
    invalidateGuildInfoCache(ID.guild2);
    invalidateCommandIdCache(null);
    await removeFromEnsureMsgDeleteQueue(await getEnsureMsgDeleteQueue());

    const now = options.now ?? NOW;
    jest.useFakeTimers({ now, toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });

    const api = createFakeApi();
    const redis = createFakeRedis();
    const gateway = createFakeGateway();
    const logs: string[] = [];
    const dbCalls: string[] = [];
    const recordingDb = createRecordingDb(db, dbCalls);

    jest.spyOn(Math, "random").mockImplementation(mulberry32(options.seed ?? 42));
    for (const level of ["log", "warn", "error", "info"] as const) {
        jest.spyOn(console, level).mockImplementation((...args: any[]) => { logs.push(`${level}: ${args.map(formatLogArg).join(" ")}`); });
    }
    jest.spyOn(globalThis, "fetch").mockImplementation((async (input: any) => {
        const url = typeof input === "string" ? input : input?.url ?? String(input);
        if (url.includes("honeypot.png")) return new Response(new Uint8Array([137, 80, 78, 71]));
        throw new Error(`Unexpected fetch in test: ${url}`);
    }) as typeof fetch);

    const app: App = {
        api,
        db: recordingDb,
        _db: db,
        redis,
        gateway,
        logs,
        dbCalls,
        dispatch: async (handler, data, overrides = {}) => {
            await drive(handler.handler({
                data,
                api,
                applicationId: ID.app,
                redis: overrides.redis ?? (options.redis ? redis : undefined),
                db: overrides.db ? createRecordingDb(overrides.db, dbCalls) : recordingDb,
                gateway: overrides.gateway ?? (options.gateway === false ? undefined : gateway),
            } as any));
        },
        run: <T>(promise: Promise<T>) => drive(promise),
        advance: async (ms) => {
            jest.advanceTimersByTime(ms);
            await flushMicrotasks();
        },
        apiSnapshot: () => {
            const normalize = createNormalizer(new Map([...Object.entries(ID_LABELS), ...api.labels]));
            return api.calls.map((call: ApiCall) => {
                const params = new URLSearchParams();
                for (const [key, value] of Object.entries(call.query ?? {})) {
                    for (const v of Array.isArray(value) ? value : [value]) params.append(key, v);
                }
                const query = params.toString();
                const request = `${call.method} ${call.route}${query ? `?${query}` : ""}`;
                if (call.body === undefined && !call.reason) return normalize(request);
                return normalize({
                    request,
                    ...(call.reason ? { reason: call.reason } : {}),
                    ...(call.body !== undefined ? { body: call.body } : {}),
                });
            });
        },
        dbSnapshot: () => {
            const normalize = createNormalizer(new Map([...Object.entries(ID_LABELS), ...api.labels]));
            return dbCalls.map((call) => normalize(call));
        },
        redisSnapshot: () => {
            const normalize = createNormalizer(new Map([...Object.entries(ID_LABELS), ...api.labels]));
            return redis.calls.map((call) => normalize(call));
        },
        gatewaySnapshot: () => {
            const normalize = createNormalizer(new Map([...Object.entries(ID_LABELS), ...api.labels]));
            return gateway.calls.map((call) => normalize(call));
        },
        snapshot: () => ({
            api: app.apiSnapshot(),
            db: app.dbSnapshot(),
            ...(redis.calls.length > 0 ? { redis: app.redisSnapshot() } : {}),
            ...(gateway.calls.length > 0 ? { gateway: app.gatewaySnapshot() } : {}),
            logs: createNormalizer(new Map([...Object.entries(ID_LABELS), ...api.labels]))(logs),
        }),
        [Symbol.dispose]() {
            jest.restoreAllMocks();
            jest.useRealTimers();
        },
    };

    return app;
}

/** Convenience for tests that want to throw a REST error from a custom responder. */
export async function discordError(code: number, message = "Missing Permissions", status = 403) {
    const { DiscordAPIError } = await import("@discordjs/rest");
    return new DiscordAPIError({ code, message }, code, status, "POST", `https://discord.com/api/v10/channels/${ID.channelHoneypot}/messages`, { body: undefined, files: undefined });
}

export async function httpError(status = 403, statusText = "Forbidden") {
    const { HTTPError } = await import("@discordjs/rest");
    return new HTTPError(status, statusText, "POST", `https://discord.com/api/v10/channels/${ID.channelHoneypot}/messages`, { body: undefined, files: undefined });
}
