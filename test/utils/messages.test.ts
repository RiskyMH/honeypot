import { describe, expect, test } from "bun:test";
import { ButtonStyle, ComponentType, MessageFlags } from "discord-api-types/v10";
import {
    defaultHoneypotUserDMMessage,
    defaultHoneypotWarningMessage,
    defaultLogActionMessage,
    honeypotUserDMMessage,
    honeypotWarningMessage,
    logActionMessage,
    statsMessage,
} from "../../src/utils/messages";
import { ID } from "../helpers/fixtures";

const json = (value: unknown) => JSON.stringify(value);

describe("honeypotWarningMessage", () => {
    test("defaults to a softban warning", () => {
        const body = honeypotWarningMessage();
        expect(body.flags).toBe(MessageFlags.IsComponentsV2);
        expect(body.allowed_mentions).toEqual({});
        expect(json(body)).toContain("**a softban**");
        expect(json(body)).toContain("Kicks: 0");
    });

    test("formats the moderated count", () => {
        expect(json(honeypotWarningMessage(1234))).toContain("Kicks: 1,234");
    });

    test.each([
        ["ban", "an immediate ban", "Bans"],
        ["softban", "a softban", "Kicks"],
        ["kick", "a softban", "Kicks"],
        ["disabled", "no action (honeypot is disabled)", "Triggers"],
    ] as const)("describes the %s action", (action, text, label) => {
        const body = honeypotWarningMessage(0, action as any);
        expect(json(body)).toContain(text);
        expect(json(body)).toContain(`${label}: 0`);
    });

    test("falls back to the ban text for unknown actions", () => {
        expect(json(honeypotWarningMessage(0, "nonsense" as any))).toContain("an immediate ban");
    });

    test("replaces the action variables in custom text", () => {
        const body = honeypotWarningMessage(0, "ban", "You will get {{action}} ({{action:text}})");
        expect(json(body)).toContain("You will get an immediate ban (an immediate ban)");
    });

    test("pulls trailing image urls into a media gallery", () => {
        const body = honeypotWarningMessage(0, "softban", "look at this\nhttps://example.com/image.png");
        expect(json(body)).toContain("\"content\":\"look at this\"");
        expect(json(body)).toContain(`"type":${ComponentType.MediaGallery}`);
        expect(json(body)).toContain("https://example.com/image.png");
    });

    test("handles custom text that is only images", () => {
        const body = honeypotWarningMessage(0, "softban", "https://example.com/image.png");
        expect(json(body)).not.toContain(`"type":${ComponentType.Section}`);
        expect(json(body)).toContain(`"type":${ComponentType.MediaGallery}`);
    });
});

describe("honeypotUserDMMessage", () => {
    test("renders the default message with the user, guild and link", () => {
        const body = honeypotUserDMMessage(ID.user, "softban", "My Guild", undefined, "https://discord.com/channels/1/2/3", null);
        const text = json(body);
        expect(text).toContain(`<@${ID.user}>`);
        expect(text).toContain("**kicked**");
        expect(text).toContain("**My Guild**");
        expect(text).toContain("https://discord.com/channels/1/2/3");
        expect(text).toContain("sent on behalf of");
    });

    test("links a discoverable guild and offers a reinvite", () => {
        const body = honeypotUserDMMessage(ID.user, "ban", "My Guild", "https://discord.com/servers/1", "link", "https://discord.gg/abc");
        const text = json(body);
        expect(text).toContain("[My Guild](https://discord.com/servers/1)");
        expect(text).toContain("You can rejoin via https://discord.gg/abc");
    });

    test("adds the admin example note", () => {
        const body = honeypotUserDMMessage(ID.user, "ban", "My Guild", undefined, "link", null, true);
        expect(json(body)).toContain("as an admin you can’t be banned");
    });

    test("replaces every variable in custom text", () => {
        const body = honeypotUserDMMessage(ID.user, "ban", "My Guild", "https://discord.com/servers/1", "channel-link", "https://discord.gg/abc", false,
            "{{action}}|{{action:text}}|{{server:name}}|{{server:name:linked}}|{{honeypot:channel:link}}|{{server:public-link}}|{{reinvite:link}}|{{user:mention}}");
        const text = json(body);
        expect(text).toContain("banned|banned|My Guild|[My Guild](https://discord.com/servers/1)|channel-link|https://discord.com/servers/1|https://discord.gg/abc|");
        expect(text).toContain(`<@${ID.user}>`);
        expect(text).toContain("customized by");
    });

    test("uses fallbacks when there is no reinvite or discoverable link", () => {
        const body = honeypotUserDMMessage(ID.user, "softban", "My Guild", undefined, "link", null, false,
            "{{reinvite:link}} {{server:public-link}}");
        const text = json(body);
        expect(text).toContain("*<invite link not available>*");
        expect(text).toContain("https://discord.com/servers");
    });

    test("describes an unknown action", () => {
        expect(json(honeypotUserDMMessage(ID.user, "nonsense" as any, "Guild", undefined, "link", null))).toContain("???unknown action???");
    });
});

describe("logActionMessage", () => {
    test("renders the default log entry for a softban", () => {
        const body = logActionMessage({ id: ID.user, username: "spammer" }, null, ID.channelHoneypot, "softban");
        expect(body.flags).toBe(MessageFlags.SuppressEmbeds);
        expect(body.allowed_mentions).toEqual({});
        expect(body.content).toContain(`<@${ID.user}>`);
        expect(body.content).toContain(`<#${ID.channelHoneypot}>`);
        expect(body.content).toContain(`\`${ID.user}\``);
        expect(body.content).toContain("*unknown join date?*");
    });

    test("uses placeholders for a missing member", () => {
        const body = logActionMessage({ id: ID.user }, null, ID.channelHoneypot, "softban", "{{member:name}}|{{member:joined}}|{{member:roles}}");
        expect(body.content).toBe("*none*|*unknown join date?*|*no roles*");
    });

    test("adds an unban button for bans", () => {
        const body = logActionMessage({ id: ID.user }, null, ID.channelHoneypot, "ban");
        expect(body.flags).toBe(MessageFlags.IsComponentsV2);
        expect(json(body)).toContain(`"custom_id":"unban:${ID.user}"`);
        expect(json(body)).toContain(`"style":${ButtonStyle.Secondary}`);
    });

    test("switches to components when the text contains a discord user link", () => {
        const body = logActionMessage({ id: ID.user }, null, ID.channelHoneypot, "softban", "see <https://discord.com/users/123>");
        expect(body.flags).toBe(MessageFlags.IsComponentsV2);
        expect(json(body)).toContain("\"content\":\"see <https://discord.com/users/123>\"");
    });

    test("replaces every variable in custom text", () => {
        const member = {
            nick: "nick",
            joined_at: new Date("2024-01-01T00:00:00Z").toISOString(),
            roles: [ID.roleAdmin, ID.roleMember],
        };
        const body = logActionMessage(
            { id: ID.user, username: "spammer", global_name: "Spam Global" },
            member as any,
            ID.channelHoneypot,
            "ban",
            "{{user:id}}|{{user}}|{{user:name}}|{{user:global-name}}|{{member:name}}|{{member:joined}}|{{member:roles}}|{{action}}|{{honeypot:channel}}|{{honeypot:moderation-count}}",
            12,
        );
        const text = (body.components![0] as any).components[0].content as string;
        expect(text).toContain(`${ID.user}|<@${ID.user}>|spammer|Spam Global|nick|`);
        expect(text).toContain(`<@&${ID.roleAdmin}>, <@&${ID.roleMember}>`);
        expect(text).toContain(`|banned|<#${ID.channelHoneypot}>|12`);
    });

    test("leaves unknown variables untouched", () => {
        const body = logActionMessage({ id: ID.user }, null, ID.channelHoneypot, "softban", "hello {{unknown:thing}}");
        expect(body.content).toContain("hello {{unknown:thing}}");
    });

    test("falls back to the user id when the username is missing", () => {
        const body = logActionMessage({ id: ID.user }, null, ID.channelHoneypot, "softban", "{{user:name}}");
        expect(body.content).toContain(ID.user);
    });
});

describe("statsMessage", () => {
    test("prefers server stats over user stats", () => {
        const body = statsMessage("GLOBAL", "SERVER", "USER");
        const text = json(body);
        expect(text).toContain("**Server Stats:**\\nSERVER");
        expect(text).toContain("GLOBAL");
        expect(text).not.toContain("USER");
    });

    test("shows user stats when there is no server", () => {
        expect(json(statsMessage("GLOBAL", null, "USER"))).toContain("**User Stats:**\\nUSER");
    });

    test("shows a placeholder without stats", () => {
        expect(json(statsMessage("GLOBAL", null, null))).toContain("*No server or user stats available.*");
    });

    test("includes one of the rotating phrases", () => {
        const text = json(statsMessage("GLOBAL", null, null));
        const phrases = [
            "Apparently, there is still plenty of spam to catch.",
            "That's a lot of spam messages caught so far.",
            "There is, unfortunately, no shortage of spam.",
            "Somehow, people are still finding the honeypot.",
        ];
        expect(phrases.some((phrase) => text.includes(phrase))).toBe(true);
    });
});

describe("default templates", () => {
    test("expose the documented variables", () => {
        expect(defaultHoneypotWarningMessage).toContain("{{action:text}}");
        expect(defaultHoneypotUserDMMessage).toContain("{{user:mention}}");
        expect(defaultHoneypotUserDMMessage).toContain("{{server:name}}");
        expect(defaultLogActionMessage).toContain("{{user:mention}}");
        expect(defaultLogActionMessage).toContain("{{action:text}}");
        expect(defaultLogActionMessage).toContain("{{honeypot:channel:mention}}");
    });
});
