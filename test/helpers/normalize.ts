import { CUSTOM_EMOJI_ID } from "../../src/utils/constants";
import { getDiscordDate } from "../../src/utils/tools";
import { NOW } from "./fixtures";

const HASH_RE = /\b(?=[0-9a-f]*[a-f])[0-9a-f]{8,16}\b/gi;
const SNOWFLAKE_RE = /\b\d{17,20}\b/g;

/** Snowflakes encode a timestamp: show it relative to the frozen NOW (plus sequence bits). */
function describeSnowflake(raw: string): string {
    const id = BigInt(raw);
    const ts = getDiscordDate(id);
    const delta = ts - NOW;
    // Anything far from NOW is not a snowflake we know about (hashes, bitfields, junk):
    // don't invent a 2015 date for it.
    if (Math.abs(delta) > 24 * 60 * 60 * 1000) return "<id>";
    const seq = Number(id & 0x3fffffn);
    const abs = Math.abs(delta);
    const minutes = Math.floor(abs / 60_000);
    const seconds = Math.round((abs % 60_000) / 1000);
    const relative = `${delta < 0 ? "-" : "+"}${minutes}m${seconds ? `${seconds}s` : ""}`;
    return `<snowflake:${relative}${seq ? `#${seq}` : ""}>`;
}

function escapeRegExp(value: string) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Turns a recorded value into something stable and readable:
 * - fixture ids become names (`GUILD`, `HONEYPOT`, ...)
 * - ids minted by the fake API become `NEW_MESSAGE_1`, ...
 * - random-looking hashes (nonces, modal context hashes) become `<hash>`
 */
export function createNormalizer(labels: Map<string, string>) {
    const entries = [...labels.entries()].sort((a, b) => b[0].length - a[0].length);
    const idPattern = entries.length
        ? new RegExp(`(?<!\\d)(${entries.map(([id]) => escapeRegExp(id)).join("|")})(?!\\d)`, "g")
        : null;

    const normalizeString = (value: string): string => {
        let out = value.replace(/\u001b\[[0-9;]*m/g, "");
        if (idPattern) out = out.replace(idPattern, (match) => `<${labels.get(match) ?? match}>`);
        out = out.split(CUSTOM_EMOJI_ID).join("<honeypot-emoji>");
        out = out.replace(/client_id=\d+/g, "client_id=<client>");
        out = out.replace(HASH_RE, "<hash>");
        // every known id is labelled above; anything left is derived from a timestamp
        out = out.replace(SNOWFLAKE_RE, describeSnowflake);
        out = out.replace(/Moderated user in \d+s/, "Moderated user in <n>s");
        return out;
    };

    const normalize = (value: any): any => {
        if (value === null || value === undefined) return value;
        if (typeof value === "string") return normalizeString(value);
        if (typeof value === "bigint") return `${value}`;
        if (typeof value === "function") return "<function>";
        if (typeof value !== "object") return value;
        if (value instanceof Error) return { error: value.name, message: normalizeString(value.message) };
        if (typeof AbortSignal !== "undefined" && value instanceof AbortSignal) return "<signal>";
        if (value instanceof Date) return value.toISOString();
        if (value instanceof URLSearchParams) return normalize(Object.fromEntries(value.entries()));
        if (Array.isArray(value)) return value.map(normalize);
        if (value instanceof Map) return normalize([...value.entries()]);
        if (value instanceof Set) return normalize([...value.values()]);

        const out: Record<string, any> = {};
        for (const [key, child] of Object.entries(value)) {
            if (key === "nonce") out[key] = "<nonce>";
            else if (key === "avatar" && typeof child === "string") out[key] = "<avatar>";
            else if (key === "signal") out[key] = "<signal>";
            else out[key] = normalize(child);
        }
        return out;
    };

    return normalize;
}
