import { describe, expect, test } from "bun:test";
import oneOffCron from "../../src/cron/one-off";
import { ID } from "../helpers/fixtures";
import { withApp } from "../helpers/harness";

describe("one-off cron", () => {
    test.serial("deletes cached messages after the delay", async () => {
        using app = await withApp({ redis: true });
        await app.redis.sadd("delete_message", `${ID.channelHoneypot}:${ID.messageIntro}`, `${ID.channelLog}:${ID.messageHoneypot}`);
        await app.run(oneOffCron.run(app.api, app.db, app.redis));
        expect(app.snapshot()).toMatchSnapshot();
        expect([...(app.redis.sets.get("delete_message") ?? [])]).toEqual([]);
    });

    test.serial("does nothing with an empty cache", async () => {
        using app = await withApp({ redis: true });
        await app.run(oneOffCron.run(app.api, app.db, app.redis));
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("does nothing without redis", async () => {
        using app = await withApp();
        await app.run(oneOffCron.run(app.api, app.db));
        expect(app.snapshot()).toMatchSnapshot();
    });
});
