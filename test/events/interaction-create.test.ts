import { describe, expect, test } from "bun:test";
import {
    ChannelType,
    ComponentType,
    GuildFeature,
    MessageFlags,
    PermissionFlagsBits,
    RESTJSONErrorCodes,
} from "discord-api-types/v10";
import getBadWords from "../../src/utils/bad-words.macro" with { type: "macro" };
import interactionCreate from "../../src/events/interaction-create";
import type { HoneypotConfig } from "../../src/utils/db";
import { setCommandIdCache } from "../../src/utils/cache";
import {
    ALL_PERMISSIONS,
    apiMember,
    apiUser,
    commandInteraction,
    componentInteraction,
    HONEYPOT_PERMISSIONS,
    ID,
    label,
    modalSubmitInteraction,
    NOW,
} from "../helpers/fixtures";
import { withApp, type App } from "../helpers/harness";

const contextHash = () => Bun.hash(ID.guild + ID.app + ID.userAdmin).toString(16);
const configModalId = () => `honeypot_config_modal:${contextHash()}`;
const messagesModalId = () => `honeypot_messages_modal:${contextHash()}`;

/**
 * The bad-words list is inlined by the same macro the handler uses, so pick a
 * word that is definitely on it instead of assuming any particular word.
 */
const badWords = getBadWords() as unknown as string[];
function findCachedBadWord(): string | undefined {
    return badWords.find((word) => /^[a-z]{3,}$/.test(word));
}

async function seedConfig(app: App, overrides: Partial<HoneypotConfig> = {}) {
    await app._db.setConfig({
        guild_id: ID.guild,
        log_channel_id: ID.channelLog,
        action: "softban",
        experiments: [],
        ...overrides,
    });
    await app._db.setHoneypotChannels(ID.guild, [{ channel_id: ID.channelHoneypot, msg_id: ID.messageHoneypot }]);
}

function resolvedChannel(id: string, overrides: Record<string, any> = {}) {
    return {
        id,
        name: "honeypot",
        type: ChannelType.GuildText,
        permissions: ALL_PERMISSIONS,
        app_permissions: ALL_PERMISSIONS,
        ...overrides,
    };
}

function configModalComponents(options: {
    honeypotChannels?: string[];
    logChannel?: string | null;
    action?: string;
    selected?: string[];
    experiments?: string[];
} = {}) {
    const { honeypotChannels = [ID.channelHoneypot], logChannel = null, action = "softban", selected = ["dm", "warning-msg"], experiments = [] } = options;
    return [
        label({ type: ComponentType.ChannelSelect, custom_id: "honeypot_channel", values: honeypotChannels }),
        label({ type: ComponentType.ChannelSelect, custom_id: "log_channel", values: logChannel ? [logChannel] : [] }),
        label({ type: ComponentType.RadioGroup, custom_id: "honeypot_action", value: action }),
        label({ type: ComponentType.CheckboxGroup, custom_id: "honeypot_options", values: selected }),
        label({ type: ComponentType.StringSelect, custom_id: "honeypot_experiments", values: experiments }),
    ];
}

function messagesModalComponents(values: { warning?: string; dm?: string; log?: string; reset?: boolean }) {
    const components: any[] = [];
    if (values.warning !== undefined) components.push(label({ type: ComponentType.TextInput, custom_id: "honeypot_warning", value: values.warning }));
    if (values.dm !== undefined) components.push(label({ type: ComponentType.TextInput, custom_id: "honeypot_dm_message", value: values.dm }));
    if (values.log !== undefined) components.push(label({ type: ComponentType.TextInput, custom_id: "log_message", value: values.log }));
    if (values.reset !== undefined) components.push(label({ type: ComponentType.Checkbox, custom_id: "reset_messages", value: values.reset }));
    return components;
}

function configModalInteraction(components: any[], overrides: Record<string, any> = {}) {
    return modalSubmitInteraction(configModalId(), components, {
        data: {
            custom_id: configModalId(),
            components,
            resolved: {
                channels: {
                    [ID.channelHoneypot]: resolvedChannel(ID.channelHoneypot),
                    [ID.channelHoneypot2]: resolvedChannel(ID.channelHoneypot2),
                    [ID.channelLog]: resolvedChannel(ID.channelLog),
                },
            },
        },
        ...overrides,
    });
}

describe("interaction-create /honeypot", () => {
    test.serial("shows the setup modal with defaults", async () => {
        using app = await withApp();
        await app.dispatch(interactionCreate, commandInteraction("honeypot"));
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("shows the existing config in the modal", async () => {
        using app = await withApp();
        await seedConfig(app, {
            action: "ban",
            log_channel_id: ID.channelLog,
            experiments: ["many-honeypots", "forward-message", "reinvite"],
        });
        await app._db.setHoneypotChannels(ID.guild, [
            { channel_id: ID.channelHoneypot, msg_id: ID.messageHoneypot },
            { channel_id: ID.channelHoneypot2, msg_id: ID.messageIntro },
        ]);
        await app._db.logModerateEvent(ID.guild, ID.user, ID.channelHoneypot);
        await app.dispatch(interactionCreate, commandInteraction("honeypot"));
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("requires at least one honeypot channel", async () => {
        using app = await withApp();
        await app.dispatch(interactionCreate, configModalInteraction(configModalComponents({ honeypotChannels: [] })));
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("reports permission problems", async () => {
        using app = await withApp();
        const interaction: any = configModalInteraction(configModalComponents({ logChannel: ID.channelLog }), {
            member: { user: apiUser(ID.userAdmin), permissions: "0", roles: [] },
            app_permissions: "0",
        });
        interaction.data.resolved.channels[ID.channelHoneypot] = resolvedChannel(ID.channelHoneypot, { permissions: "0", app_permissions: "0" });
        await app.dispatch(interactionCreate, interaction);
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("reports every experiment permission problem", async () => {
        using app = await withApp();
        const components = configModalComponents({
            logChannel: ID.channelLog,
            selected: ["reinvite", "forward-message", "warning-msg"], // no dm => no-dm
            experiments: ["random-channel-name", "recreate-channel", "channel-warmer", "ensure-msg-delete"],
        });
        const interaction: any = configModalInteraction(components);
        interaction.data.resolved.channels[ID.channelHoneypot] = resolvedChannel(ID.channelHoneypot, {
            // The user can do everything, the bot can only see/send.
            permissions: ALL_PERMISSIONS,
            app_permissions: String(PermissionFlagsBits.ViewChannel | PermissionFlagsBits.SendMessages),
        });
        await app.dispatch(interactionCreate, interaction);
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("reports when there are too many invites for reinvite", async () => {
        using app = await withApp();
        app.api.fail("POST /channels/:id/invites", { status: 400, code: RESTJSONErrorCodes.MaximumNumberOfInvitesReached });
        await app.dispatch(interactionCreate, configModalInteraction(configModalComponents({ selected: ["reinvite", "dm", "warning-msg"] })));
        expect(app.snapshot()).toMatchSnapshot();
        expect(await app._db.getReinvite(ID.guild)).toBeNull();
    });

    test.serial("reports unexpected invite failures", async () => {
        using app = await withApp();
        app.api.fail("POST /channels/:id/invites", { status: 500, code: 0, message: "internal error" });
        await app.dispatch(interactionCreate, configModalInteraction(configModalComponents({ selected: ["reinvite", "dm", "warning-msg"] })));
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("reuses an existing webhook for the channel warmer", async () => {
        using app = await withApp();
        app.api.always("GET /channels/:id/webhooks", () => [
            { id: ID.webhook, application_id: ID.app, token: "existing-token", channel_id: ID.channelHoneypot },
        ]);
        await app.dispatch(interactionCreate, configModalInteraction(configModalComponents({ experiments: ["channel-warmer"] })));
        expect(app.snapshot()).toMatchSnapshot();
        expect(await app._db.getWebhooks(ID.guild)).toHaveLength(1);
    });

    test.serial("reports failures from experiments enabled in the modal", async () => {
        using app = await withApp();
        app.api.always("GET /channels/:id/webhooks", () => [
            { id: ID.webhook, application_id: ID.app, token: "existing-token", channel_id: ID.channelHoneypot },
        ]);
        app.api.fail("POST /webhooks/:id/:token", { status: 403, code: RESTJSONErrorCodes.MissingAccess });
        app.api.fail("PATCH /channels/:id", { status: 403, code: RESTJSONErrorCodes.MissingPermissions });
        await app.dispatch(interactionCreate, configModalInteraction(configModalComponents({ experiments: ["channel-warmer", "random-channel-name"] })));
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("creates a new honeypot, warning message and log test message", async () => {
        using app = await withApp();
        await app.dispatch(interactionCreate, configModalInteraction(configModalComponents({ logChannel: ID.channelLog })));
        expect(app.snapshot()).toMatchSnapshot();

        const config = await app._db.getConfig(ID.guild);
        expect(config?.action).toBe("softban");
        expect(config?.log_channel_id).toBe(ID.channelLog);
        const channels = await app._db.getChannels(ID.guild);
        expect(channels).toHaveLength(1);
        expect(channels[0]!.channel_id).toBe(ID.channelHoneypot);
        expect(channels[0]!.msg_id).toBeTruthy();
    });

    test.serial("edits the existing warning message", async () => {
        using app = await withApp();
        await seedConfig(app);
        await app.dispatch(interactionCreate, configModalInteraction(configModalComponents()));
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("recreates the warning message when editing fails", async () => {
        using app = await withApp();
        await seedConfig(app);
        app.api.fail("PATCH /channels/:id/messages/:id", { status: 500, code: 0, message: "internal error" });
        await app.dispatch(interactionCreate, configModalInteraction(configModalComponents()));
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("reports missing access to the honeypot channel and saves nothing", async () => {
        using app = await withApp();
        app.api.fail("POST /channels/:id/messages", { status: 403, code: RESTJSONErrorCodes.MissingAccess });
        await app.dispatch(interactionCreate, configModalInteraction(configModalComponents()));
        expect(app.snapshot()).toMatchSnapshot();
        expect(await app._db.getConfig(ID.guild)).toBeNull();
    });

    test.serial("cleans up the warning message when the log channel test fails", async () => {
        using app = await withApp();
        app.api.on("POST /channels/:id/messages", () => ({ id: app.api.alloc("message") }));
        app.api.on("POST /channels/:id/messages", () => ({ status: 403, body: { code: RESTJSONErrorCodes.MissingAccess, message: "Missing Access" } }));
        await app.dispatch(interactionCreate, configModalInteraction(configModalComponents({ logChannel: ID.channelLog })));
        expect(app.snapshot()).toMatchSnapshot();
        expect(await app._db.getConfig(ID.guild)).toBeNull();
    });

    test.serial("enables reinvite and stores the invite code", async () => {
        using app = await withApp();
        await seedConfig(app, { experiments: [] });
        await app._db.setHoneypotMessages(ID.guild, { dm_message: "Custom dm without reinvite" });
        await app.dispatch(interactionCreate, configModalInteraction(configModalComponents({ selected: ["dm", "warning-msg", "reinvite"] })));
        expect(app.snapshot()).toMatchSnapshot();
        expect(await app._db.getReinvite(ID.guild)).toBe("invite-code");
    });

    test.serial("disables reinvite and strips the dm section", async () => {
        using app = await withApp();
        await seedConfig(app, { experiments: ["reinvite"] });
        await app._db.setReinvite(ID.guild, "oldinvite");
        await app._db.setHoneypotMessages(ID.guild, { dm_message: "Custom dm\n\nYou can rejoin via {{reinvite:link}}" });
        await app.dispatch(interactionCreate, configModalInteraction(configModalComponents()));
        expect(app.snapshot()).toMatchSnapshot();
        expect(await app._db.getReinvite(ID.guild)).toBeNull();
    });

    test.serial("deletes old warning messages when warning messages are disabled", async () => {
        using app = await withApp();
        await seedConfig(app);
        await app.dispatch(interactionCreate, configModalInteraction(configModalComponents({ selected: ["dm"] })));
        const deletes = app.api.calls.filter((call) => call.method === "DELETE" && call.route.startsWith("/channels/")).map((call) => call.route);
        expect(deletes).toEqual([`/channels/${ID.channelHoneypot}/messages/${ID.messageHoneypot}`]);
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("deletes warning messages for channels removed from the config", async () => {
        using app = await withApp();
        await seedConfig(app);
        await app._db.setHoneypotChannels(ID.guild, [
            { channel_id: ID.channelHoneypot, msg_id: ID.messageHoneypot },
            { channel_id: ID.channelHoneypot2, msg_id: ID.messageIntro },
        ]);
        await app.dispatch(interactionCreate, configModalInteraction(configModalComponents({ honeypotChannels: [ID.channelHoneypot2] })));
        const deletes = app.api.calls.filter((call) => call.method === "DELETE" && call.route.startsWith("/channels/")).map((call) => call.route);
        // the deselected channel's warning message is cleaned up once, after the config is saved
        expect(deletes).toEqual([`/channels/${ID.channelHoneypot}/messages/${ID.messageHoneypot}`]);
        expect((await app._db.getChannels(ID.guild)).map((c) => c.channel_id)).toEqual([ID.channelHoneypot2]);
    });

    test.serial("sets up channel warmer webhooks and sends a warmer message", async () => {
        using app = await withApp();
        await app.dispatch(interactionCreate, configModalInteraction(configModalComponents({ experiments: ["channel-warmer"] })));
        expect(app.snapshot()).toMatchSnapshot();
        expect(await app._db.getWebhooks(ID.guild)).toHaveLength(1);
    });

    test.serial("renames the channel for the random-channel-name experiment", async () => {
        using app = await withApp();
        await app.dispatch(interactionCreate, configModalInteraction(configModalComponents({ experiments: ["random-channel-name"] })));
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("defers and edits the reply when setup is slow", async () => {
        using app = await withApp();
        app.api.always("POST /channels/:id/messages", async (call) => {
            await Bun.sleep(3000);
            return { id: app.api.alloc("message"), channel_id: call.route.split("/")[2] };
        });
        await app.dispatch(interactionCreate, configModalInteraction(configModalComponents()));
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("suggests the current channel when it is named honeypot but not selected", async () => {
        using app = await withApp();
        const components = configModalComponents({ honeypotChannels: [ID.channelHoneypot2] });
        const interaction = configModalInteraction(components, {
            channel: { id: ID.channelOther, name: "honeypot", type: ChannelType.GuildText },
            data: {
                custom_id: configModalId(),
                components,
                resolved: { channels: { [ID.channelHoneypot2]: resolvedChannel(ID.channelHoneypot2) } },
            },
        });
        await app.dispatch(interactionCreate, interaction);
        expect(app.snapshot()).toMatchSnapshot();
    });
});

describe("interaction-create /honeypot-messages", () => {
    test.serial("tells the user to set up the honeypot first", async () => {
        using app = await withApp();
        setCommandIdCache({ honeypot: ID.commandHoneypot }, null);
        await app.dispatch(interactionCreate, commandInteraction("honeypot-messages"));
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("shows the current messages in the modal", async () => {
        using app = await withApp();
        await seedConfig(app, { experiments: ["reinvite"] });
        await app._db.setHoneypotMessages(ID.guild, {
            warning_message: "custom warning",
            dm_message: "custom dm",
            log_message: "custom log {{user:mention}}",
        });
        app.api.always("GET /guilds/:id", () => ({ id: ID.guild, name: "Test Guild", owner_id: ID.userOwner, roles: [], features: [GuildFeature.Discoverable] }));
        await app.dispatch(interactionCreate, commandInteraction("honeypot-messages"));
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("saves custom messages and updates the warning", async () => {
        using app = await withApp();
        await seedConfig(app);
        await app.dispatch(interactionCreate, modalSubmitInteraction(messagesModalId(), messagesModalComponents({
            warning: "My warning: {{action}}",
            dm: "My dm {{user:mention}}",
            log: "My log {{user:mention}}",
        })));
        expect(app.snapshot()).toMatchSnapshot();
        expect(await app._db.getHoneypotMessages(ID.guild)).toEqual({
            warning_message: "My warning: {{action}}",
            dm_message: "My dm {{user:mention}}",
            log_message: "My log {{user:mention}}",
        });
    });

    test.serial("resets messages with the checkbox", async () => {
        using app = await withApp();
        await seedConfig(app);
        await app._db.setHoneypotMessages(ID.guild, { warning_message: "old", dm_message: "old", log_message: "old {{user:mention}}" });
        await app.dispatch(interactionCreate, modalSubmitInteraction(messagesModalId(), messagesModalComponents({
            warning: "ignored",
            reset: true,
        })));
        expect(app.snapshot()).toMatchSnapshot();
        expect(await app._db.getHoneypotMessages(ID.guild)).toEqual({ warning_message: null, dm_message: null, log_message: null });
    });

    test.serial("rejects messages with disallowed words", async () => {
        const badWord = findCachedBadWord();
        expect(badWord).toBeDefined();
        if (!badWord) return;
        using app = await withApp();
        await seedConfig(app);
        await app.dispatch(interactionCreate, modalSubmitInteraction(messagesModalId(), messagesModalComponents({
            warning: `this has a ${badWord} in it`,
        })));
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("requires the log message to mention the user", async () => {
        using app = await withApp();
        await seedConfig(app);
        await app.dispatch(interactionCreate, modalSubmitInteraction(messagesModalId(), messagesModalComponents({
            log: "no user variable here",
        })));
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("warns when the warning message cannot be updated", async () => {
        using app = await withApp();
        await seedConfig(app);
        app.api.fail("PATCH /channels/:id/messages/:id", { status: 403, code: RESTJSONErrorCodes.MissingAccess });
        await app.dispatch(interactionCreate, modalSubmitInteraction(messagesModalId(), messagesModalComponents({
            warning: "new warning",
        })));
        expect(app.snapshot()).toMatchSnapshot();
    });
});

describe("interaction-create stats", () => {
    test.serial("shows server stats for /stats in a guild", async () => {
        using app = await withApp();
        await seedConfig(app);
        await app._db.setConfig({ guild_id: ID.guild2, log_channel_id: null, action: "softban", experiments: [] });
        await app._db.logModerateEvent(ID.guild, ID.user, ID.channelHoneypot);
        await app._db.logModerateEvent(ID.guild, ID.user, ID.channelHoneypot);
        await app._db.logModerateEvent(ID.guild, ID.user);
        await app._db.logModerateEvent(ID.guild2, ID.user, ID.channelHoneypot);
        await app.dispatch(interactionCreate, commandInteraction("stats"));
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("shows user stats for /stats in a DM", async () => {
        using app = await withApp();
        await seedConfig(app);
        await app._db.logModerateEvent(ID.guild, ID.userAdmin, ID.channelHoneypot);
        const interaction = commandInteraction("stats", {
            guild_id: undefined,
            member: undefined,
            user: apiUser(ID.userAdmin),
        });
        await app.dispatch(interactionCreate, interaction);
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("shows ephemeral stats from the moderated count button", async () => {
        using app = await withApp();
        await seedConfig(app);
        await app._db.logModerateEvent(ID.guild, ID.user, ID.channelHoneypot);
        await app.dispatch(interactionCreate, componentInteraction("moderated_count_button"));
        expect(app.snapshot()).toMatchSnapshot();
    });
});

describe("interaction-create intro message", () => {
    test.serial("requires manage messages to delete the intro", async () => {
        using app = await withApp();
        const interaction = componentInteraction("delete_intro_message", {
            member: { user: apiUser(ID.userAdmin), permissions: "0", roles: [] },
        });
        await app.dispatch(interactionCreate, interaction);
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("deletes the intro message and clears its cache entry", async () => {
        using app = await withApp({ redis: true });
        await app.redis.sadd("delete_message", `${ID.channelHoneypot}:${ID.messageIntro}`);
        const interaction = componentInteraction("delete_intro_message", {
            member: { user: apiUser(ID.userAdmin), permissions: String(PermissionFlagsBits.ManageMessages), roles: [] },
            message: { id: ID.messageIntro, channel_id: ID.channelHoneypot, timestamp: new Date(NOW).toISOString(), components: [] },
        });
        await app.dispatch(interactionCreate, interaction);
        expect(app.snapshot()).toMatchSnapshot();
        const deletes = app.api.calls.filter((call) => call.method === "DELETE" && call.route.startsWith("/channels/")).map((call) => call.route);
        expect(deletes).toEqual([`/channels/${ID.channelHoneypot}/messages/${ID.messageIntro}`]);
        expect([...(app.redis.sets.get("delete_message") ?? [])]).toEqual([]);
    });
});

describe("interaction-create unban button", () => {
    const unbanInteraction = (overrides: Record<string, any> = {}) => componentInteraction(`unban:${ID.user}`, {
        member: { user: apiUser(ID.userAdmin), permissions: String(PermissionFlagsBits.BanMembers), roles: [] },
        app_permissions: String(PermissionFlagsBits.BanMembers),
        ...overrides,
    });

    test.serial("requires the user to have ban members", async () => {
        using app = await withApp();
        await app.dispatch(interactionCreate, unbanInteraction({ member: { user: apiUser(ID.userAdmin), permissions: "0", roles: [] } }));
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("requires the bot to have ban members", async () => {
        using app = await withApp();
        await app.dispatch(interactionCreate, unbanInteraction({ app_permissions: "0" }));
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("rejects expired unban buttons", async () => {
        using app = await withApp();
        await app.dispatch(interactionCreate, unbanInteraction({
            message: { id: ID.messageHoneypot, channel_id: ID.channelHoneypot, timestamp: new Date(NOW - 25 * 60 * 60 * 1000).toISOString(), components: [] },
        }));
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("reports when the user is not banned", async () => {
        using app = await withApp();
        app.api.fail("DELETE /guilds/:id/bans/:id", { status: 404, code: RESTJSONErrorCodes.UnknownBan });
        await app.dispatch(interactionCreate, unbanInteraction());
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("reports unexpected unban failures", async () => {
        using app = await withApp();
        app.api.fail("DELETE /guilds/:id/bans/:id", { status: 500, code: 0, message: "internal error" });
        await app.dispatch(interactionCreate, unbanInteraction());
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("unbans the user", async () => {
        using app = await withApp();
        await app.dispatch(interactionCreate, unbanInteraction());
        expect(app.snapshot()).toMatchSnapshot();
    });
});

describe("interaction-create troubleshoot button", () => {
    const troubleshootInteraction = (overrides: Record<string, any> = {}) => componentInteraction(`troubleshoot_ban:${ID.user}`, {
        member: { user: apiUser(ID.userAdmin), permissions: String(PermissionFlagsBits.BanMembers), roles: [] },
        ...overrides,
    });

    test.serial("requires ban members to troubleshoot", async () => {
        using app = await withApp();
        await app.dispatch(interactionCreate, troubleshootInteraction({ member: { user: apiUser(ID.userAdmin), permissions: "0", roles: [] } }));
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("shows the role comparison", async () => {
        using app = await withApp();
        app.api.always("GET /guilds/:id/roles", () => [
            { id: ID.roleMember, name: "Member", position: 1, permissions: String(PermissionFlagsBits.SendMessages), color: 0, hoist: false, managed: false, mentionable: false, flags: 0 },
            { id: ID.roleAdmin, name: "Admin", position: 5, permissions: ALL_PERMISSIONS, color: 0, hoist: false, managed: false, mentionable: false, flags: 0 },
        ]);
        app.api.on("GET /guilds/:id/members/:id", () => apiMember(ID.user, [ID.roleMember]));
        app.api.on("GET /guilds/:id/members/:id", () => apiMember(ID.app, [ID.roleAdmin]));
        await app.dispatch(interactionCreate, troubleshootInteraction());
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("handles unavailable role and member data", async () => {
        using app = await withApp();
        app.api.fail("GET /guilds/:id/roles", { status: 500, code: 0, message: "internal error" });
        app.api.fail("GET /guilds/:id/members/:id", { status: 500, code: 0, message: "internal error" });
        await app.dispatch(interactionCreate, troubleshootInteraction());
        expect(app.snapshot()).toMatchSnapshot();
    });
});

describe("interaction-create message previews", () => {
    test.serial("previews the warning message", async () => {
        using app = await withApp();
        await seedConfig(app);
        await app.dispatch(interactionCreate, componentInteraction("preview_message:warning:#1", {
            message: {
                id: ID.messageHoneypot,
                channel_id: ID.channelHoneypot,
                timestamp: new Date(NOW).toISOString(),
                components: [{ type: ComponentType.Container, components: [{ type: ComponentType.TextDisplay, id: 1, content: "custom warning text" }] }],
            },
        }));
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("previews the DM message", async () => {
        using app = await withApp();
        await seedConfig(app, { experiments: ["reinvite"] });
        await app._db.setReinvite(ID.guild, "invite123");
        app.api.always("GET /guilds/:id", () => ({ id: ID.guild, name: "Test Guild", owner_id: ID.userOwner, roles: [], features: [GuildFeature.Discoverable] }));
        await app.dispatch(interactionCreate, componentInteraction("preview_message:dm"));
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("previews the log message", async () => {
        using app = await withApp();
        await seedConfig(app);
        await app.dispatch(interactionCreate, componentInteraction("preview_message:log"));
        expect(app.snapshot()).toMatchSnapshot();
    });

    test.serial("rejects unknown preview types", async () => {
        using app = await withApp();
        await seedConfig(app);
        await app.dispatch(interactionCreate, componentInteraction("preview_message:nope"));
        expect(app.snapshot()).toMatchSnapshot();
    });
});

describe("interaction-create misc", () => {
    test.serial("ignores unknown interactions", async () => {
        using app = await withApp();
        await app.dispatch(interactionCreate, commandInteraction("unknown-command"));
        expect(app.snapshot()).toMatchSnapshot();
    });
});
