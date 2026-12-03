import { GatewayDispatchEvents } from "discord-api-types/v10";
import type { EventHandler } from "./events";

const handler: EventHandler<GatewayDispatchEvents.ThreadDelete> = {
    event: GatewayDispatchEvents.ThreadDelete,
    handler: async ({ data: thread, api, applicationId, redis, db, gateway }) => {
        const { guild_id: guildId, id: channelId } = thread;
        if (!guildId) return;
        try {
            await db.unsetHoneypotChannel(guildId, channelId);
            await db.unsetLogChannel(guildId, channelId);
            await db.unsetWebhookThread(guildId, channelId);

            // similar thing as in channel-create, if we have a proxy ws and the deleted thread is not a channel we care about,
            // we should still cache that this is not the right channel so we dont get unnecessary spam
            if (process.env.HAS_PROXY_WS && gateway) {
                const watchedChannels = await db.getWatchedChannelIds(guildId);
                void gateway.setSubscribedChannelCache(guildId, watchedChannels.length > 0 ? watchedChannels : null)
                    .catch((err) => console.error("WATCHED filter update failed:", err));
            }

        } catch (err) {
            console.error(`Error with ThreadDelete handler: ${err}`);
        }
    }
};

export default handler;
