import { GatewayDispatchEvents } from "discord-api-types/v10";
import type { EventHandler } from "./events";

const handler: EventHandler<GatewayDispatchEvents.ChannelDelete> = {
    event: GatewayDispatchEvents.ChannelDelete,
    handler: async ({ data: channel, api, applicationId, redis, db, gateway }) => {
        const { guild_id: guildId, id: channelId } = channel;
        if (!guildId) return;
        try {
            await db.unsetHoneypotChannel(guildId, channelId);
            await db.unsetLogChannel(guildId, channelId);
            await db.deleteWebhookByChannel(guildId, channelId);

            // similar thing as in message-create, if we have a proxy ws and the deleted channel is not a channel we care about,
            // we should still cache that this is not the right channel so we dont get unnecessary spam
            if (process.env.HAS_PROXY_WS && gateway) {
                const honeypotChannels = await db.getChannels(guildId).then(c => c.map(c => c.channel_id));
                void gateway.setSubscribedMessageChannelCache(guildId, honeypotChannels.length > 0 ? honeypotChannels : null)
                    .catch((err) => console.error("WATCHED filter update failed:", err));

                const watchedChannels = await db.getWatchedChannelIds(guildId);
                void gateway.setSubscribedChannelCache(guildId, watchedChannels.length > 0 ? watchedChannels : null)
                    .catch((err) => console.error("WATCHED filter update failed:", err));
            }

        } catch (err) {
            console.error(`Error with ChannelDelete handler: ${err}`);
        }
    }
};

export default handler;
