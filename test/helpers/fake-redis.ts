/**
 * Small in-memory stand-in for the handful of Bun.RedisClient calls the bot
 * makes. Commands are recorded as raw strings so tests can assert side effects.
 */

/** Formats a command argument for raw-string recording: strings quoted, objects as JSON. */
export function formatCommandArg(value: any): string {
    if (value === undefined) return "undefined";
    if (typeof value === "string") return JSON.stringify(value);
    if (value === null || typeof value !== "object") return String(value);
    try {
        return JSON.stringify(value) ?? String(value);
    } catch {
        return String(value);
    }
}

export function createFakeRedis() {
    const hashes = new Map<string, Map<string, string>>();
    const sets = new Map<string, Set<string>>();
    const keyValues = new Map<string, string>();
    const calls: string[] = [];
    const published: { channel: string; payload: any }[] = [];

    const hash = (key: string) => {
        let h = hashes.get(key);
        if (!h) hashes.set(key, (h = new Map()));
        return h;
    };
    const set = (key: string) => {
        let s = sets.get(key);
        if (!s) sets.set(key, (s = new Set()));
        return s;
    };
    const record = (method: string, args: any[]) => calls.push(`${method.toUpperCase()} ${args.map(formatCommandArg).join(" ")}`);

    const redis = {
        calls,
        published,
        hashes,
        sets,
        keyValues,
        async hget(key: string, field: string) {
            record("hget", [key, field]);
            return hash(key).get(field) ?? null;
        },
        async hsetex(key: string, ...args: any[]) {
            record("hsetex", [key, ...args]);
            const fieldsAt = args.indexOf("FIELDS");
            if (fieldsAt === -1) return 1;
            const pairs = args.slice(fieldsAt + 2);
            const h = hash(key);
            if (args.includes("FNX")) {
                for (let i = 0; i < pairs.length; i += 2) {
                    if (h.has(String(pairs[i]))) return 0;
                }
            }
            for (let i = 0; i < pairs.length; i += 2) {
                h.set(String(pairs[i]), String(pairs[i + 1]));
            }
            return 1;
        },
        async hdel(key: string, ...fields: string[]) {
            record("hdel", [key, ...fields]);
            const h = hash(key);
            let removed = 0;
            for (const field of fields) if (h.delete(field)) removed++;
            return removed;
        },
        async set(key: string, value: string) {
            record("set", [key, value]);
            keyValues.set(key, value);
            return "OK";
        },
        async get(key: string) {
            record("get", [key]);
            return keyValues.get(key) ?? null;
        },
        async del(key: string) {
            record("del", [key]);
            return keyValues.delete(key) ? 1 : 0;
        },
        async sadd(key: string, ...members: string[]) {
            record("sadd", [key, ...members]);
            const s = set(key);
            let added = 0;
            for (const m of members) if (!s.has(m)) { s.add(m); added++; }
            return added;
        },
        async srem(key: string, ...members: string[]) {
            record("srem", [key, ...members]);
            const s = set(key);
            let removed = 0;
            for (const m of members) if (s.delete(m)) removed++;
            return removed;
        },
        async smembers(key: string) {
            record("smembers", [key]);
            return [...set(key)];
        },
        async publish(channel: string, payload: any) {
            record("publish", [channel, payload]);
            published.push({ channel, payload });
            return 0;
        },
    };

    return redis as typeof redis & Bun.RedisClient;
}

export type FakeRedis = ReturnType<typeof createFakeRedis>;
