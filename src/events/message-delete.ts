import { GatewayDispatchEvents } from "discord-api-types/v10";
import type { EventHandler } from "./events";

const handler: EventHandler<GatewayDispatchEvents.MessageDelete> = {
    event: GatewayDispatchEvents.MessageDelete,
    handler: async ({ data: message, api, applicationId, redis, db, gateway }) => {
        if (!message.guild_id) return;
        try {
            await db.unsetHoneypotMsg(message.guild_id, message.id);

            // same thing as in message-create, if we have a proxy ws and the deleted message is not in a honeypot channel,
            // we should still cache that this is not the right channel so we dont get unnecessary spam
            if (process.env.HAS_PROXY_WS && gateway && message.guild_id) {
                const result = await db.getConfigWithChannels(message.guild_id);
                if (!result) {
                    return void gateway.setSubscribedMessageChannelCache(message.guild_id, null)
                        .catch((err) => console.error("WATCHED filter update failed:", err));
                }

                if (result.channels.some(c => c.channel_id === message.channel_id)) return;
                const ids = result.channels.map(c => c.channel_id);
                void gateway.setSubscribedMessageChannelCache(message.guild_id, ids.length > 0 ? ids : null)
                    .catch((err) => console.error("WATCHED filter update failed:", err));
            }
        } catch (err) {
            console.error(`Error with MessageDelete handler: ${err}`);
        }
    }
};

export default handler;
