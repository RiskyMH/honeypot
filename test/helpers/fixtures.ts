import { ChannelType, MessageType, PermissionFlagsBits } from "discord-api-types/v10";

/** Frozen "now" used by every snapshot test (fake timers are set from it). */
export const NOW = Date.parse("2026-01-01T12:00:00.000Z");
export const DISCORD_EPOCH = 1420070400000n;

/** Build a Discord snowflake for a given timestamp and sequence. */
export function snowflake(ms: number, seq: number): string {
    return (((BigInt(Math.floor(ms)) - DISCORD_EPOCH) << 22n) | BigInt(seq)).toString();
}

const at = (offsetMs: number, seq: number) => snowflake(NOW + offsetMs, seq);

/**
 * Every id used by fixtures. They are fixed, so snapshots and the database stay
 * consistent between runs. `ID_LABELS` is what makes snapshots readable.
 */
export const ID = {
    app: at(-1_000, 1),
    guild: at(-2_000, 2),
    guild2: at(-3_000, 3),
    user: at(-4_000, 4),
    userAdmin: at(-5_000, 5),
    userOwner: at(-6_000, 6),
    userBot: at(-7_000, 7),
    channelHoneypot: at(-8_000, 8),
    channelHoneypot2: at(-9_000, 9),
    channelLog: at(-10_000, 10),
    channelOther: at(-11_000, 11),
    channelSystem: at(-12_000, 12),
    channelThread: at(-13_000, 13),
    messageTrigger: at(-14_000, 14),
    messageHoneypot: at(-15_000, 15),
    messageIntro: at(-16_000, 16),
    roleAdmin: at(-17_000, 17),
    roleMember: at(-18_000, 18),
    webhook: at(-19_000, 19),
    interaction: at(-100, 20),
    interaction2: at(-200, 21),
    commandHoneypot: at(-20_000, 22),
};

export const ID_LABELS: Record<string, string> = {
    [ID.app]: "APP",
    [ID.guild]: "GUILD",
    [ID.guild2]: "GUILD2",
    [ID.user]: "USER",
    [ID.userAdmin]: "ADMIN",
    [ID.userOwner]: "OWNER",
    [ID.userBot]: "BOT_USER",
    [ID.channelHoneypot]: "HONEYPOT",
    [ID.channelHoneypot2]: "HONEYPOT2",
    [ID.channelLog]: "LOG",
    [ID.channelOther]: "OTHER",
    [ID.channelSystem]: "SYSTEM",
    [ID.channelThread]: "THREAD",
    [ID.messageTrigger]: "MSG_TRIGGER",
    [ID.messageHoneypot]: "MSG_WARNING",
    [ID.messageIntro]: "MSG_INTRO",
    [ID.roleAdmin]: "ROLE_ADMIN",
    [ID.roleMember]: "ROLE_MEMBER",
    [ID.webhook]: "WEBHOOK",
    [ID.interaction]: "INTERACTION",
    [ID.interaction2]: "INTERACTION2",
    [ID.commandHoneypot]: "COMMAND_HONEYPOT",
};

export const ALL_PERMISSIONS = String(PermissionFlagsBits.Administrator);
export const HONEYPOT_PERMISSIONS = String(
    PermissionFlagsBits.ViewChannel | PermissionFlagsBits.SendMessages | PermissionFlagsBits.ManageMessages | PermissionFlagsBits.ManageChannels
);

export function labelFor(id: string): string {
    return ID_LABELS[id] ?? id;
}

export function apiUser(id: string, overrides: Record<string, any> = {}) {
    return {
        id,
        username: `user_${labelFor(id).toLowerCase()}`,
        discriminator: "0",
        global_name: `User ${labelFor(id)}`,
        avatar: null,
        bot: false,
        system: false,
        public_flags: 0,
        ...overrides,
    };
}

export function apiMember(id: string, roles: string[] = [ID.roleMember], overrides: Record<string, any> = {}) {
    return {
        user: apiUser(id),
        nick: null,
        avatar: null,
        roles,
        joined_at: new Date(NOW - 30 * 24 * 60 * 60 * 1000).toISOString(),
        premium_since: null,
        deaf: false,
        mute: false,
        flags: 0,
        pending: false,
        permissions: ALL_PERMISSIONS,
        ...overrides,
    };
}

export function apiGuild(overrides: Record<string, any> = {}) {
    return {
        id: ID.guild,
        name: "Test Guild",
        icon: null,
        splash: null,
        discovery_splash: null,
        owner_id: ID.userOwner,
        region: "us-east",
        afk_channel_id: null,
        afk_timeout: 300,
        widget_enabled: false,
        verification_level: 0,
        default_message_notifications: 0,
        explicit_content_filter: 0,
        roles: [
            {
                id: ID.guild,
                name: "@everyone",
                color: 0,
                hoist: false,
                position: 0,
                permissions: String(PermissionFlagsBits.ViewChannel | PermissionFlagsBits.SendMessages | PermissionFlagsBits.AttachFiles),
                managed: false,
                mentionable: false,
                flags: 0,
            },
            {
                id: ID.roleAdmin,
                name: "Admin",
                color: 0,
                hoist: false,
                position: 1,
                permissions: ALL_PERMISSIONS,
                managed: false,
                mentionable: false,
                flags: 0,
            },
            {
                id: ID.roleMember,
                name: "Member",
                color: 0,
                hoist: false,
                position: 2,
                permissions: String(PermissionFlagsBits.SendMessages),
                managed: false,
                mentionable: false,
                flags: 0,
            },
        ],
        emojis: [],
        features: [],
        mfa_level: 0,
        application_id: null,
        system_channel_id: ID.channelSystem,
        system_channel_flags: 0,
        rules_channel_id: null,
        max_presences: null,
        max_members: 100,
        vanity_url_code: null,
        description: null,
        banner: null,
        premium_tier: 0,
        premium_subscription_count: 0,
        preferred_locale: "en-US",
        public_updates_channel_id: null,
        max_video_channel_users: 25,
        approximate_member_count: 10,
        approximate_presence_count: 5,
        nsfw_level: 0,
        stickers: [],
        premium_progress_bar_enabled: false,
        safety_alerts_channel_id: null,
        ...overrides,
    };
}

export function messageCreateEvent(overrides: Record<string, any> = {}) {
    return {
        id: ID.messageTrigger,
        channel_id: ID.channelHoneypot,
        guild_id: ID.guild,
        type: MessageType.Default,
        author: apiUser(ID.user),
        member: apiMember(ID.user),
        content: "hello from a spam bot",
        timestamp: new Date(NOW).toISOString(),
        edited_timestamp: null,
        tts: false,
        mention_everyone: false,
        mentions: [],
        mention_roles: [],
        attachments: [],
        embeds: [],
        pinned: false,
        ...overrides,
    };
}

export function commandInteraction(name: string, overrides: Record<string, any> = {}) {
    return {
        id: ID.interaction,
        application_id: ID.app,
        type: 2, // InteractionType.ApplicationCommand
        token: "interaction-token",
        guild_id: ID.guild,
        channel: { id: ID.channelHoneypot, name: "general", type: ChannelType.GuildText, permissions: HONEYPOT_PERMISSIONS },
        channel_id: ID.channelHoneypot,
        member: { user: apiUser(ID.userAdmin), permissions: ALL_PERMISSIONS, roles: [ID.roleAdmin] },
        app_permissions: ALL_PERMISSIONS,
        locale: "en-US",
        guild_locale: "en-US",
        data: { id: "command-id", name, type: 1, resolved: {} },
        ...overrides,
    };
}

export function modalSubmitInteraction(customId: string, components: any[], overrides: Record<string, any> = {}) {
    return {
        id: ID.interaction,
        application_id: ID.app,
        type: 5, // InteractionType.ModalSubmit
        token: "interaction-token",
        guild_id: ID.guild,
        channel: { id: ID.channelHoneypot, name: "general", type: ChannelType.GuildText },
        channel_id: ID.channelHoneypot,
        member: { user: apiUser(ID.userAdmin), permissions: ALL_PERMISSIONS, roles: [ID.roleAdmin] },
        app_permissions: ALL_PERMISSIONS,
        locale: "en-US",
        guild_locale: "en-US",
        data: { custom_id: customId, components },
        ...overrides,
    };
}

export function componentInteraction(customId: string, overrides: Record<string, any> = {}) {
    return {
        id: ID.interaction2,
        application_id: ID.app,
        type: 3, // InteractionType.MessageComponent
        token: "interaction-token",
        guild_id: ID.guild,
        channel: { id: ID.channelHoneypot, name: "general", type: ChannelType.GuildText },
        channel_id: ID.channelHoneypot,
        member: { user: apiUser(ID.userAdmin), permissions: ALL_PERMISSIONS, roles: [ID.roleAdmin] },
        app_permissions: ALL_PERMISSIONS,
        message: {
            id: ID.messageHoneypot,
            channel_id: ID.channelHoneypot,
            timestamp: new Date(NOW - 60_000).toISOString(),
            components: [],
        },
        data: { custom_id: customId, component_type: 2 },
        ...overrides,
    };
}

export function guildCreateEvent(overrides: Record<string, any> = {}) {
    return {
        id: ID.guild,
        name: "Test Guild",
        owner_id: ID.userOwner,
        member_count: 10,
        unavailable: false,
        features: [],
        system_channel_id: ID.channelSystem,
        joined_at: new Date(NOW).toISOString(),
        large: false,
        channels: [
            { id: ID.channelHoneypot, name: "honeypot", type: ChannelType.GuildText, guild_id: ID.guild, position: 0 },
        ],
        roles: [
            {
                id: ID.guild,
                name: "@everyone",
                permissions: String(PermissionFlagsBits.ViewChannel | PermissionFlagsBits.SendMessages | PermissionFlagsBits.AttachFiles),
                position: 0,
                color: 0,
                hoist: false,
                managed: false,
                mentionable: false,
                flags: 0,
            },
            {
                id: ID.roleMember,
                name: "Honeypot Bot",
                permissions: String(PermissionFlagsBits.ViewChannel | PermissionFlagsBits.SendMessages | PermissionFlagsBits.BanMembers),
                position: 1,
                color: 0,
                hoist: false,
                managed: true,
                mentionable: false,
                tags: { bot_id: ID.app },
                flags: 0,
            },
        ],
        members: [],
        presences: [],
        voice_states: [],
        emojis: [],
        stickers: [],
        ...overrides,
    };
}

/** Minimal label-wrapped modal component, matching the Components V2 modal shape. */
export function label(component: Record<string, any>) {
    return { type: 18, label: "Label", component };
}
