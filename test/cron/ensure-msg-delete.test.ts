import { describe, expect, test } from "bun:test";
import { MessageType, RESTJSONErrorCodes } from "discord-api-types/v10";
import ensureMsgDeleteCron from "../../src/cron/ensure-msg-delete";
import type { HoneypotConfig } from "../../src/utils/db";
import { addToEnsureMsgDeleteQueue, getEnsureMsgDeleteQueue } from "../../src/utils/cache";
import { ID, snowflake } from "../helpers/fixtures";
import { withApp, type App } from "../helpers/harness";

async function seedConfig(app: App, overrides: Partial<HoneypotConfig> = {}, guildId = ID.guild) {
    await app._db.setConfig({ guild_id: guildId, log_channel_id: null, action: "softban", experiments: ["ensure-msg-delete"], ...overrides });
    await app._db.setHoneypotChannels(guildId, [{ channel_id: ID.channelHoneypot, msg_id: ID.messageHoneypot }]);
}

/** A message id that is older than the queue entry's timestamp, so it passes the max snowflake check. */
function oldMessageId(entryTs: number, seq: number) {
    return snowflake(entryTs - 5_000, seq);
}

describe("ensure-msg-delete cron", () => {
    test.serial("does nothing with an empty queue", async () => {
        using app = await withApp();
        await app.run(ensureMsgDeleteCron.run(app.api, app.db));
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("keeps entries that are too young", async () => {
        using app = await withApp();
        await seedConfig(app);
        await addToEnsureMsgDeleteQueue(ID.user, ID.guild, undefined, Date.now() - 30_000);
        await app.run(ensureMsgDeleteCron.run(app.api, app.db));
        expect(await getEnsureMsgDeleteQueue()).toHaveLength(1);
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("drops entries older than a day", async () => {
        using app = await withApp();
        await seedConfig(app);
        await addToEnsureMsgDeleteQueue(ID.user, ID.guild, undefined, Date.now() - 25 * 60 * 60 * 1000);
        await app.run(ensureMsgDeleteCron.run(app.api, app.db));
        expect(await getEnsureMsgDeleteQueue()).toEqual([]);
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("skips guilds without the experiment", async () => {
        using app = await withApp();
        await seedConfig(app, { experiments: [] });
        await addToEnsureMsgDeleteQueue(ID.user, ID.guild, undefined, Date.now() - 120_000);
        await app.run(ensureMsgDeleteCron.run(app.api, app.db));
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("deletes matching messages and filters ignored or newer ones", async () => {
        using app = await withApp();
        await seedConfig(app);
        const entryTs = Date.now() - 120_000;
        await addToEnsureMsgDeleteQueue(ID.user, ID.guild, undefined, entryTs);

        const bulkOne = oldMessageId(entryTs, 1);
        const bulkTwo = oldMessageId(entryTs, 2);
        const single = oldMessageId(entryTs, 3);
        const ignored = oldMessageId(entryTs, 4);
        const newer = snowflake(entryTs + 60_000, 5);
        for (const [id, label] of [[bulkOne, "OLD_MSG_1"], [bulkTwo, "OLD_MSG_2"], [single, "OLD_MSG_3"], [ignored, "OLD_MSG_IGNORED"], [newer, "NEWER_MSG"]] as const) {
            app.api.labels.set(id, label);
        }

        app.api.always("GET /guilds/:id/messages/search", () => ({
            total_results: 5,
            messages: [
                [
                    { id: bulkOne, channel_id: ID.channelHoneypot, author: { id: ID.user }, type: MessageType.Default },
                    { id: bulkTwo, channel_id: ID.channelHoneypot, author: { id: ID.user }, type: MessageType.Default },
                ],
                [{ id: single, channel_id: ID.channelHoneypot2, author: { id: ID.user }, type: MessageType.Default }],
                [{ id: ignored, channel_id: ID.channelHoneypot, author: { id: ID.user }, type: MessageType.UserJoin }],
                [{ id: newer, channel_id: ID.channelHoneypot, author: { id: ID.user }, type: MessageType.Default }],
            ],
        }));

        await app.run(ensureMsgDeleteCron.run(app.api, app.db));
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("pages through search results", async () => {
        using app = await withApp();
        await seedConfig(app);
        const entryTs = Date.now() - 120_000;
        await addToEnsureMsgDeleteQueue(ID.user, ID.guild, undefined, entryTs);

        app.api.on("GET /guilds/:id/messages/search", () => ({
            total_results: 30,
            messages: [[{ id: oldMessageId(entryTs, 1), channel_id: ID.channelHoneypot, author: { id: ID.user }, type: MessageType.Default }]],
        }));
        app.api.on("GET /guilds/:id/messages/search", () => ({
            total_results: 30,
            messages: [[{ id: oldMessageId(entryTs, 2), channel_id: ID.channelHoneypot, author: { id: ID.user }, type: MessageType.Default }]],
        }));

        await app.run(ensureMsgDeleteCron.run(app.api, app.db));
        expect(app.api.calls.filter((c) => c.route.includes("/search")).map((c) => c.query?.offset)).toEqual(["0", "25"]);
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("stops searching when the search is not permitted", async () => {
        using app = await withApp();
        await seedConfig(app);
        await addToEnsureMsgDeleteQueue(ID.user, ID.guild, undefined, Date.now() - 120_000);
        app.api.fail("GET /guilds/:id/messages/search", { status: 403, code: RESTJSONErrorCodes.MissingAccess });
        await app.run(ensureMsgDeleteCron.run(app.api, app.db));
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("logs deletion failures without throwing", async () => {
        using app = await withApp();
        await seedConfig(app);
        const entryTs = Date.now() - 120_000;
        await addToEnsureMsgDeleteQueue(ID.user, ID.guild, undefined, entryTs);
        app.api.always("GET /guilds/:id/messages/search", () => ({
            total_results: 1,
            messages: [[{ id: oldMessageId(entryTs, 1), channel_id: ID.channelHoneypot, author: { id: ID.user }, type: MessageType.Default }]],
        }));
        app.api.fail("DELETE /channels/:id/messages/:id", { status: 404, code: RESTJSONErrorCodes.UnknownMessage });
        await app.run(ensureMsgDeleteCron.run(app.api, app.db));
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("batches author ids for multiple users", async () => {
        using app = await withApp();
        await seedConfig(app);
        await addToEnsureMsgDeleteQueue(ID.user, ID.guild, undefined, Date.now() - 120_000);
        await addToEnsureMsgDeleteQueue(ID.userAdmin, ID.guild, undefined, Date.now() - 110_000);
        await app.run(ensureMsgDeleteCron.run(app.api, app.db));
        const search = app.api.calls.find((c) => c.route.includes("/search"));
        expect(search?.query?.author_id).toEqual([ID.user, ID.userAdmin]);
    });

    test.serial("handles multiple guilds", async () => {
        using app = await withApp();
        await seedConfig(app);
        await seedConfig(app, {}, ID.guild2);
        await addToEnsureMsgDeleteQueue(ID.user, ID.guild, undefined, Date.now() - 120_000);
        await addToEnsureMsgDeleteQueue(ID.user, ID.guild2, undefined, Date.now() - 120_000);
        await app.run(ensureMsgDeleteCron.run(app.api, app.db));
        expect(app.api.calls.filter((c) => c.route.includes("/search")).map((c) => c.route)).toEqual([
            `/guilds/${ID.guild}/messages/search`,
            `/guilds/${ID.guild2}/messages/search`,
        ]);
    });

    test.serial("never runs twice at the same time", async () => {
        using app = await withApp();
        await seedConfig(app);
        await addToEnsureMsgDeleteQueue(ID.user, ID.guild, undefined, Date.now() - 120_000);
        await app.run(Promise.all([
            ensureMsgDeleteCron.run(app.api, app.db),
            ensureMsgDeleteCron.run(app.api, app.db),
        ]));
        expect(app.api.calls.filter((c) => c.route.includes("/search"))).toHaveLength(1);
    });
});
