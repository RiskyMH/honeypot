import { SQL } from "bun";

export type HoneypotConfig = {
  guild_id: string;
  log_channel_id: string | null;
  action: 'softban' | 'ban' | 'disabled';
  experiments: (
    "no-warning-msg" |
    "no-dm" |
    "random-channel-name" |
    "random-channel-name-chaos" |
    "channel-warmer" |
    "recreate-channel" |
    "forward-message" |
    "reinvite" |
    "timeout-first" |
    "only-recent-delete" |
    "many-honeypots" |
    "ensure-msg-delete"
  )[]
};

export type HoneypotChannel = {
  guild_id: string;
  channel_id: string;
  msg_id: string | null;
};

export type ConfigWithChannels = {
  config: HoneypotConfig;
  channels: HoneypotChannel[];
};

export type HoneypotWebhook = {
  webhook_id: string;
  guild_id: string;
  channel_id: string;
  token: string;
  threads: string[];
};

export const db = new SQL(process.env.DATABASE_URL || "sqlite://honeypot.sqlite", {
  readonly: process.env.DATABASE_READONLY === "1" ? true : undefined,
});

interface Migration {
  version: number;
  name: string;
  up: (tx: SQL) => Promise<void>;
}

const adapter = db.options.adapter;
const isSqlite = adapter === "sqlite";
const isPostgres = adapter === "postgres";
const isMysql = adapter === "mysql" || adapter === "mariadb";
if (!isSqlite && !isPostgres && !isMysql) {
  console.warn(`[db] Unsupported database adapter: ${adapter}. This may cause issues.`);
}

const autoincrementSyntax = isSqlite ? db`AUTOINCREMENT` : isPostgres ? db`GENERATED ALWAYS AS IDENTITY` : db`AUTO_INCREMENT`;
const timestampType = db.unsafe(isPostgres ? "TIMESTAMP" : "DATETIME");
const stringCastType = db.unsafe(isMysql ? "CHAR" : "VARCHAR");

const migrations: Migration[] = [
  {
    version: 3,
    name: "initial",
    up: async (tx) => {
      await tx`
CREATE TABLE IF NOT EXISTS honeypot_config (
  guild_id BIGINT PRIMARY KEY,
  log_channel_id BIGINT,
  action VARCHAR(16) NOT NULL DEFAULT 'softban',
  experiments VARCHAR(255) DEFAULT '[]' -- json array of strings
)`;
      await tx`
CREATE TABLE IF NOT EXISTS honeypot_channels (
  channel_id BIGINT PRIMARY KEY,
  guild_id BIGINT NOT NULL,
  msg_id BIGINT,
  FOREIGN KEY (guild_id) REFERENCES honeypot_config(guild_id) ON DELETE CASCADE
)`;
      await tx`
CREATE TABLE IF NOT EXISTS honeypot_events (
  id INTEGER PRIMARY KEY ${autoincrementSyntax},
  guild_id BIGINT NOT NULL,
  user_id BIGINT NOT NULL,
  channel_id BIGINT,
  timestamp ${timestampType} DEFAULT CURRENT_TIMESTAMP, -- (unix number in later migrations)
  FOREIGN KEY (guild_id) REFERENCES honeypot_config(guild_id) ON DELETE CASCADE,
  FOREIGN KEY (channel_id) REFERENCES honeypot_channels(channel_id) ON DELETE SET NULL
)`;
      await tx`
CREATE TABLE IF NOT EXISTS honeypot_messages (
  guild_id BIGINT PRIMARY KEY,
  warning_message TEXT,
  dm_message TEXT,
  log_message TEXT,
  FOREIGN KEY (guild_id) REFERENCES honeypot_config(guild_id) ON DELETE CASCADE
)`;
      await tx`
CREATE TABLE IF NOT EXISTS honeypot_reinvite (
  guild_id BIGINT PRIMARY KEY,
  invite TEXT,
  FOREIGN KEY (guild_id) REFERENCES honeypot_config(guild_id) ON DELETE CASCADE
)`;

      await createIndex(tx, "idx_honeypot_channels_guild_id", "honeypot_channels", "guild_id");
      await createIndex(tx, "idx_honeypot_events_user_id", "honeypot_events", "user_id");
      await createIndex(tx, "idx_honeypot_events_channel_id", "honeypot_events", "guild_id, channel_id");
      await createIndex(tx, "idx_honeypot_events_stats", "honeypot_events", "timestamp, guild_id");
    },
  },
  {
    version: 4,
    name: "unix timestamps",
    up: async (tx) => {
      await dropIndex(tx, "idx_honeypot_events_stats", "honeypot_events");
      if (isSqlite) {
        await tx`ALTER TABLE honeypot_events ADD COLUMN timestamp_new BIGINT DEFAULT 0`;
        await tx`UPDATE honeypot_events SET timestamp_new = CAST(strftime('%s', timestamp) AS BIGINT)`;
        await tx`ALTER TABLE honeypot_events DROP COLUMN timestamp`;
        await tx`ALTER TABLE honeypot_events RENAME COLUMN timestamp_new TO timestamp`;
      } else if (isPostgres) {
        await tx`ALTER TABLE honeypot_events ALTER COLUMN timestamp DROP DEFAULT`;
        await tx`ALTER TABLE honeypot_events ALTER COLUMN timestamp TYPE BIGINT USING (EXTRACT(EPOCH FROM timestamp))::bigint`;
        await tx`ALTER TABLE honeypot_events ALTER COLUMN timestamp SET DEFAULT (EXTRACT(EPOCH FROM CURRENT_TIMESTAMP)::bigint)`;
      } else if (isMysql) {
        await tx`ALTER TABLE honeypot_events ADD COLUMN timestamp_new BIGINT DEFAULT 0`;
        await tx`UPDATE honeypot_events SET timestamp_new = UNIX_TIMESTAMP(timestamp)`;
        await tx`ALTER TABLE honeypot_events DROP COLUMN timestamp`;
        await tx`ALTER TABLE honeypot_events CHANGE COLUMN timestamp_new timestamp BIGINT DEFAULT (UNIX_TIMESTAMP())`;
      } else {
        throw new Error(`Unsupported database adapter: ${adapter}`);
      }
      await createIndex(tx, "idx_honeypot_events_global_timeline", "honeypot_events", "timestamp, guild_id");
      await createIndex(tx, "idx_honeypot_events_guild_stats", "honeypot_events", "guild_id, timestamp");
    }
  },
  {
    version: 5,
    name: "add honeypot_webhooks table",
    up: async (tx) => {
      await tx`
CREATE TABLE IF NOT EXISTS honeypot_webhooks (
  webhook_id BIGINT PRIMARY KEY,
  guild_id BIGINT NOT NULL,
  channel_id BIGINT NOT NULL, -- can be log channel, so not FK to honeypot_channels
  token TEXT NOT NULL,
  threads TEXT, -- comma-separated list of thread IDs
  FOREIGN KEY (guild_id) REFERENCES honeypot_config(guild_id) ON DELETE CASCADE
)`;
      await createIndex(tx, "idx_honeypot_webhooks_guild_id", "honeypot_webhooks", "guild_id");
    }
  }
];

export async function initDb() {
  if (isSqlite) {
    try {
      await db`PRAGMA foreign_keys = ON;`;
      await db`PRAGMA journal_mode = WAL;`;
      await db`PRAGMA busy_timeout = 5000;`;
      await db`PRAGMA wal_autocheckpoint = 500;`;
      await db`PRAGMA synchronous = NORMAL;`;
    } catch (err) {
      console.error("Failed to set PRAGMA settings:", err);
    }
  }

  // it'll fail in migrating anyway
  if (process.env.DATABASE_READONLY === "1") return;

  await db`CREATE TABLE IF NOT EXISTS _migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    executed_at ${timestampType} DEFAULT CURRENT_TIMESTAMP
  )`;

  const applied: { version: number }[] = await db`SELECT version FROM _migrations ORDER BY version ASC`.catch(() => [])
  const appliedSet = new Set(applied.map(r => Number(r.version)));

  for (const m of migrations) {
    if (appliedSet.has(m.version)) continue;
    try {
      await db.begin(async (tx) => {
        await m.up(tx);
        await tx`INSERT INTO _migrations (version, name) VALUES (${m.version}, ${m.name})`;
      });
      if (appliedSet.size > 0) {
        console.log(`[db migrate] ${m.version}: ${m.name} applied`);
      }
    } catch (err) {
      console.error(`[db migrate] ${m.version}: ${m.name} failed:`, err);
      throw err;
    }
  }

  const latestMigration = migrations[migrations.length - 1];
  const latestAppliedMigration = appliedSet.size > 0 ? Math.max(...applied.map(r => Number(r.version))) : null;
  if (appliedSet.size > 0 && latestAppliedMigration! < (latestMigration?.version || 0)) {
    if (isSqlite) await db`VACUUM;`.catch(() => { });
    console.log(`[db migrate] All migrations applied successfully`);
  }
}

function parseConfigRow(row: any): HoneypotConfig {
  return {
    guild_id: row.guild_id,
    log_channel_id: row.log_channel_id ?? null,
    action: ['softban', 'ban', 'disabled'].includes(row.action) ? row.action : 'softban',
    experiments: JSON.parse(row.experiments || '[]'),
  };
}

export async function getConfig(guild_id: string): Promise<HoneypotConfig | null> {
  const [row] = await db`SELECT CAST(guild_id AS ${stringCastType}) AS guild_id, CAST(log_channel_id AS ${stringCastType}) AS log_channel_id, action, experiments FROM honeypot_config WHERE guild_id = ${guild_id}`;
  if (!row) return null;
  return parseConfigRow(row);
}

export async function getChannels(guild_id: string): Promise<Omit<HoneypotChannel, 'guild_id'>[]> {
  const rows = await db`SELECT CAST(channel_id AS ${stringCastType}) AS channel_id, CAST(msg_id AS ${stringCastType}) AS msg_id FROM honeypot_channels WHERE guild_id = ${guild_id} ORDER BY channel_id`;
  return rows.map((r: any) => ({ channel_id: r.channel_id.toString(), msg_id: r.msg_id?.toString() ?? null }));
}

export async function getConfigWithChannels(guild_id: string): Promise<ConfigWithChannels | null> {
  const rows = await db`
    SELECT 
      CAST(cfg.guild_id AS ${stringCastType}) AS guild_id, 
      CAST(cfg.log_channel_id AS ${stringCastType}) AS log_channel_id, 
      cfg.action, 
      cfg.experiments,
      CAST(ch.channel_id AS ${stringCastType}) AS ch_channel_id, 
      CAST(ch.msg_id AS ${stringCastType}) AS ch_msg_id
    FROM honeypot_config cfg
    LEFT JOIN honeypot_channels ch ON ch.guild_id = cfg.guild_id
    WHERE cfg.guild_id = ${guild_id}
  `;
  if (rows.length === 0) return null;
  const config = parseConfigRow(rows[0]);
  const channels: HoneypotChannel[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    const ch_channel_id = r.ch_channel_id?.toString() ?? null;
    if (r.ch_channel_id && !seen.has(ch_channel_id)) {
      seen.add(ch_channel_id);
      channels.push({ guild_id, channel_id: ch_channel_id, msg_id: r.ch_msg_id?.toString() ?? null });
    }
  }
  return { config, channels };
}

export async function setConfig(config: HoneypotConfig) {
  await db`
    INSERT INTO honeypot_config (guild_id, log_channel_id, action, experiments)
    VALUES (${config.guild_id}, ${config.log_channel_id}, ${config.action}, ${JSON.stringify(config.experiments || [])})
    ${upsertClause(["guild_id"], ["log_channel_id", "action", "experiments"])}
  `;
}

export async function deleteConfig(guild_id: string) {
  await db`DELETE FROM honeypot_config WHERE guild_id = ${guild_id}`;
}

export async function logModerateEvent(guild_id: string, user_id: string, channel_id?: string) {
  await db`INSERT INTO honeypot_events (guild_id, user_id, channel_id, timestamp) VALUES (${guild_id}, ${user_id}, ${channel_id ?? null}, ${Math.floor(Date.now() / 1000)})`;
}

export async function getModeratedCount(guild_id: string, channel_id?: string | null): Promise<number> {
  if (channel_id) {
    const [row] = await db`SELECT COUNT(*) as count FROM honeypot_events WHERE guild_id = ${guild_id} AND channel_id = ${channel_id}`;
    return Number(row.count);
  } else {
    const [row] = await db`SELECT COUNT(*) as count FROM honeypot_events WHERE guild_id = ${guild_id}`;
    return Number(row.count);
  }
}

export async function unsetHoneypotChannel(guildId: string, channelId: string) {
  await db`DELETE FROM honeypot_channels WHERE guild_id = ${guildId} AND channel_id = ${channelId}`;
}

export async function unsetLogChannel(guildId: string, channelId: string) {
  await db`UPDATE honeypot_config SET log_channel_id = NULL WHERE guild_id = ${guildId} AND log_channel_id = ${channelId}`;
}

export async function unsetHoneypotMsg(guildId: string, messageId: string) {
  const row = await db`SELECT 1 FROM honeypot_channels WHERE guild_id = ${guildId} AND msg_id = ${messageId}`;
  if (row.length === 0) return;

  await db`UPDATE honeypot_channels SET msg_id = NULL WHERE guild_id = ${guildId} AND msg_id = ${messageId}`;
}

export async function unsetHoneypotMsgs(guildId: string, messageIds: string[]) {
  if (messageIds.length === 0) return;

  const row = await db`SELECT 1 FROM honeypot_channels WHERE guild_id = ${guildId} AND msg_id IN ${db(messageIds)}`;
  if (row.length === 0) return;

  await db`UPDATE honeypot_channels SET msg_id = NULL WHERE guild_id = ${guildId} AND msg_id IN ${db(messageIds)}`;
}

export async function setHoneypotChannels(guild_id: string, channels: { channel_id: string; msg_id?: string | null }[]) {
  if (channels.length === 0) {
    await db`DELETE FROM honeypot_channels WHERE guild_id = ${guild_id}`;
    return;
  }
  await db.begin(async (tx) => {
    await tx`DELETE FROM honeypot_channels WHERE guild_id = ${guild_id} AND channel_id NOT IN ${db(channels.map(c => c.channel_id))}`;
    await tx`
        INSERT INTO honeypot_channels ${tx(
      channels.map(c => ({
        channel_id: c.channel_id,
        guild_id,
        msg_id: c.msg_id ?? null
      }))
    )}
        ${upsertClause(["channel_id"], ["msg_id"])}
      `;
  });
}

export async function replaceHoneypotChannel(guild_id: string, old_channel_id: string, new_channel_id: string, msg_id?: string | null) {
  await db.begin(async (tx) => {
    await tx`INSERT INTO honeypot_channels (channel_id, guild_id, msg_id) VALUES (${new_channel_id}, ${guild_id}, ${msg_id ?? null}) ${upsertClause(["channel_id"], ["msg_id"])}`;
    await tx`UPDATE honeypot_events SET channel_id = ${new_channel_id} WHERE guild_id = ${guild_id} AND channel_id = ${old_channel_id}`;
    await tx`DELETE FROM honeypot_channels WHERE guild_id = ${guild_id} AND channel_id = ${old_channel_id}`;
  });
}

export async function getStats(): Promise<{ totalGuilds: number; totalModerated: number; }> {
  const [result] = await db`SELECT (SELECT COUNT(*) FROM honeypot_config) AS config_count, (SELECT COUNT(*) FROM honeypot_events) AS event_count;`;
  return {
    totalGuilds: Number(result.config_count),
    totalModerated: Number(result.event_count),
  };
}


export async function getGuildStats(guild_id: string): Promise<{ channel_id: string | null; moderatedCount: number; }[]> {
  const rows = await db`SELECT CAST(channel_id AS ${stringCastType}) AS channel_id, COUNT(*) as moderated_count FROM honeypot_events WHERE guild_id = ${guild_id} GROUP BY channel_id`;
  return rows.map((row: any) => ({
    channel_id: row.channel_id?.toString() || null,
    moderatedCount: Number(row.moderated_count)
  }));
}

export async function getRecentGuildModerationCount(guild_id: string, days: number = 7): Promise<number> {
  const sinceDate = Date.now() - days * 24 * 60 * 60 * 1000;
  const [row] = await db`SELECT COUNT(*) as count FROM honeypot_events WHERE guild_id = ${guild_id} AND timestamp >= ${sinceDate / 1000}`;
  return Number(row.count);
}

export async function getGuildHasHoneypotHistory(guild_id: string): Promise<boolean> {
  const [row] = await db`SELECT EXISTS (SELECT 1 FROM honeypot_events WHERE guild_id = ${guild_id}) as has_history`;
  return Boolean(row.has_history);
}

export async function getUserModeratedCount(user_id: string): Promise<number> {
  const [row] = await db`SELECT COUNT(*) as count FROM honeypot_events WHERE user_id = ${user_id}`;
  return Number(row.count);
}

export async function getGuildsWithExperiment(experiment: HoneypotConfig["experiments"][number]): Promise<HoneypotConfig[]> {
  const rows = await db`SELECT CAST(guild_id AS ${stringCastType}) AS guild_id, CAST(log_channel_id AS ${stringCastType}) AS log_channel_id, action, experiments FROM honeypot_config WHERE experiments LIKE ${`%${experiment}%`}`;
  return rows.map((row: any) => parseConfigRow(row));
}
export async function getHoneypotMessages(guild_id: string): Promise<{ warning_message: string | null; dm_message: string | null; log_message: string | null; }> {
  const [row] = await db`SELECT * FROM honeypot_messages WHERE guild_id = ${guild_id}`;
  if (!row) {
    return {
      warning_message: null,
      dm_message: null,
      log_message: null,
    };
  }
  return {
    warning_message: row.warning_message,
    dm_message: row.dm_message,
    log_message: row.log_message,
  };
}

export async function setHoneypotMessages(guild_id: string, messages: { warning_message?: string | null; dm_message?: string | null; log_message?: string | null; }) {
  if (messages.warning_message === null && messages.dm_message === null && messages.log_message === null) {
    await db`DELETE FROM honeypot_messages WHERE guild_id = ${guild_id}`;
    return;
  }
  await db`
    INSERT INTO honeypot_messages (guild_id, warning_message, dm_message, log_message)
    VALUES (${guild_id}, ${messages.warning_message}, ${messages.dm_message}, ${messages.log_message})
    ${upsertClause(["guild_id"], ["warning_message", "dm_message", "log_message"])}
  `;
}


export async function getReinvite(guild_id: string): Promise<string | null> {
  const [row] = await db`SELECT invite FROM honeypot_reinvite WHERE guild_id = ${guild_id}`;
  if (!row) return null;
  return row.invite;
}

export async function setReinvite(guild_id: string, invite: string | false) {
  if (!invite) {
    await db`DELETE FROM honeypot_reinvite WHERE guild_id = ${guild_id}`;
    return;
  }
  await db`
    INSERT INTO honeypot_reinvite (guild_id, invite)
    VALUES (${guild_id}, ${invite})
    ${upsertClause(["guild_id"], ["invite"])}
  `;
}

function parseWebhookRow(row: any): HoneypotWebhook {
  return {
    webhook_id: row.webhook_id.toString(),
    guild_id: row.guild_id.toString(),
    channel_id: row.channel_id.toString(),
    token: row.token,
    threads: row.threads ? row.threads.split(",") : [],
  };
}

export async function setWebhook(guild_id: string, channel_id: string, webhook_id: string, token: string, threads?: string[]) {
  await db`
    INSERT INTO honeypot_webhooks (webhook_id, guild_id, channel_id, token, threads)
    VALUES (${webhook_id}, ${guild_id}, ${channel_id}, ${token}, ${threads?.join(",") ?? null})
    ${upsertClause(["webhook_id"], ["guild_id", "channel_id", "token", "threads"])}
  `;
}

export async function getWebhooks(guild_id: string): Promise<HoneypotWebhook[]> {
  const rows = await db`SELECT CAST(webhook_id AS ${stringCastType}) AS webhook_id, CAST(guild_id AS ${stringCastType}) AS guild_id, CAST(channel_id AS ${stringCastType}) AS channel_id, token, threads FROM honeypot_webhooks WHERE guild_id = ${guild_id}`;
  return rows.map(parseWebhookRow);
}

export async function getChannelWebhook(channel_id: string): Promise<HoneypotWebhook | null> {
  const [row] = await db`SELECT CAST(webhook_id AS ${stringCastType}) AS webhook_id, CAST(guild_id AS ${stringCastType}) AS guild_id, CAST(channel_id AS ${stringCastType}) AS channel_id, token, threads FROM honeypot_webhooks WHERE channel_id = ${channel_id} LIMIT 1`;
  if (!row) return null;
  return parseWebhookRow(row);
}

export async function deleteWebhookByChannel(guild_id: string, channel_id: string) {
  await db`DELETE FROM honeypot_webhooks WHERE guild_id = ${guild_id} AND channel_id = ${channel_id}`;
}

export async function getWatchedChannelIds(guild_id: string): Promise<string[]> {
  const rows = await db`
    SELECT CAST(channel_id AS ${stringCastType}) AS channel_id FROM honeypot_channels WHERE guild_id = ${guild_id}
    UNION SELECT CAST(log_channel_id AS ${stringCastType}) FROM honeypot_config WHERE guild_id = ${guild_id} AND log_channel_id IS NOT NULL
    UNION SELECT CAST(channel_id AS ${stringCastType}) FROM honeypot_webhooks WHERE guild_id = ${guild_id}
  `;
  return rows.map((r: any) => r.channel_id.toString());
}

export async function deleteWebhook(webhook_id: string) {
  await db`DELETE FROM honeypot_webhooks WHERE webhook_id = ${webhook_id}`;
}

export async function setWebhookThreads(webhook_id: string, thread_ids: string[] | null) {
  await db`UPDATE honeypot_webhooks SET threads = ${thread_ids?.join(",") ?? null} WHERE webhook_id = ${webhook_id}`;
}

export async function unsetWebhookThread(guild_id: string, thread_id: string) {
  const rows = await db`SELECT CAST(webhook_id AS ${stringCastType}) AS webhook_id, threads FROM honeypot_webhooks WHERE guild_id = ${guild_id} AND threads LIKE ${`%${thread_id}%`}`;
  for (const row of rows) {
    const newThreads = row.threads.split(",").filter((t: string) => t !== thread_id);
    await db`UPDATE honeypot_webhooks SET threads = ${newThreads.length > 0 ? newThreads.join(",") : null} WHERE webhook_id = ${row.webhook_id}`;
  }
}

export async function getFullStats(): Promise<{
  guilds: number;
  moderations: number;
  last7dModerations: number;
  last7dEngagedGuilds: number;
  dailyStats: { date: string; moderations: number; engagedGuilds: number; }[];
}> {
  const now = new Date();

  // Calculate the start of today in UTC (00:00:00)
  const todayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const todayStartSec = Math.floor(todayStart.getTime() / 1000);

  const sevenDaysAgoSec = todayStartSec - (7 * 24 * 60 * 60);
  const fourteenDaysAgoSec = todayStartSec - (14 * 24 * 60 * 60);

  const [[meta], events] = await Promise.all([
    db`
      SELECT
        (SELECT COUNT(*) FROM honeypot_config) AS guilds,
        (SELECT COUNT(*) FROM honeypot_events) AS moderations
    `,
    db`
      SELECT timestamp, CAST(guild_id AS ${stringCastType}) AS guild_id
      FROM honeypot_events
      WHERE timestamp >= ${fourteenDaysAgoSec}
      ORDER BY timestamp ASC;
    `,
  ]);

  let last7dModerations = 0;
  const last7dGuilds = new Set<string>();
  const dailyMap = new Map<number, { moderations: number; guilds: Set<string> }>();

  // Constant number of seconds in a single day
  const SECONDS_IN_DAY = 24 * 60 * 60;

  for (const row of events) {
    const ts = row.timestamp;
    if (ts < fourteenDaysAgoSec) continue;

    const gID = row.guild_id ?? null;

    if (ts >= sevenDaysAgoSec) {
      last7dModerations++;
      if (gID) last7dGuilds.add(gID);
    }

    // Skip today's events for daily historical stats
    if (ts >= todayStartSec) continue;

    const dayStartTimestamp = ts - (ts % SECONDS_IN_DAY);

    let day = dailyMap.get(dayStartTimestamp);
    if (!day) {
      day = { moderations: 0, guilds: new Set() };
      dailyMap.set(dayStartTimestamp, day);
    }

    day.moderations++;
    if (gID) day.guilds.add(gID);
  }

  return {
    guilds: Number(meta.guilds),
    moderations: Number(meta.moderations),
    last7dModerations,
    last7dEngagedGuilds: last7dGuilds.size,
    dailyStats: Array.from(dailyMap.entries())
      .map(([dayTimestamp, v]) => ({
        date: new Date(dayTimestamp * 1000).toISOString().split('T')[0]!,
        moderations: v.moderations,
        engagedGuilds: v.guilds.size,
      })),
  };
}


/// helper functions

/** 
 * @warning This function is not safe against SQL injection. Make sure to only pass trusted column names.
*/
function upsertClause(conflictColumns: string[], updateColumns: string[]) {
  if (isMysql) {
    // MySQL has no ON CONFLICT, and uses VALUES(col) instead of excluded.col 
    return db.unsafe(`ON DUPLICATE KEY UPDATE ${updateColumns.map(c => `${c}=VALUES(${c})`).join(", ")}`);
  }
  return db.unsafe(`ON CONFLICT(${conflictColumns.join(", ")}) DO UPDATE SET ${updateColumns.map(c => `${c}=excluded.${c}`).join(", ")}`);
}

/** 
 * @warning This function is not safe against SQL injection. Make sure to only pass trusted column names.
 */
async function createIndex(tx: SQL, name: string, table: string, columns: string) {
  if (adapter === "mysql") {
    // MySQL has no CREATE INDEX IF NOT EXISTS
    try {
      await tx.unsafe(`CREATE INDEX ${name} ON ${table}(${columns})`);
    } catch (err: any) {
      if (err?.errno !== 1061) throw err; // duplicate key name
    }
  } else {
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS ${name} ON ${table}(${columns})`);
  }
}

/** 
 * @warning This function is not safe against SQL injection. Make sure to only pass trusted column names.
 */
async function dropIndex(tx: SQL, name: string, table: string) {
  if (isMysql) {
    // MySQL has no DROP INDEX IF EXISTS, and MariaDB needs the table name
    try {
      await tx.unsafe(`ALTER TABLE ${table} DROP INDEX ${name}`);
    } catch (err: any) {
      if (err?.errno !== 1091) throw err; // can't drop; check that it exists
    }
  } else {
    await tx.unsafe(`DROP INDEX IF EXISTS ${name}`);
  }
}
