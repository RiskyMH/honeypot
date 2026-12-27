import { beforeAll, describe, expect, test } from "bun:test";
import * as db from "../../src/utils/db";
import { ID, NOW, snowflake } from "../helpers/fixtures";

let seq = 100;
const freshGuild = () => snowflake(NOW, seq++);

beforeAll(async () => {
    await db.initDb();
});

describe.serial("db", () => {
    test("creates, updates and deletes config", async () => {
        const guild = freshGuild();
        await db.setConfig({ guild_id: guild, log_channel_id: null, action: "softban", experiments: [] });
        expect(await db.getConfig(guild)).toEqual({ guild_id: guild, log_channel_id: null, action: "softban", experiments: [] });

        await db.setConfig({ guild_id: guild, log_channel_id: ID.channelLog, action: "ban", experiments: ["reinvite", "no-dm"] });
        expect(await db.getConfig(guild)).toEqual({
            guild_id: guild,
            log_channel_id: ID.channelLog,
            action: "ban",
            experiments: ["reinvite", "no-dm"],
        });

        await db.deleteConfig(guild);
        expect(await db.getConfig(guild)).toBeNull();
    });

    test("returns config with its channels", async () => {
        const guild = freshGuild();
        const channelA = freshGuild();
        const channelB = freshGuild();
        await db.setConfig({ guild_id: guild, log_channel_id: null, action: "softban", experiments: [] });
        await db.setHoneypotChannels(guild, [
            { channel_id: channelB, msg_id: ID.messageIntro },
            { channel_id: channelA, msg_id: ID.messageHoneypot },
        ]);

        const channels = (await db.getChannels(guild)).map((c) => c.channel_id).sort();
        expect(channels).toEqual([channelA, channelB].sort());
        const result = await db.getConfigWithChannels(guild);
        expect(result?.config.guild_id).toBe(guild);
        expect(new Set(result?.channels.map((c) => c.channel_id))).toEqual(new Set([channelA, channelB]));
        expect(await db.getConfigWithChannels(freshGuild())).toBeNull();
    });

    test("replaces honeypot channels", async () => {
        const guild = freshGuild();
        const channelA = freshGuild();
        const channelB = freshGuild();
        await db.setConfig({ guild_id: guild, log_channel_id: null, action: "softban", experiments: [] });
        await db.setHoneypotChannels(guild, [
            { channel_id: channelA, msg_id: ID.messageHoneypot },
            { channel_id: channelB, msg_id: ID.messageIntro },
        ]);
        await db.setHoneypotChannels(guild, [{ channel_id: channelB, msg_id: ID.messageIntro }]);
        expect(await db.getChannels(guild)).toEqual([{ channel_id: channelB, msg_id: ID.messageIntro }]);
        await db.setHoneypotChannels(guild, []);
        expect(await db.getChannels(guild)).toEqual([]);
    });

    test("unsets honeypot message ids", async () => {
        const guild = freshGuild();
        const channelA = freshGuild();
        const channelB = freshGuild();
        await db.setConfig({ guild_id: guild, log_channel_id: null, action: "softban", experiments: [] });
        await db.setHoneypotChannels(guild, [
            { channel_id: channelA, msg_id: ID.messageHoneypot },
            { channel_id: channelB, msg_id: ID.messageIntro },
        ]);

        await db.unsetHoneypotMsg(guild, ID.messageHoneypot);
        expect((await db.getChannels(guild)).find((c) => c.channel_id === channelA)?.msg_id).toBeNull();

        await db.unsetHoneypotMsg(guild, ID.messageHoneypot); // already unset: no-op
        await db.unsetHoneypotMsgs(guild, [ID.messageIntro]);
        expect((await db.getChannels(guild)).every((c) => c.msg_id === null)).toBe(true);
    });

    test("moves events to the replacement channel", async () => {
        const guild = freshGuild();
        const oldChannel = freshGuild();
        const newChannel = freshGuild();
        await db.setConfig({ guild_id: guild, log_channel_id: null, action: "softban", experiments: [] });
        await db.setHoneypotChannels(guild, [{ channel_id: oldChannel, msg_id: ID.messageHoneypot }]);
        await db.logModerateEvent(guild, ID.user, oldChannel);

        await db.replaceHoneypotChannel(guild, oldChannel, newChannel, ID.messageIntro);
        expect(await db.getChannels(guild)).toEqual([{ channel_id: newChannel, msg_id: ID.messageIntro }]);
        expect(await db.getGuildStats(guild)).toEqual([{ channel_id: newChannel, moderatedCount: 1 }]);
    });

    test("records and counts moderation events", async () => {
        const guild = freshGuild();
        const channel = freshGuild();
        const user = freshGuild();
        const otherUser = freshGuild();
        await db.setConfig({ guild_id: guild, log_channel_id: null, action: "softban", experiments: [] });
        await db.setHoneypotChannels(guild, [{ channel_id: channel, msg_id: null }]);
        await db.logModerateEvent(guild, user, channel);
        await db.logModerateEvent(guild, user, channel);
        await db.logModerateEvent(guild, otherUser);

        expect(await db.getModeratedCount(guild)).toBe(3);
        expect(await db.getModeratedCount(guild, channel)).toBe(2);
        expect(await db.getUserModeratedCount(user)).toBe(2);
        expect(await db.getGuildHasHoneypotHistory(guild)).toBe(true);
        expect(await db.getGuildHasHoneypotHistory(freshGuild())).toBe(false);
        expect(await db.getRecentGuildModerationCount(guild, 7)).toBe(3);
        const guildStats = (await db.getGuildStats(guild)).sort((a, b) => Number(a.channel_id ?? 0) - Number(b.channel_id ?? 0));
        expect(guildStats).toEqual([
            { channel_id: null, moderatedCount: 1 },
            { channel_id: channel, moderatedCount: 2 },
        ]);
    });

    test("ignores old events in the recent count", async () => {
        const guild = freshGuild();
        await db.setConfig({ guild_id: guild, log_channel_id: null, action: "softban", experiments: [] });
        const old = Math.floor(Date.now() / 1000) - 30 * 24 * 60 * 60;
        await db.db`INSERT INTO honeypot_events (guild_id, user_id, timestamp) VALUES (${guild}, ${ID.user}, ${old})`;
        await db.logModerateEvent(guild, ID.user);
        expect(await db.getRecentGuildModerationCount(guild, 7)).toBe(1);
    });

    test("stores honeypot messages", async () => {
        const guild = freshGuild();
        await db.setConfig({ guild_id: guild, log_channel_id: null, action: "softban", experiments: [] });
        expect(await db.getHoneypotMessages(guild)).toEqual({ warning_message: null, dm_message: null, log_message: null });

        await db.setHoneypotMessages(guild, { warning_message: "warn", dm_message: "dm", log_message: "log" });
        expect(await db.getHoneypotMessages(guild)).toEqual({ warning_message: "warn", dm_message: "dm", log_message: "log" });

        await db.setHoneypotMessages(guild, { warning_message: "warn2", dm_message: null, log_message: null });
        expect(await db.getHoneypotMessages(guild)).toEqual({ warning_message: "warn2", dm_message: null, log_message: null });

        await db.setHoneypotMessages(guild, { warning_message: null, dm_message: null, log_message: null });
        expect(await db.getHoneypotMessages(guild)).toEqual({ warning_message: null, dm_message: null, log_message: null });
    });

    test("stores reinvites", async () => {
        const guild = freshGuild();
        await db.setConfig({ guild_id: guild, log_channel_id: null, action: "softban", experiments: [] });
        expect(await db.getReinvite(guild)).toBeNull();
        await db.setReinvite(guild, "abc");
        expect(await db.getReinvite(guild)).toBe("abc");
        await db.setReinvite(guild, false);
        expect(await db.getReinvite(guild)).toBeNull();
    });

    test("stores webhooks and their threads", async () => {
        const guild = freshGuild();
        const channel = freshGuild();
        const webhook = freshGuild();
        const thread = freshGuild();
        await db.setConfig({ guild_id: guild, log_channel_id: null, action: "softban", experiments: [] });
        await db.setWebhook(guild, channel, webhook, "token", [thread]);
        expect(await db.getWebhooks(guild)).toEqual([{
            webhook_id: webhook,
            guild_id: guild,
            channel_id: channel,
            token: "token",
            threads: [thread],
        }]);
        expect((await db.getChannelWebhook(channel))?.webhook_id).toBe(webhook);

        await db.setWebhookThreads(webhook, [thread, ID.channelOther]);
        expect((await db.getWebhooks(guild))[0]!.threads).toEqual([thread, ID.channelOther]);
        await db.unsetWebhookThread(guild, thread);
        expect((await db.getWebhooks(guild))[0]!.threads).toEqual([ID.channelOther]);
        await db.setWebhookThreads(webhook, null);
        expect((await db.getWebhooks(guild))[0]!.threads).toEqual([]);

        await db.deleteWebhookByChannel(guild, channel);
        expect(await db.getWebhooks(guild)).toEqual([]);
    });

    test("returns every watched channel id", async () => {
        const guild = freshGuild();
        const honeypotChannel = freshGuild();
        const logChannel = freshGuild();
        const webhookChannel = freshGuild();
        const webhook = freshGuild();
        await db.setConfig({ guild_id: guild, log_channel_id: logChannel, action: "softban", experiments: [] });
        await db.setHoneypotChannels(guild, [{ channel_id: honeypotChannel, msg_id: null }]);
        await db.setWebhook(guild, webhookChannel, webhook, "token");
        expect(new Set(await db.getWatchedChannelIds(guild))).toEqual(new Set([honeypotChannel, logChannel, webhookChannel]));
    });

    test("finds guilds by experiment", async () => {
        const guild = freshGuild();
        const other = freshGuild();
        await db.setConfig({ guild_id: guild, log_channel_id: null, action: "softban", experiments: ["channel-warmer"] });
        await db.setConfig({ guild_id: other, log_channel_id: null, action: "softban", experiments: ["no-dm"] });
        const found = (await db.getGuildsWithExperiment("channel-warmer")).map((c) => c.guild_id);
        expect(found).toContain(guild);
        expect(found).not.toContain(other);
    });

    test("computes full stats from recent events", async () => {
        const guild = freshGuild();
        const before = await db.getFullStats();
        await db.setConfig({ guild_id: guild, log_channel_id: null, action: "softban", experiments: [] });

        const now = new Date();
        const todayStartSec = Math.floor(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) / 1000);
        const insert = (ts: number) => db.db`INSERT INTO honeypot_events (guild_id, user_id, timestamp) VALUES (${guild}, ${ID.user}, ${ts})`;
        await insert(todayStartSec + 10); // today: counted in totals + last 7d, not in daily
        await insert(todayStartSec - 24 * 60 * 60 + 10); // yesterday
        await insert(todayStartSec - 10 * 24 * 60 * 60); // 10 days ago
        await insert(todayStartSec - 20 * 24 * 60 * 60); // 20 days ago: totals only

        const after = await db.getFullStats();
        expect(after.guilds - before.guilds).toBe(1);
        expect(after.moderations - before.moderations).toBe(4);
        expect(after.last7dModerations - before.last7dModerations).toBe(2);
        expect(after.last7dEngagedGuilds - before.last7dEngagedGuilds).toBe(1);

        const yesterday = new Date((todayStartSec - 24 * 60 * 60) * 1000).toISOString().split("T")[0]!;
        expect(after.dailyStats.find((day) => day.date === yesterday)).toEqual({ date: yesterday, moderations: 1, engagedGuilds: 1 });
    });

    test("returns global stats", async () => {
        const guild = freshGuild();
        const before = await db.getStats();
        await db.setConfig({ guild_id: guild, log_channel_id: null, action: "softban", experiments: [] });
        await db.logModerateEvent(guild, freshGuild());
        const after = await db.getStats();
        expect(after.totalGuilds - before.totalGuilds).toBe(1);
        expect(after.totalModerated - before.totalModerated).toBe(1);
    });
});
