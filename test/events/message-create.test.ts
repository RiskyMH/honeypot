import { describe, expect, test } from "bun:test";
import { MessageType, RESTJSONErrorCodes } from "discord-api-types/v10";
import messageCreate from "../../src/events/message-create";
import type { HoneypotConfig } from "../../src/utils/db";
import { apiMember, apiUser, ID, messageCreateEvent } from "../helpers/fixtures";
import { withApp, type App } from "../helpers/harness";

async function seedBasicConfig(app: App, overrides: Partial<HoneypotConfig> = {}) {
    await app._db.setConfig({
        guild_id: ID.guild,
        log_channel_id: ID.channelLog,
        action: "softban",
        experiments: [],
        ...overrides,
    });
    await app._db.setHoneypotChannels(ID.guild, [{ channel_id: ID.channelHoneypot, msg_id: ID.messageHoneypot }]);
}

/** The safety net: these paths must never reach a ban/unban endpoint. */
function expectNoModeration(app: App) {
    const moderationCalls = app.api.calls.filter((call) => /\/bans\//.test(call.route));
    expect(moderationCalls).toEqual([]);
}

describe("message-create", () => {
    test.serial("softbans a spammer, DMs them and logs the action", async () => {
        using app = await withApp();
        await seedBasicConfig(app);
        await app.dispatch(messageCreate, messageCreateEvent());
        const ban = app.api.calls.find((call) => call.method === "PUT" && call.route.includes("/bans/"));
        expect(ban?.route).toBe(`/guilds/${ID.guild}/bans/${ID.user}`);
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("bans without unbanning", async () => {
        using app = await withApp();
        await seedBasicConfig(app, { action: "ban" });
        await app.dispatch(messageCreate, messageCreateEvent());
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("does nothing for messages outside the honeypot channel", async () => {
        using app = await withApp();
        await seedBasicConfig(app);
        await app.dispatch(messageCreate, messageCreateEvent({ channel_id: ID.channelOther }));
        expectNoModeration(app);
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("ignores DMs", async () => {
        using app = await withApp();
        await seedBasicConfig(app);
        await app.dispatch(messageCreate, messageCreateEvent({ guild_id: undefined }));
        expectNoModeration(app);
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("ignores bot authors when not using the ws proxy", async () => {
        using app = await withApp();
        await seedBasicConfig(app);
        await app.dispatch(messageCreate, messageCreateEvent({ author: apiUser(ID.userBot, { bot: true }) }));
        expectNoModeration(app);
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("ignores system-ish message types", async () => {
        using app = await withApp();
        await seedBasicConfig(app);
        await app.dispatch(messageCreate, messageCreateEvent({ type: MessageType.UserJoin }));
        expectNoModeration(app);
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("does nothing when the guild has no config", async () => {
        using app = await withApp();
        await app.dispatch(messageCreate, messageCreateEvent());
        expectNoModeration(app);
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("attributes slash-command messages to the invoking user", async () => {
        using app = await withApp();
        await seedBasicConfig(app);
        await app.dispatch(messageCreate, messageCreateEvent({
            author: apiUser(ID.userBot, { bot: true }),
            interaction_metadata: { user: apiUser(ID.user), type: 2 },
            interaction: { member: apiMember(ID.user) },
        }));
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("only reacts when the action is disabled", async () => {
        using app = await withApp();
        await seedBasicConfig(app, { action: "disabled" });
        await app.dispatch(messageCreate, messageCreateEvent());
        expectNoModeration(app);
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("warns instead of banning an admin", async () => {
        using app = await withApp();
        await seedBasicConfig(app);
        await app.dispatch(messageCreate, messageCreateEvent({
            author: apiUser(ID.userAdmin),
            member: apiMember(ID.userAdmin, [ID.roleAdmin]),
        }));
        expectNoModeration(app);
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("warns instead of banning the owner, falling back to the honeypot channel", async () => {
        using app = await withApp();
        await seedBasicConfig(app, { log_channel_id: null });
        await app.dispatch(messageCreate, messageCreateEvent({
            author: apiUser(ID.userOwner),
            member: apiMember(ID.userOwner, []),
        }));
        expectNoModeration(app);
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("logs a troubleshooting message when banning lacks permissions", async () => {
        using app = await withApp();
        await seedBasicConfig(app);
        app.api.fail("PUT /guilds/:id/bans/:id", { status: 403, code: RESTJSONErrorCodes.MissingPermissions });
        await app.dispatch(messageCreate, messageCreateEvent());
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("logs a generic failure when banning fails unexpectedly", async () => {
        using app = await withApp();
        await seedBasicConfig(app);
        app.api.fail("PUT /guilds/:id/bans/:id", { status: 500, code: 0, message: "internal error" });
        await app.dispatch(messageCreate, messageCreateEvent());
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("treats an already-removed ban as success when unbanning", async () => {
        using app = await withApp();
        await seedBasicConfig(app);
        app.api.fail("DELETE /guilds/:id/bans/:id", { status: 404, code: RESTJSONErrorCodes.UnknownBan });
        await app.dispatch(messageCreate, messageCreateEvent());
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("warns when the unban half of a softban fails", async () => {
        using app = await withApp();
        await seedBasicConfig(app);
        app.api.fail("DELETE /guilds/:id/bans/:id", { status: 500, code: 0, message: "internal error" });
        await app.dispatch(messageCreate, messageCreateEvent());
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("honours the no-dm experiment", async () => {
        using app = await withApp();
        await seedBasicConfig(app, { experiments: ["no-dm"] });
        await app.dispatch(messageCreate, messageCreateEvent());
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("honours the no-warning-msg experiment", async () => {
        using app = await withApp();
        await seedBasicConfig(app, { experiments: ["no-warning-msg"] });
        await app.dispatch(messageCreate, messageCreateEvent());
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("times the member out first with the timeout-first experiment", async () => {
        using app = await withApp();
        await seedBasicConfig(app, { experiments: ["timeout-first"] });
        await app.dispatch(messageCreate, messageCreateEvent());
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("uses the shorter delete window with only-recent-delete", async () => {
        using app = await withApp();
        await seedBasicConfig(app, { experiments: ["only-recent-delete"] });
        await app.dispatch(messageCreate, messageCreateEvent());
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("forwards the triggering message to the log channel", async () => {
        using app = await withApp();
        await seedBasicConfig(app, { experiments: ["forward-message"] });
        await app.dispatch(messageCreate, messageCreateEvent());
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("sends a fallback note when it cannot read the message history to forward", async () => {
        using app = await withApp();
        await seedBasicConfig(app, { experiments: ["forward-message"] });
        app.api.on("POST /channels/:id/messages", () => ({
            status: 403,
            body: { code: RESTJSONErrorCodes.CannotReferenceAMessageWithoutPermissionToReadMessageHistory, message: "Cannot reference" },
        }));
        await app.dispatch(messageCreate, messageCreateEvent());
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("remembers channels that failed forwarding and skips them next time", async () => {
        using app = await withApp();
        await seedBasicConfig(app, { experiments: ["forward-message"] });
        app.api.on("POST /channels/:id/messages", () => ({
            status: 403,
            body: { code: RESTJSONErrorCodes.MissingAccess, message: "Missing Access" },
        }));
        await app.dispatch(messageCreate, messageCreateEvent());
        await app.dispatch(messageCreate, messageCreateEvent());
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("deletes the triggering message with ensure-msg-delete and queues it", async () => {
        using app = await withApp({ redis: true });
        await seedBasicConfig(app, { experiments: ["ensure-msg-delete"] });
        await app.dispatch(messageCreate, messageCreateEvent());
        expect(app.snapshot()).toMatchSnapshot();
        const entries = [...(app.redis.sets.get("ensure-msg-delete") ?? [])];
        expect(entries).toHaveLength(1);
        expect(entries[0]!.endsWith(`:${ID.user}:${ID.guild}`)).toBe(true);
    });

    test.serial("handles an already deleted triggering message", async () => {
        using app = await withApp();
        await seedBasicConfig(app, { experiments: ["ensure-msg-delete"] });
        app.api.fail("DELETE /channels/:id/messages/:id", { status: 404, code: RESTJSONErrorCodes.UnknownMessage });
        await app.dispatch(messageCreate, messageCreateEvent());
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("skips moderation when the user is already being moderated", async () => {
        using app = await withApp({ redis: true });
        await seedBasicConfig(app);
        await app.redis.hsetex("is_moderating", "FNX", "EX", 30, "FIELDS", 1, `${ID.guild}:${ID.user}`, "true");
        await app.dispatch(messageCreate, messageCreateEvent());
        expectNoModeration(app);
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("reuses a cached DM channel from redis", async () => {
        using app = await withApp({ redis: true });
        await seedBasicConfig(app);
        const dmChannel = app.api.alloc("dm");
        await app.redis.hsetex("user_dm_channel", "EX", 100, "FIELDS", 1, ID.user, dmChannel);
        await app.dispatch(messageCreate, messageCreateEvent());
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("continues when the DM cannot be sent", async () => {
        using app = await withApp();
        await seedBasicConfig(app);
        app.api.fail("POST /users/@me/channels", { status: 403, code: RESTJSONErrorCodes.CannotSendMessagesToThisUser });
        await app.dispatch(messageCreate, messageCreateEvent());
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("renders custom warning, DM and log messages", async () => {
        using app = await withApp();
        await seedBasicConfig(app);
        await app._db.setHoneypotMessages(ID.guild, {
            warning_message: "Custom warning: {{action}} / {{action:text}}",
            dm_message: "Custom DM for {{user:mention}} in {{server:name}} at {{honeypot:channel:link}}",
            log_message: "Custom log for {{user:id}} ({{user:name}}) -> {{action:text}}",
        });
        await app.dispatch(messageCreate, messageCreateEvent());
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("counts moderations per channel when there are many honeypots", async () => {
        using app = await withApp();
        await seedBasicConfig(app);
        await app._db.setHoneypotChannels(ID.guild, [
            { channel_id: ID.channelHoneypot, msg_id: ID.messageHoneypot },
            { channel_id: ID.channelHoneypot2, msg_id: ID.messageIntro },
        ]);
        await app._db.logModerateEvent(ID.guild, ID.user, ID.channelHoneypot);
        await app._db.logModerateEvent(ID.guild, ID.user, ID.channelHoneypot);
        await app.dispatch(messageCreate, messageCreateEvent({ channel_id: ID.channelHoneypot2 }));
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("includes the reinvite link in the DM when enabled", async () => {
        using app = await withApp();
        await seedBasicConfig(app, { experiments: ["reinvite"] });
        await app._db.setReinvite(ID.guild, "invite123");
        await app.dispatch(messageCreate, messageCreateEvent());
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("still moderates when fetching guild info fails", async () => {
        using app = await withApp();
        await seedBasicConfig(app);
        app.api.fail("GET /guilds/:id", { status: 500, code: 0, message: "internal error" });
        await app.dispatch(messageCreate, messageCreateEvent());
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("never moderates the bot's own messages", async () => {
        using app = await withApp();
        await seedBasicConfig(app);
        await app.dispatch(messageCreate, messageCreateEvent({ author: apiUser(ID.app, { bot: true }) }));
        expectNoModeration(app);
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("bans only once when two messages are handled at the same time", async () => {
        using app = await withApp({ redis: true });
        await seedBasicConfig(app);
        // Keep the first moderation in flight so the second sees the redis guard.
        app.api.always("POST /users/@me/channels", async () => {
            await Bun.sleep(1000);
            return { id: app.api.alloc("dm") };
        });
        const invoke = (id: string) => messageCreate.handler({
            data: messageCreateEvent({ id }),
            api: app.api,
            applicationId: ID.app,
            redis: app.redis,
            db: app.db,
        } as any);
        await app.run(Promise.all([invoke(ID.messageTrigger), invoke(ID.messageIntro)]));

        const moderationCalls = app.api.calls.filter((call) => /\/bans\//.test(call.route));
        expect(moderationCalls.map((call) => `${call.method} ${call.route}`)).toEqual([
            `PUT /guilds/${ID.guild}/bans/${ID.user}`,
            `DELETE /guilds/${ID.guild}/bans/${ID.user}`,
        ]);
    });

    test.serial("publishes a moderate event and clears the moderating flag with redis", async () => {
        using app = await withApp({ redis: true });
        await seedBasicConfig(app);
        await app.dispatch(messageCreate, messageCreateEvent());
        expect(app.redis.published).toEqual([{ channel: "moderate_event", payload: "+1" }]);
        expect(app.redis.hashes.get("is_moderating")?.size ?? 0).toBe(0);
    });

    test.serial("updates the ws proxy subscription for bot messages", async () => {
        using app = await withApp();
        await seedBasicConfig(app);
        const previousProxy = process.env.HAS_PROXY_WS;
        process.env.HAS_PROXY_WS = "true";
        try {
            await app.dispatch(messageCreate, messageCreateEvent({
                author: apiUser(ID.userBot, { bot: true }),
                channel_id: ID.channelOther,
            }));
        } finally {
            if (previousProxy === undefined) delete process.env.HAS_PROXY_WS;
            else process.env.HAS_PROXY_WS = previousProxy;
        }
        expect(app.gatewaySnapshot()).toMatchSnapshot();
    });
});
