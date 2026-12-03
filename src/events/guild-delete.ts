import { GatewayDispatchEvents } from "discord-api-types/v10";
import type { EventHandler } from "./events";
import { invalidateGuildInfoCache } from "../utils/cache";

const handler: EventHandler<GatewayDispatchEvents.GuildDelete> = {
    event: GatewayDispatchEvents.GuildDelete,
    handler: async ({ data: guild, api, applicationId, redis, db, gateway }) => {
        try {
            // The bot didnt actually leave the guild, discord itself merely is having some issues there
            if (guild.unavailable === true) return;
            await db.deleteConfig(guild.id);
            invalidateGuildInfoCache(guild.id, redis);
            void gateway?.removeGuildSubscribedMessageChannelCache(guild.id)
                .catch((err) => console.error("WATCHED filter update failed:", err));
            void gateway?.removeGuildSubscribedChannelCache(guild.id)
                .catch((err) => console.error("WATCHED filter update failed:", err));
            redis?.publish("guild_count", "-1");
        } catch (err) {
            console.error(`Failed to delete honeypot config for guild ${guild.id}:`, err);
        }
    }
};

export default handler;
