import { afterEach, describe, expect, jest, test } from "bun:test";
import { normalizeText, obfuscateText } from "../../src/events/guild-create";

afterEach(() => jest.restoreAllMocks());

describe("channel name obfuscation", () => {
    test("normalizes obfuscated text back to the original", () => {
        for (let seed = 0; seed < 5; seed++) {
            jest.spyOn(Math, "random").mockReturnValue(seed / 5);
            const obfuscated = obfuscateText("honeypot", 0.9);
            expect(normalizeText(obfuscated)).toBe("honeypot");
        }
    });

    test("leaves text alone at chance 0", () => {
        expect(obfuscateText("honeypot", 0)).toBe("honeypot");
    });

    test("normalization is a no-op for regular text", () => {
        expect(normalizeText("honeypot")).toBe("honeypot");
    });
});
