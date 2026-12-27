import { describe, expect, test } from "bun:test";
import {
    base64ToSlowflake,
    getDiscordDate,
    getDiscordDateMention,
    hasPermission,
    reduceMapSize,
    reduceSetSize,
    snowflakeToBase64,
    trim,
} from "../../src/utils/tools";
import { snowflake } from "../helpers/fixtures";

describe("getDiscordDate", () => {
    test("extracts the timestamp from a snowflake", () => {
        const ms = Date.parse("2023-11-14T22:13:20.000Z");
        expect(getDiscordDate(snowflake(ms, 7))).toBe(ms);
    });

    test("accepts bigints", () => {
        const ms = Date.parse("2023-11-14T22:13:20.000Z");
        expect(getDiscordDate(BigInt(snowflake(ms, 1)))).toBe(ms);
    });
});

describe("getDiscordDateMention", () => {
    test("formats numbers and dates", () => {
        expect(getDiscordDateMention(1_700_000_000_123)).toBe("<t:1700000000:R>");
        expect(getDiscordDateMention(new Date(1_700_000_000_123))).toBe("<t:1700000000:R>");
    });
});

describe("hasPermission", () => {
    const read = 1n << 10n;
    const write = 1n << 11n;
    const admin = 1n << 3n;

    test("requires every requested bit", () => {
        expect(hasPermission(read | write, read | write)).toBe(true);
        expect(hasPermission(read, read | write)).toBe(false);
    });

    test("administrator grants everything", () => {
        expect(hasPermission(admin, read | write)).toBe(true);
    });
});

describe("snowflake base64", () => {
    test("round trips", () => {
        const id = snowflake(Date.now(), 42);
        expect(base64ToSlowflake(snowflakeToBase64(id)).toString()).toBe(id);
    });

    test("uses an unpadded fixed width encoding", () => {
        expect(snowflakeToBase64("0")).toBe("AAAAAAAAAAA");
        expect(snowflakeToBase64("0")).not.toContain("=");
    });
});

describe("trim", () => {
    test("shortens long strings with an ellipsis", () => {
        expect(trim("hello world", 8)).toBe("hello w…");
        expect(trim("short", 10)).toBe("short");
        expect(trim("exact", 5)).toBe("exact");
    });
});

describe("reduce helpers", () => {
    test("drops the oldest map entries", () => {
        const map = new Map([["a", 1], ["b", 2], ["c", 3], ["d", 4]]);
        reduceMapSize(map, 2);
        expect([...map.keys()]).toEqual(["c", "d"]);
    });

    test("keeps small maps untouched", () => {
        const map = new Map([["a", 1]]);
        reduceMapSize(map, 5);
        expect([...map.keys()]).toEqual(["a"]);
    });

    test("drops the oldest set entries", () => {
        const set = new Set(["a", "b", "c", "d"]);
        reduceSetSize(set, 3);
        expect([...set]).toEqual(["b", "c", "d"]);
    });
});
