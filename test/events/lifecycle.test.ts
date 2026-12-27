import { describe, expect, test } from "bun:test";
import { ChannelType } from "discord-api-types/v10";
import channelDelete from "../../src/events/channel-delete";
import threadDelete from "../../src/events/thread-delete";
import messageDelete from "../../src/events/message-delete";
import messageDeleteBulk from "../../src/events/message-delete-bulk";
import guildDelete from "../../src/events/guild-delete";
import guildUpdate from "../../src/events/guild-update";
import { getGuildInfo } from "../../src/utils/cache";
import { ID } from "../helpers/fixtures";
import { withApp, type App } from "../helpers/harness";

async function seed(app: App, overrides: Partial<Parameters<App["db"]["setConfig"]>[0]> = {}) {
    await app._db.setConfig({ guild_id: ID.guild, log_channel_id: ID.channelLog, action: "softban", experiments: [], ...overrides });
    await app._db.setHoneypotChannels(ID.guild, [
        { channel_id: ID.channelHoneypot, msg_id: ID.messageHoneypot },
        { channel_id: ID.channelHoneypot2, msg_id: ID.messageIntro },
    ]);
}

async function withProxyWs<T>(fn: () => Promise<T>): Promise<T> {
    const previous = process.env.HAS_PROXY_WS;
    process.env.HAS_PROXY_WS = "true";
    try {
        return await fn();
    } finally {
        if (previous === undefined) delete process.env.HAS_PROXY_WS;
        else process.env.HAS_PROXY_WS = previous;
    }
}

describe("channel-delete", () => {
    test.serial("ignores channels without a guild", async () => {
        using app = await withApp();
        await app.dispatch(channelDelete, { id: ID.channelHoneypot, type: ChannelType.GuildText });
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("removes the deleted honeypot channel", async () => {
        using app = await withApp();
        await seed(app);
        await app.dispatch(channelDelete, { id: ID.channelHoneypot, guild_id: ID.guild, type: ChannelType.GuildText });
        expect(await app._db.getChannels(ID.guild)).toEqual([{ channel_id: ID.channelHoneypot2, msg_id: ID.messageIntro }]);
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("clears the log channel and webhook when the log channel is deleted", async () => {
        using app = await withApp();
        await seed(app);
        await app._db.setWebhook(ID.guild, ID.channelLog, ID.webhook, "token");
        await app.dispatch(channelDelete, { id: ID.channelLog, guild_id: ID.guild, type: ChannelType.GuildText });
        expect((await app._db.getConfig(ID.guild))?.log_channel_id).toBeNull();
        expect(await app._db.getWebhooks(ID.guild)).toEqual([]);
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("updates the ws proxy subscriptions", async () => {
        using app = await withApp();
        await seed(app);
        await withProxyWs(() => app.dispatch(channelDelete, { id: ID.channelHoneypot, guild_id: ID.guild, type: ChannelType.GuildText }));
        expect(app.gatewaySnapshot()).toMatchSnapshot();
    });
});

describe("thread-delete", () => {
    test.serial("removes the thread from the webhook cache", async () => {
        using app = await withApp();
        await seed(app);
        await app._db.setWebhook(ID.guild, ID.channelHoneypot, ID.webhook, "token", [ID.channelThread, ID.channelOther]);
        await app.dispatch(threadDelete, { id: ID.channelThread, guild_id: ID.guild, parent_id: ID.channelHoneypot, type: ChannelType.PublicThread });
        expect((await app._db.getWebhooks(ID.guild))[0]!.threads).toEqual([ID.channelOther]);
        expect(app.snapshot()).toMatchSnapshot();
    });
});

describe("message-delete", () => {
    test.serial("unsets the deleted warning message", async () => {
        using app = await withApp();
        await seed(app);
        await app.dispatch(messageDelete, { id: ID.messageHoneypot, channel_id: ID.channelHoneypot, guild_id: ID.guild });
        const channels = await app._db.getChannels(ID.guild);
        expect(channels.find((c) => c.channel_id === ID.channelHoneypot)?.msg_id).toBeNull();
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("refreshes the ws subscription when the channel is not a honeypot", async () => {
        using app = await withApp();
        await seed(app);
        await withProxyWs(() => app.dispatch(messageDelete, { id: ID.messageHoneypot, channel_id: ID.channelOther, guild_id: ID.guild }));
        expect(app.gatewaySnapshot()).toMatchSnapshot();
    });

    test.serial("does not refresh the ws subscription for honeypot channels", async () => {
        using app = await withApp();
        await seed(app);
        await withProxyWs(() => app.dispatch(messageDelete, { id: ID.messageHoneypot, channel_id: ID.channelHoneypot, guild_id: ID.guild }));
        expect(app.gatewaySnapshot()).toEqual([]);
    });
});

describe("message-delete-bulk", () => {
    test.serial("unsets all deleted warning messages", async () => {
        using app = await withApp();
        await seed(app);
        await app.dispatch(messageDeleteBulk, { ids: [ID.messageHoneypot, ID.messageIntro], channel_id: ID.channelHoneypot, guild_id: ID.guild });
        expect((await app._db.getChannels(ID.guild)).map((c) => c.msg_id)).toEqual([null, null]);
        expect(app.snapshot()).toMatchSnapshot();
    });
});

describe("guild-delete", () => {
    test.serial("keeps config when the guild is merely unavailable", async () => {
        using app = await withApp();
        await seed(app);
        await app.dispatch(guildDelete, { id: ID.guild, unavailable: true });
        expect(await app._db.getConfig(ID.guild)).not.toBeNull();
        expect(app.gatewaySnapshot()).toEqual([]);
    });

    test.serial("deletes config and subscriptions when the bot leaves", async () => {
        using app = await withApp({ redis: true });
        await seed(app);
        await app.dispatch(guildDelete, { id: ID.guild, unavailable: false });
        expect(await app._db.getConfig(ID.guild)).toBeNull();
        expect(app.redis.published).toContainEqual({ channel: "guild_count", payload: "-1" });
        expect(app.gatewaySnapshot()).toMatchSnapshot();
    });
});

describe("guild-update", () => {
    test.serial("refreshes the guild info cache", async () => {
        using app = await withApp();
        await app.dispatch(guildUpdate, {
            id: ID.guild,
            name: "Renamed Guild",
            owner_id: ID.userOwner,
            roles: [],
            features: [],
        });
        const cached = await getGuildInfo<false>(app.api, ID.guild, "no-fetch");
        expect(cached?.name).toBe("Renamed Guild");
        expect(app.snapshot()).toMatchSnapshot();
    });
});
