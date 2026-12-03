import type { API } from "@discordjs/core";
import type { API as API2 } from "@discordjs/core/http-only";
import { MessageFlags, RESTJSONErrorCodes, type RESTPostAPIChannelMessageJSONBody } from "discord-api-types/v10";
import randomChannelNames from "../utils/random-channel-names.yaml";
import { CUSTOM_EMOJI } from "../utils/constants";
import type { Cron } from "./crons";
import { DiscordAPIError } from "@discordjs/rest";
import { calculateShardId } from "@discordjs/util";
import { styleText } from "node:util";
import type { HoneypotConfig, HoneypotWebhook } from "../utils/db";
import { honeypotWarningMessage } from "../utils/messages";

// Cron fires at :01, :16, :31, :46 UTC — map wall-clock to most recent past slot.
function currentShardUTC(now = new Date()): number {
    const h = now.getUTCHours();
    const m = now.getUTCMinutes();
    const schedule = [1, 16, 31, 46];
    let q = -1;
    for (let i = 0; i < schedule.length; i++) if (m >= (schedule[i] ?? 0)) q = i;
    if (q === -1) return ((h + 23) % 24) * 4 + 3; // 00:00-00:04 -> prev day's last slot
    return h * 4 + q;
}

export async function channelWarmerExperiment(api: API | API2, guildId: string, channelId: string, webhook?: HoneypotWebhook) {
    const body = {
        content: `Keeping the honeypot channel active! ${CUSTOM_EMOJI}`,
        allowed_mentions: {},
        flags: MessageFlags.SuppressNotifications,
        nonce: Bun.hash(`${channelId}:channel-warmer`).toString(16),
        enforce_nonce: true,
    } satisfies RESTPostAPIChannelMessageJSONBody;

    if (webhook) {
        const threadId = channelId !== webhook.channel_id ? channelId : undefined;
        const msg = await api.webhooks.execute(webhook.webhook_id, webhook.token,
            { thread_id: threadId, wait: true, ...body },
            { rejectOnRateLimit: true }
            // { signal: AbortSignal.timeout(60_000) }
        );
        await api.webhooks.deleteMessage(webhook.webhook_id, webhook.token, msg.id, { thread_id: threadId });
    } else {
        const msg = await api.channels.createMessage(channelId,
            body,
            { rejectOnRateLimit: true }
            // { signal: AbortSignal.timeout(10_000) }
        );
        await api.channels.deleteMessage(channelId, msg.id);
    }
}

export async function deleteChannelWarmerMessages(api: API | API2, channelId: string, webhook?: HoneypotWebhook): Promise<number> {
    const messages = await api.channels.getMessages(channelId, { limit: 100 }).catch(() => []);
    const messagesToDelete = messages.filter(m => m.author.bot && m.content?.includes("Keeping the honeypot channel active!"));

    const promises = await Promise.allSettled(messagesToDelete.map(m => {
        if (webhook && m.webhook_id === webhook.webhook_id) {
            return api.webhooks.deleteMessage(webhook.webhook_id, webhook.token, m.id)
        } else {
            return api.channels.deleteMessage(channelId, m.id)
        }
    }));

    return promises.filter(p => p.status === "fulfilled").length;
}

export async function randomChannelNameExperiment(api: API | API2, guildId: string, channelId: string, isChaos = false) {
    let newName = "honeypot";
    if (isChaos) {
        const length = Math.floor(Math.random() * 20) + 7;
        newName = "";
        const chars = "abcdefghijklmnopqrstuvwxyz0123456789-";
        for (let i = 0; i < length; i++) {
            newName += chars.charAt(Math.floor(Math.random() * chars.length));
        }
    } else {
        const randomNames = Array.isArray(randomChannelNames) ? randomChannelNames : ["honeypot"]
        newName = randomNames[Math.floor(Math.random() * randomNames.length)];
    }
    await api.channels.edit(
        channelId,
        { name: newName },
        { reason: "Random channel name experiment" + (isChaos ? " (chaos edition)" : "") }
    );
}

async function channelRecreateExperiment(api: API | API2, guildId: string, channelId: string, channelModerated: number, warningMessage: string | undefined, config: HoneypotConfig) {
    const channelInfo = await api.channels.get(channelId);
    if (!('guild_id' in channelInfo)) throw new Error("Invalid channel info");

    let newName = channelInfo.name || "honeypot";
    if (config.experiments.includes("random-channel-name-chaos")) {
        const length = Math.floor(Math.random() * 20) + 7;
        newName = "";
        const chars = "abcdefghijklmnopqrstuvwxyz0123456789-";
        for (let i = 0; i < length; i++) {
            newName += chars.charAt(Math.floor(Math.random() * chars.length));
        }
    } else if (config.experiments.includes("random-channel-name")) {
        const randomNames = Array.isArray(randomChannelNames) ? randomChannelNames : ["honeypot"]
        newName = randomNames[Math.floor(Math.random() * randomNames.length)];
    }

    const newChannel = await api.guilds.createChannel(guildId, newName ? { ...channelInfo, name: newName } : channelInfo, { reason: "Channel recreate experiment" });
    let msgId = null as string | null;
    try {
        if (!config.experiments.includes("no-warning-msg")) {
            const messageBody = honeypotWarningMessage(channelModerated, config?.action || 'softban', warningMessage);
            const msg = await api.channels.createMessage(newChannel.id, {
                nonce: Bun.hash(`${newChannel.id}:channel-recreate-warning`).toString(16),
                enforce_nonce: true,
                ...messageBody
            });
            msgId = msg.id;
        } else {
            // just so it has has actually had a message there
            const msg = await api.channels.createMessage(newChannel.id, {
                content: `New honeypot channel! ${CUSTOM_EMOJI}`,
                allowed_mentions: {},
                flags: MessageFlags.SuppressNotifications,
                nonce: Bun.hash(`${newChannel.id}:channel-recreate-warning`).toString(16),
                enforce_nonce: true,
            });
            await api.channels.deleteMessage(newChannel.id, msg.id).catch(() => { });
        }
    } catch (err) {
        console.log(`Error occurred while sending warning message in recreated channel: ${err}`);
        // its not the end of the day if we can't resend
    }
    try {
        await api.channels.delete(channelId, { reason: "Channel recreate experiment (replaced with new channel)" });
    } catch (err) {
        if (err instanceof DiscordAPIError && (err.code === RESTJSONErrorCodes.UnknownChannel)) {
            // channel was already deleted, so no need to send a message
            console.log(styleText("dim", `Error occurred while deleting channel (recreate experiment): ${err}`));
        } else {
            console.log(`Error occurred while deleting channel (recreate experiment): ${err}`);
            api.channels.createMessage(channelId, {
                content: `⚠️ This channel was supposed to be deleted and replaced with <#${newChannel.id}> for the "Channel Recreate" experiment, but I was unable to delete it. This is no longer a watched honeypot channel.`,
                allowed_mentions: {},
                flags: MessageFlags.SuppressNotifications,
                nonce: Bun.hash(`${newChannel.id}:channel-recreate-delete-failed`).toString(16),
                enforce_nonce: true,
            }).catch(() => { });
        }
    }
    return { channel: newChannel.id, message: msgId };
}

const randomSort = <T>(arr: T[]): T[] => {
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [arr[i], arr[j]] = [arr[j]!, arr[i]!];
    }
    return arr;
}

const TOTAL_SHARDS = 96;

const cron: Cron = {
    name: "Experiment Runner",
    frequency: "1,16,31,46 * * * *",
    run: async (api, db, redis, gateway) => {
        // intentionally only run one at a time with delay to avoid rate limits (as least important feature)
        const currentShard = currentShardUTC();

        // channel warmer experiment - send a msg and instantly delete it to keep channel active
        const channelWarmer = async () => {
            const guilds = await db.getGuildsWithExperiment("channel-warmer");
            for (const config of randomSort(guilds)) {
                if (calculateShardId(config.guild_id, TOTAL_SHARDS) !== currentShard) continue;
                if (config.experiments.includes("recreate-channel")) continue; // we are making it again so no need to change anything here
                const channels = await db.getChannels(config.guild_id);
                const webhooks = await db.getWebhooks(config.guild_id)
                for (const { channel_id: channelId } of channels) {
                    const webhook = webhooks.find(w => w.channel_id === channelId || w.threads.includes(channelId));
                    try {
                        await Bun.sleep(1_000);
                        await channelWarmerExperiment(api, config.guild_id, channelId, webhook);

                        Bun.sleep(5_000).then(() => deleteChannelWarmerMessages(api, channelId, webhook)).then(deletedCount => {
                            if (deletedCount > 0) console.log(`Channel warmer experiment execution manually deleted ${deletedCount} messages (somehow)`);
                        });
                    } catch (err) {
                        const discordErrorCode = err instanceof DiscordAPIError ? err.code : null;
                        if (discordErrorCode === RESTJSONErrorCodes.UnknownChannel) {
                            db.unsetHoneypotChannel(config.guild_id, channelId);
                            db.deleteWebhookByChannel(config.guild_id, channelId);
                            console.log(styleText("dim", `Channel warmer experiment execution failed: ${err}`));
                        } else if (discordErrorCode === RESTJSONErrorCodes.UnknownWebhook && webhook?.webhook_id) {
                            db.deleteWebhook(webhook.webhook_id);
                            console.log(styleText("dim", `Channel warmer experiment execution failed: ${err}`));
                        } else if (discordErrorCode === RESTJSONErrorCodes.MissingAccess || discordErrorCode === RESTJSONErrorCodes.MissingPermissions) {
                            console.log(styleText("dim", `Channel warmer experiment execution failed: ${err}`));
                            // todo count these and if like 10 in 10 days (due to using expire on hincr in redis), then just remove the experiment from guild)
                        } else if (`${err}` === "TimeoutError: The operation timed out." || `${err}`.includes("Gateway Timeout")) {
                            // could be a transient error that somehow kept the message present, so really ensure it isn't anymore
                            Bun.sleep(5_000).then(() => deleteChannelWarmerMessages(api, channelId, webhook)).then(deletedCount => {
                                if (deletedCount > 0) console.log(`Channel warmer experiment execution manually deleted ${deletedCount} messages`);
                            });

                            console.log(styleText("dim", `Channel warmer experiment execution failed: ${err}`));
                        } else {
                            console.log(`Channel warmer experiment execution failed: ${err}`);
                        }

                        // there is no way that we can send msg in honeypot channel (as discovered above)
                        if (config.log_channel_id && (discordErrorCode === RESTJSONErrorCodes.MissingAccess || discordErrorCode === RESTJSONErrorCodes.MissingPermissions)) {
                            await api.channels.createMessage(config.log_channel_id, {
                                content: `⚠️ There was a problem sending a message to the <#${channelId}> channel for the "Channel Warmer" experiment. Please check my permissions.`,
                                allowed_mentions: {},
                                nonce: Bun.hash(`${channelId}:channel-warmer-failed`).toString(16),
                                enforce_nonce: true,
                            }).catch(err => {
                                const discordErrorCode = err instanceof DiscordAPIError ? err.code : null;
                                if (discordErrorCode === RESTJSONErrorCodes.MissingAccess || discordErrorCode === RESTJSONErrorCodes.MissingPermissions) {
                                    console.log(styleText("dim", `Failed to send failed message for channel warmer experiment: ${err}`));
                                    // todo: if this happens enough times then remove the log channel from the config or something
                                } else if (config.log_channel_id && discordErrorCode === RESTJSONErrorCodes.UnknownChannel) {
                                    db.unsetLogChannel(config.guild_id, config.log_channel_id);
                                    console.log(styleText("dim", `Failed to send failed message for channel warmer experiment: ${err}`));
                                } else {
                                    console.log(`Failed to send failed message for channel warmer experiment: ${err}`);
                                }
                            });
                        }
                    }
                }
            }
        };

        // random channel name experiment - change the honeypot channel name to a random name
        const randomChannelName = async () => {
            const guilds = await db.getGuildsWithExperiment("random-channel-name");
            for (const config of randomSort(guilds)) {
                if (calculateShardId(config.guild_id, TOTAL_SHARDS) !== currentShard) continue;
                if (config.experiments.includes("recreate-channel")) continue; // we are making it again so no need to change anything here
                const channels = await db.getChannels(config.guild_id);
                for (const { channel_id: channelId } of channels) {
                    try {
                        await Bun.sleep(1_000);
                        await randomChannelNameExperiment(
                            api,
                            config.guild_id,
                            channelId,
                            config.experiments.includes("random-channel-name-chaos")
                        )
                    } catch (err) {
                        const discordErrorCode = err instanceof DiscordAPIError ? err.code : null;
                        if (discordErrorCode === RESTJSONErrorCodes.UnknownChannel) {
                            db.unsetHoneypotChannel(config.guild_id, channelId);
                        } else if (discordErrorCode === RESTJSONErrorCodes.MissingAccess || discordErrorCode === RESTJSONErrorCodes.MissingPermissions) {
                            console.log(styleText("dim", `Random channel name experiment execution failed: ${err}`));
                            // todo count these and if like 10 in 10 days (due to using expire on hincr in redis), then just remove the experiment from guild)
                        } else {
                            console.log(`Random channel name experiment execution failed: ${err}`);
                        }

                        // missing access means there is no way we can access that channel
                        // so if there isnt a seperate log channel, no point sending a message that will always fail
                        if ((discordErrorCode !== RESTJSONErrorCodes.MissingAccess && discordErrorCode !== RESTJSONErrorCodes.UnknownChannel) || config.log_channel_id) {
                            await api.channels.createMessage(config.log_channel_id || channelId, {
                                content: `⚠️ There was a problem updating the <#${channelId}> channel for the "Random Channel Name" experiment. Please check my permissions.`,
                                allowed_mentions: {},
                                nonce: Bun.hash(`${channelId}:random-channel-name-failed`).toString(16),
                                enforce_nonce: true,
                            }).catch(err => {
                                const discordErrorCode = err instanceof DiscordAPIError ? err.code : null;
                                if (discordErrorCode === RESTJSONErrorCodes.MissingAccess || discordErrorCode === RESTJSONErrorCodes.MissingPermissions) {
                                    console.log(styleText("dim", `Failed to send failed message for random channel name experiment: ${err}`));
                                    // todo: if this happens enough times then remove the log channel from the config or something
                                } else if (config.log_channel_id && discordErrorCode === RESTJSONErrorCodes.UnknownChannel) {
                                    db.unsetLogChannel(config.guild_id, config.log_channel_id);
                                    console.log(styleText("dim", `Failed to send failed message for random channel name experiment: ${err}`));
                                } else {
                                    console.log(`Failed to send failed message for random channel name experiment: ${err}`);
                                }
                            });
                        }
                    }
                }
            }
        };

        // channel recreate experiment - get current config (name, description, overides, etc) and make a new channel the same and then delete old (also move the events with that channel over to the new ID)
        const channelRecreate = async () => {
            const guilds = await db.getGuildsWithExperiment("recreate-channel");
            for (const config of randomSort(guilds)) {
                if (calculateShardId(config.guild_id, TOTAL_SHARDS) !== currentShard) continue;
                const channels = await db.getChannels(config.guild_id);
                const existingMessages = await db.getHoneypotMessages(config.guild_id);
                for (const channel of channels) {
                    try {
                        await Bun.sleep(1_000);
                        const guildModeratedCount = await db.getModeratedCount(config.guild_id, channels.length > 1 ? channel.channel_id : null);
                        const newChannel = await channelRecreateExperiment(api, config.guild_id, channel.channel_id, guildModeratedCount, existingMessages.warning_message || undefined, config);
                        await db.replaceHoneypotChannel(config.guild_id, channel.channel_id, newChannel.channel, newChannel.message);
                        void gateway?.removeGuildSubscribedMessageChannelCache(config.guild_id)
                            .catch((err) => console.error("WATCHED filter update failed:", err));
                    } catch (err) {
                        const discordErrorCode = err instanceof DiscordAPIError ? err.code : null;
                        if (discordErrorCode === RESTJSONErrorCodes.UnknownChannel) {
                            db.unsetHoneypotChannel(config.guild_id, channel.channel_id);
                        } else if (discordErrorCode === RESTJSONErrorCodes.MissingAccess || discordErrorCode === RESTJSONErrorCodes.MissingPermissions) {
                            console.log(styleText("dim", `Channel recreate experiment execution failed: ${err}`));
                        } else {
                            console.log(`Channel recreate experiment execution failed: ${err}`);
                        }

                        await api.channels.createMessage(config.log_channel_id || channel.channel_id, {
                            content: `⚠️ There was a problem recreating the <#${channel.channel_id}> channel for the "Channel Recreate" experiment. Please check my permissions - A common issue is permission overwrites that the bot may not have to create itself as a member.`,
                            allowed_mentions: {},
                            nonce: Bun.hash(`${channel.channel_id}:channel-recreate-failed`).toString(16),
                            enforce_nonce: true,
                        }).catch(err => {
                            const discordErrorCode = err instanceof DiscordAPIError ? err.code : null;
                            if (discordErrorCode === RESTJSONErrorCodes.MissingAccess || discordErrorCode === RESTJSONErrorCodes.MissingPermissions) {
                                console.log(styleText("dim", `Failed to send failed message for channel recreate experiment: ${err}`));
                            } else if (config.log_channel_id && discordErrorCode === RESTJSONErrorCodes.UnknownChannel) {
                                db.unsetLogChannel(config.guild_id, config.log_channel_id);
                                console.log(styleText("dim", `Failed to send failed message for channel recreate experiment: ${err}`));
                            } else {
                                console.log(`Failed to send failed message for channel recreate experiment: ${err}`);
                            }
                        });
                    }
                }

                if (gateway && channels.length > 0) {
                    const honeypotChannels = await db.getChannels(config.guild_id);
                    void gateway.setSubscribedMessageChannelCache(config.guild_id, honeypotChannels.map(c => c.channel_id))
                        .catch((err) => console.error("WATCHED filter update failed:", err));

                    const watchedChannels = await db.getWatchedChannelIds(config.guild_id);
                    void gateway.setSubscribedChannelCache(config.guild_id, watchedChannels.length > 0 ? watchedChannels : null)
                        .catch((err) => console.error("WATCHED filter update failed:", err));
                }

            }
        }

        await Promise.allSettled([
            channelWarmer(),
            randomChannelName(),
            channelRecreate(),
        ]);
    },
};

export default cron;
