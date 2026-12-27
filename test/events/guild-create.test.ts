import { describe, expect, test } from "bun:test";
import { ChannelType, RESTJSONErrorCodes } from "discord-api-types/v10";
import guildCreate from "../../src/events/guild-create";
import { guildCreateEvent, ID } from "../helpers/fixtures";
import { withApp } from "../helpers/harness";

describe("guild-create", () => {
    test.serial("ignores unavailable guilds", async () => {
        using app = await withApp();
        await app.dispatch(guildCreate, guildCreateEvent({ unavailable: true }));
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("returns early when the guild already has config", async () => {
        using app = await withApp();
        await app._db.setConfig({ guild_id: ID.guild, log_channel_id: null, action: "softban", experiments: [] });
        await app.dispatch(guildCreate, guildCreateEvent());
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("sets up a new guild with an existing honeypot channel", async () => {
        using app = await withApp();
        await app.dispatch(guildCreate, guildCreateEvent());
        // 25s: verify the bot is still in the guild; 150s: delete the intro message.
        await app.advance(150_000);
        expect(app.snapshot()).toMatchSnapshot();
        expect(app.gatewaySnapshot()).toMatchSnapshot();

        const config = await app._db.getConfig(ID.guild);
        expect(config?.action).toBe("softban");
        const channels = await app._db.getChannels(ID.guild);
        expect(channels).toHaveLength(1);
        expect(channels[0]!.channel_id).toBe(ID.channelHoneypot);
        expect(channels[0]!.msg_id).toBeTruthy();
    });

    test.serial("creates the honeypot channel with a permission overwrite", async () => {
        using app = await withApp();
        const guild = guildCreateEvent({
            channels: [],
            roles: [
                { id: ID.guild, name: "@everyone", permissions: "0", position: 0, color: 0, hoist: false, managed: false, mentionable: false, flags: 0 },
                {
                    id: ID.roleMember,
                    name: "Honeypot Bot",
                    permissions: String(1 << 10 | 1 << 11), // ViewChannel | SendMessages
                    position: 1,
                    color: 0,
                    hoist: false,
                    managed: true,
                    mentionable: false,
                    tags: { bot_id: ID.app },
                    flags: 0,
                },
            ],
        });
        await app.dispatch(guildCreate, guild);
        await app.advance(150_000);
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("reuses the first bot message in the honeypot channel", async () => {
        using app = await withApp();
        app.api.always("GET /channels/:id/messages", () => [
            { id: ID.messageIntro, author: { id: ID.app } },
            { id: ID.messageHoneypot, author: { id: ID.app } },
            { id: ID.messageTrigger, author: { id: ID.userBot, bot: true } },
            { id: ID.interaction, author: { id: ID.user } },
        ]);
        await app.dispatch(guildCreate, guildCreateEvent());
        await app.advance(150_000);

        // Only this application's messages may be cleaned up.
        const deletes = app.api.calls.filter((call) => call.method === "DELETE" && call.route.includes("/messages/")).map((call) => call.route);
        expect(deletes).toEqual([`/channels/${ID.channelHoneypot}/messages/${ID.messageIntro}`]);
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("recreates the warning message when editing it fails", async () => {
        using app = await withApp();
        app.api.always("GET /channels/:id/messages", () => [
            { id: ID.messageHoneypot, author: { id: ID.app } },
            { id: ID.messageTrigger, author: { id: ID.userBot, bot: true } },
            { id: ID.interaction, author: { id: ID.user } },
        ]);
        app.api.fail("PATCH /channels/:id/messages/:id", { status: 500, code: 0, message: "internal error" });
        await app.dispatch(guildCreate, guildCreateEvent());
        await app.advance(150_000);

        const deletes = app.api.calls.filter((call) => call.method === "DELETE" && call.route.includes("/messages/")).map((call) => call.route);
        expect(deletes).toEqual([`/channels/${ID.channelHoneypot}/messages/${ID.messageHoneypot}`]);
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("keeps config and asks the user to finish setup when channel creation fails", async () => {
        using app = await withApp();
        app.api.fail("POST /guilds/:id/channels", { status: 404, code: RESTJSONErrorCodes.UnknownChannel });
        await app.dispatch(guildCreate, guildCreateEvent({ channels: [] }));
        expect(app.snapshot()).toMatchSnapshot();
        expect(await app._db.getConfig(ID.guild)).not.toBeNull();
        expect(await app._db.getChannels(ID.guild)).toEqual([]);
    });

    test.serial("asks the user to finish setup when it lacks permissions", async () => {
        using app = await withApp();
        app.api.fail("POST /guilds/:id/channels", { status: 403, code: RESTJSONErrorCodes.MissingPermissions });
        await app.dispatch(guildCreate, guildCreateEvent({ channels: [] }));
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("logs a generic setup failure", async () => {
        using app = await withApp();
        app.api.fail("POST /guilds/:id/channels", { status: 500, code: 0, message: "internal error" });
        await app.dispatch(guildCreate, guildCreateEvent({ channels: [] }));
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("cleans up the config when the bot was kicked right after joining", async () => {
        using app = await withApp({ redis: true });
        await app.dispatch(guildCreate, guildCreateEvent());
        app.api.fail("GET /guilds/:id/members/:id", { status: 404, code: RESTJSONErrorCodes.UnknownGuild });
        await app.advance(25_000);
        expect(app.snapshot()).toMatchSnapshot();
        expect(app.gatewaySnapshot()).toMatchSnapshot();
        expect(await app._db.getConfig(ID.guild)).toBeNull();
        expect(app.redis.published).toContainEqual({ channel: "guild_count", payload: "-1" });
    });

    test.serial("keeps the config when the member check fails for another reason", async () => {
        using app = await withApp();
        await app.dispatch(guildCreate, guildCreateEvent());
        app.api.fail("GET /guilds/:id/members/:id", { status: 500, code: 0, message: "internal error" });
        await app.advance(25_000);
        expect(await app._db.getConfig(ID.guild)).not.toBeNull();
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("warns when one role holds most members", async () => {
        using app = await withApp();
        app.api.always("GET /guilds/:id/roles/member-counts", () => ({ [ID.roleMember]: 70 }));
        await app.dispatch(guildCreate, guildCreateEvent({ member_count: 100 }));
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("warns when the bot cannot ban members", async () => {
        using app = await withApp();
        const guild = guildCreateEvent();
        guild.roles = guild.roles.map((role: any) => role.tags?.bot_id === ID.app ? { ...role, permissions: String(1 << 10 | 1 << 11) } : role);
        await app.dispatch(guildCreate, guild);
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("warns when everyone cannot attach files", async () => {
        using app = await withApp();
        const guild = guildCreateEvent();
        guild.roles = guild.roles.map((role: any) => role.id === ID.guild ? { ...role, permissions: String(1 << 10 | 1 << 11) } : role);
        await app.dispatch(guildCreate, guild);
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("still works with a channel of another type named honeypot", async () => {
        using app = await withApp();
        const guild = guildCreateEvent({
            channels: [{ id: ID.channelOther, name: "honeypot", type: ChannelType.GuildVoice, guild_id: ID.guild, position: 0 }],
        });
        await app.dispatch(guildCreate, guild);
        expect(app.snapshot()).toMatchSnapshot();
    });
});
