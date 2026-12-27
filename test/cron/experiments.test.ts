import { describe, expect, test } from "bun:test";
import { RESTJSONErrorCodes } from "discord-api-types/v10";
import { calculateShardId } from "@discordjs/util";
import experimentCron, { channelWarmerExperiment, currentShardUTC, deleteChannelWarmerMessages, randomChannelNameExperiment, TOTAL_SHARDS } from "../../src/cron/experiments";
import type { HoneypotConfig } from "../../src/utils/db";
import { ID } from "../helpers/fixtures";
import { withApp, type App } from "../helpers/harness";

const shardFor = (id: string) => calculateShardId(id, TOTAL_SHARDS);
/** Fake "now" that makes the cron pick the shard our fixture guild lives on. */
function nowForShard(shard: number) {
    for (let hour = 0; hour < 24; hour++) {
        for (let minute = 0; minute < 60; minute++) {
            const time = Date.UTC(2026, 0, 1, hour, minute);
            if (currentShardUTC(new Date(time)) === shard) return time;
        }
    }
    throw new Error(`no time found for shard ${shard}`);
}
const currentShardNow = () => nowForShard(shardFor(ID.guild));

async function seedCronConfig(app: App, overrides: Partial<HoneypotConfig> = {}) {
    await app._db.setConfig({ guild_id: ID.guild, log_channel_id: null, action: "softban", experiments: ["channel-warmer"], ...overrides });
    await app._db.setHoneypotChannels(ID.guild, [{ channel_id: ID.channelHoneypot, msg_id: ID.messageHoneypot }]);
}

function deletedChannelRoutes(app: App) {
    return app.api.calls
        .filter((call: any) => call.method === "DELETE" && call.route.startsWith("/channels/"))
        .map((call: any) => call.route);
}

describe("experiment helpers", () => {
    describe("channelWarmerExperiment", () => {
        test.serial("sends and deletes a warmer message", async () => {
            using app = await withApp();
            await app.run(channelWarmerExperiment(app.api, ID.guild, ID.channelHoneypot));
            expect(app.snapshot()).toMatchSnapshot();
        });

        test.serial("uses a webhook when available", async () => {
            using app = await withApp();
            await app.run(channelWarmerExperiment(app.api, ID.guild, ID.channelHoneypot, {
                guild_id: ID.guild,
                channel_id: ID.channelHoneypot,
                webhook_id: ID.webhook,
                token: "token",
                threads: [],
            }));
            expect(app.snapshot()).toMatchSnapshot();
        });
    });

    describe("deleteChannelWarmerMessages", () => {
        test.serial("deletes leftover warmer messages, preferring their webhook", async () => {
            using app = await withApp();
            app.api.always("GET /channels/:id/messages", () => [
                { id: ID.messageHoneypot, author: { bot: true }, content: "Keeping the honeypot channel active!", webhook_id: ID.webhook },
                { id: ID.messageIntro, author: { bot: true }, content: "Keeping the honeypot channel active!" },
                { id: ID.messageTrigger, author: { bot: true }, content: "normal message" },
                { id: ID.interaction, author: { bot: false }, content: "Keeping the honeypot channel active!" },
            ]);
            const deleted = await app.run(deleteChannelWarmerMessages(app.api, ID.channelHoneypot, {
                guild_id: ID.guild,
                channel_id: ID.channelHoneypot,
                webhook_id: ID.webhook,
                token: "token",
                threads: [],
            }));
            expect(deleted).toBe(2);
            expect(app.snapshot()).toMatchSnapshot();
        });
    });

    describe("randomChannelNameExperiment", () => {
        test.serial("renames a channel randomly", async () => {
            using app = await withApp();
            await app.run(randomChannelNameExperiment(app.api, ID.guild, ID.channelHoneypot));
            expect(app.snapshot()).toMatchSnapshot();
        });

        test.serial("renames a channel with chaos characters", async () => {
            using app = await withApp();
            await app.run(randomChannelNameExperiment(app.api, ID.guild, ID.channelHoneypot, true));
            expect(app.snapshot()).toMatchSnapshot();
        });
    });
});

describe("experiment cron", () => {
    describe("shard scheduling", () => {
        test.serial("runs for guilds on the current shard", async () => {
            using app = await withApp({ now: currentShardNow() });
            await seedCronConfig(app);
            await app.run(experimentCron.run(app.api, app.db));
            expect(app.snapshot()).toMatchSnapshot();
        });

        test.serial("skips guilds on another shard", async () => {
            using app = await withApp({ now: nowForShard((shardFor(ID.guild) + 1) % TOTAL_SHARDS) });
            await seedCronConfig(app);
            await app.run(experimentCron.run(app.api, app.db));
            expect(app.snapshot()).toMatchSnapshot();
        });
    });

    describe("channel warmer", () => {
        test.serial("cleans up a deleted channel after a warmer failure", async () => {
            using app = await withApp({ now: currentShardNow() });
            await seedCronConfig(app);
            app.api.fail("POST /channels/:id/messages", { status: 404, code: RESTJSONErrorCodes.UnknownChannel });
            await app.run(experimentCron.run(app.api, app.db));
            expect(await app._db.getChannels(ID.guild)).toEqual([]);
            expect(app.snapshot()).toMatchSnapshot();
        });

        test.serial("deletes a webhook that no longer exists", async () => {
            using app = await withApp({ now: currentShardNow() });
            await seedCronConfig(app);
            await app._db.setWebhook(ID.guild, ID.channelHoneypot, ID.webhook, "token");
            app.api.fail("POST /webhooks/:id/:token", { status: 404, code: RESTJSONErrorCodes.UnknownWebhook });
            await app.run(experimentCron.run(app.api, app.db));
            expect(await app._db.getWebhooks(ID.guild)).toEqual([]);
            expect(app.snapshot()).toMatchSnapshot();
        });

        test.serial("tells the log channel when it lacks access", async () => {
            using app = await withApp({ now: currentShardNow() });
            await seedCronConfig(app, { log_channel_id: ID.channelLog });
            app.api.fail("POST /channels/:id/messages", { status: 403, code: RESTJSONErrorCodes.MissingAccess });
            await app.run(experimentCron.run(app.api, app.db));
            expect(app.snapshot()).toMatchSnapshot();
        });

        test.serial("cleans up leftovers after a timeout", async () => {
            using app = await withApp({ now: currentShardNow() });
            await seedCronConfig(app);
            app.api.always("POST /channels/:id/messages", () => { throw new Error("TimeoutError: The operation timed out."); });
            app.api.always("GET /channels/:id/messages", () => [
                { id: ID.messageHoneypot, author: { bot: true }, content: "Keeping the honeypot channel active!" },
            ]);
            await app.run(experimentCron.run(app.api, app.db));
            await app.advance(5_000);
            expect(app.snapshot()).toMatchSnapshot();
        });
    });

    describe("channel recreate", () => {
        test.serial("recreates the honeypot channel", async () => {
            using app = await withApp({ now: currentShardNow() });
            await seedCronConfig(app, { experiments: ["recreate-channel"] });
            await app._db.logModerateEvent(ID.guild, ID.user, ID.channelHoneypot);
            await app.run(experimentCron.run(app.api, app.db));
            expect(app.snapshot()).toMatchSnapshot();

            const channels = await app._db.getChannels(ID.guild);
            expect(channels).toHaveLength(1);
            expect(channels[0]!.channel_id).not.toBe(ID.channelHoneypot);
            expect((await app._db.getGuildStats(ID.guild))[0]!.channel_id).toBe(channels[0]!.channel_id);

            // The only channel deleted is the one that was replaced, exactly once.
            expect(deletedChannelRoutes(app)).toEqual([`/channels/${ID.channelHoneypot}`]);
        });

        test.serial("recreates every honeypot channel and deletes only those old channels", async () => {
            using app = await withApp({ now: currentShardNow() });
            await seedCronConfig(app, { experiments: ["recreate-channel"] });
            await app._db.setHoneypotChannels(ID.guild, [
                { channel_id: ID.channelHoneypot, msg_id: ID.messageHoneypot },
                { channel_id: ID.channelHoneypot2, msg_id: ID.messageIntro },
            ]);
            await app._db.logModerateEvent(ID.guild, ID.user, ID.channelHoneypot);
            await app._db.logModerateEvent(ID.guild, ID.user, ID.channelHoneypot2);
            await app.run(experimentCron.run(app.api, app.db));

            const channels = (await app._db.getChannels(ID.guild)).map((c) => c.channel_id);
            expect(channels).toHaveLength(2);
            expect(channels).not.toContain(ID.channelHoneypot);
            expect(channels).not.toContain(ID.channelHoneypot2);

            const deletes = deletedChannelRoutes(app);
            expect(deletes.sort()).toEqual([`/channels/${ID.channelHoneypot}`, `/channels/${ID.channelHoneypot2}`].sort());
            for (const channel of channels) expect(deletes).not.toContain(`/channels/${channel}`);

            const stats = await app._db.getGuildStats(ID.guild);
            expect(stats.map((s) => s.channel_id).sort()).toEqual(channels.sort());
            expect(stats.every((s) => s.moderatedCount === 1)).toBe(true);
        });

        test.serial("does not delete the old channel when creating its replacement fails", async () => {
            using app = await withApp({ now: currentShardNow() });
            await seedCronConfig(app, { experiments: ["recreate-channel"], log_channel_id: ID.channelLog });
            app.api.fail("POST /guilds/:id/channels", { status: 500, code: 0, message: "internal error" });
            await app.run(experimentCron.run(app.api, app.db));

            expect(deletedChannelRoutes(app)).toEqual([]);
            expect((await app._db.getChannels(ID.guild)).map((c) => c.channel_id)).toEqual([ID.channelHoneypot]);
            expect(app.snapshot()).toMatchSnapshot();
        });

        test.serial("recreates without a warning message when disabled", async () => {
            using app = await withApp({ now: currentShardNow() });
            await seedCronConfig(app, { experiments: ["recreate-channel", "no-warning-msg"] });
            await app.run(experimentCron.run(app.api, app.db));
            expect(app.snapshot()).toMatchSnapshot();
        });

        test.serial("keeps going when the old channel is already gone", async () => {
            using app = await withApp({ now: currentShardNow() });
            await seedCronConfig(app, { experiments: ["recreate-channel"] });
            app.api.fail("DELETE /channels/:id", { status: 404, code: RESTJSONErrorCodes.UnknownChannel });
            await app.run(experimentCron.run(app.api, app.db));
            expect(deletedChannelRoutes(app)).toEqual([`/channels/${ID.channelHoneypot}`]);
            expect(app.snapshot()).toMatchSnapshot();
        });

        test.serial("notifies the old channel when it could not be deleted", async () => {
            using app = await withApp({ now: currentShardNow() });
            await seedCronConfig(app, { experiments: ["recreate-channel"] });
            app.api.fail("DELETE /channels/:id", { status: 500, code: 0, message: "internal error" });
            await app.run(experimentCron.run(app.api, app.db));

            expect(deletedChannelRoutes(app)).toEqual([`/channels/${ID.channelHoneypot}`]);
            // the notification is posted in the channel that still exists
            const postedToOld = app.api.calls.some((call: any) => call.method === "POST" && call.route === `/channels/${ID.channelHoneypot}/messages`);
            expect(postedToOld).toBe(true);
            expect(app.snapshot()).toMatchSnapshot();
        });

        test.serial("recreates with a chaos name", async () => {
            using app = await withApp({ now: currentShardNow() });
            await seedCronConfig(app, { experiments: ["recreate-channel", "random-channel-name-chaos"] });
            await app.run(experimentCron.run(app.api, app.db));
            expect(app.snapshot()).toMatchSnapshot();
        });

        test.serial("keeps the new channel when the new warning message fails", async () => {
            using app = await withApp({ now: currentShardNow() });
            await seedCronConfig(app, { experiments: ["recreate-channel"] });
            app.api.fail("POST /channels/:id/messages", { status: 500, code: 0, message: "internal error" });
            await app.run(experimentCron.run(app.api, app.db));
            expect(app.snapshot()).toMatchSnapshot();
            const channels = await app._db.getChannels(ID.guild);
            expect(channels).toHaveLength(1);
            expect(channels[0]!.channel_id).not.toBe(ID.channelHoneypot);
        });

        test.serial("reports a failed recreate", async () => {
            using app = await withApp({ now: currentShardNow() });
            await seedCronConfig(app, { experiments: ["recreate-channel"], log_channel_id: ID.channelLog });
            app.api.fail("GET /channels/:id", { status: 404, code: RESTJSONErrorCodes.UnknownChannel });
            await app.run(experimentCron.run(app.api, app.db));
            expect(deletedChannelRoutes(app)).toEqual([]);
            expect(app.snapshot()).toMatchSnapshot();
        });
    });

    describe("random channel name", () => {
        test.serial("drops a channel that no longer exists after a rename failure", async () => {
            using app = await withApp({ now: currentShardNow() });
            await seedCronConfig(app, { experiments: ["random-channel-name"] });
            app.api.fail("PATCH /channels/:id", { status: 404, code: RESTJSONErrorCodes.UnknownChannel });
            await app.run(experimentCron.run(app.api, app.db));
            expect(await app._db.getChannels(ID.guild)).toEqual([]);
            expect(app.snapshot()).toMatchSnapshot();
        });

        test.serial("unsets a log channel that no longer exists", async () => {
            using app = await withApp({ now: currentShardNow() });
            await seedCronConfig(app, { experiments: ["random-channel-name"], log_channel_id: ID.channelLog });
            app.api.fail("PATCH /channels/:id", { status: 403, code: RESTJSONErrorCodes.MissingAccess });
            app.api.fail("POST /channels/:id/messages", { status: 404, code: RESTJSONErrorCodes.UnknownChannel });
            await app.run(experimentCron.run(app.api, app.db));
            expect((await app._db.getConfig(ID.guild))?.log_channel_id).toBeNull();
            expect(app.snapshot()).toMatchSnapshot();
        });
    });
});
