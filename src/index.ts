import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { Client, Events, GatewayIntentBits, Partials } from 'discord.js';
import { loadConfig } from './config.js';
import { openDatabase } from './db/database.js';
import { getChannels } from './domain/config.js';
import type { Ctx } from './domain/context.js';
import { recordActivity } from './domain/halloween.js';
import { markDeparted, markReturned } from './domain/members.js';
import { inviteUrl, route } from './discord/router.js';
import { auditLogger, syncChampionRole, type Bot } from './discord/runtime.js';
import { startScheduler } from './discord/scheduler.js';
import { onMessageXp, onReactionXp } from './discord/handlers/xp.js';
import { cacheInvites, onInsightsDelete, onInsightsJoin, onInsightsLeave, onInsightsMessage, onInsightsReaction, onInsightsThread } from './discord/handlers/insights.js';
import { forgetGuild } from './domain/insights/store.js';
import { setMemberRoles } from './domain/xp.js';
import { endPull, hideNewChannel } from './discord/handlers/pullroom.js';
import { activePullByRoom, activePullFor } from './domain/pullroom.js';
import { SYSTEM_ACTOR } from './domain/lifecycle.js';

// Hosting panels often start the bot with plain `node`, so read .env here as
// well. Variables already set in the environment take priority.
try {
  process.loadEnvFile();
} catch {
  // No .env file: use the environment as it is.
}

const config = loadConfig();
if (config.databasePath !== ':memory:') mkdirSync(dirname(config.databasePath), { recursive: true });

const ctx: Ctx = { db: openDatabase(config.databasePath), now: () => Date.now(), random: () => Math.random() };

// Message Content (privileged) lets XP spot GIFs and Pullroom save transcripts. If it isn't switched on in the
// Developer Portal, the bot starts without it (and says so) instead of not starting at all.
const WANT_CONTENT = process.env.MESSAGE_CONTENT !== '0';

function makeClient(withContent: boolean): Client {
  return new Client({
    intents: [
      GatewayIntentBits.Guilds,
      // Privileged: members leaving/returning, Champion and level roles.
      GatewayIntentBits.GuildMembers,
      // Message timing (Halloween), message XP, Pullroom transcripts.
      GatewayIntentBits.GuildMessages,
      // Voice XP.
      GatewayIntentBits.GuildVoiceStates,
      // Reaction XP.
      GatewayIntentBits.GuildMessageReactions,
      // Insights: which invite a new member used.
      GatewayIntentBits.GuildInvites,
      ...(withContent ? [GatewayIntentBits.MessageContent] : []),
    ],
    partials: [Partials.GuildMember, Partials.Message, Partials.Reaction, Partials.User, Partials.Channel],
  });
}

let client = makeClient(WANT_CONTENT);
const bot: Bot = { client, ctx };

function attach(client: Client): void {
ctx.onAudit = auditLogger(bot);

client.once(Events.ClientReady, (c) => {
  console.log(`emojitown bot ready as ${c.user.tag} in ${c.guilds.cache.size} server(s): ${c.guilds.cache.map((g) => g.name).join(', ') || 'none'}`);
  const missingDevGuild = config.devGuildId && !c.guilds.cache.has(config.devGuildId);
  if (c.guilds.cache.size === 0 || missingDevGuild) {
    console.warn(
      `\n⚠️  The bot user is not a member of ${missingDevGuild ? `your server (DEV_GUILD_ID ${config.devGuildId})` : 'any server'}.` +
        '\n   Slash commands will reply "isn\'t a member of this server" until you invite it with the bot scope:' +
        `\n   ${inviteUrl(config.clientId, config.devGuildId ?? undefined)}\n`,
    );
  }
  // Load member names so leaderboards can show names (phones often can't show mentions inside embeds).
  for (const g of c.guilds.cache.values()) void g.members.fetch().catch((err) => console.warn(`could not load members of ${g.name}`, err));
  startScheduler(bot, config.tickIntervalMs);
});

client.on(Events.GuildCreate, (g) => void g.members.fetch().catch(() => undefined));

client.on(Events.InteractionCreate, (i) => void route(bot, i));

/** Gateway listeners run outside the interaction router, so they guard their own errors. */
function safely<A extends unknown[]>(name: string, fn: (...args: A) => void) {
  return (...args: A) => {
    try {
      fn(...args);
    } catch (err) {
      console.error(`${name} handler failed`, err);
    }
  };
}

client.on(
  Events.MessageCreate,
  safely('messageCreate', (m) => {
    if (!m.inGuild() || m.author.bot || m.webhookId || m.system) return;
    if (getChannels(ctx, m.guildId, 'halloween').includes(m.channelId)) recordActivity(ctx, m.guildId, m.channelId);
    onMessageXp(bot, m);
    onInsightsMessage(bot, m);
  }),
);

client.on(
  Events.GuildMemberRemove,
  safely('guildMemberRemove', (m) => {
    markDeparted(ctx, m.guild.id, m.id);
    void syncChampionRole(bot, m.guild.id);
    const pull = activePullFor(ctx, m.guild.id, m.id);
    if (pull) void endPull(bot, m.guild, pull, 'member-left', SYSTEM_ACTOR).catch((err) => console.error('pullroom end failed', err));
    onInsightsLeave(bot, m.guild.id, m.id);
  }),
);

client.on(
  Events.GuildMemberAdd,
  safely('guildMemberAdd', (m) => {
    if (markReturned(ctx, m.guild.id, m.id)) void syncChampionRole(bot, m.guild.id);
    void onInsightsJoin(bot, m).catch((err) => console.warn('insights join failed', err));
  }),
);

client.on(
  Events.ChannelDelete,
  safely('channelDelete', (ch) => {
    if (!('guild' in ch) || !ch.guild) return;
    const pull = activePullByRoom(ctx, ch.guild.id, ch.id);
    if (pull) void endPull(bot, ch.guild, pull, 'room-deleted', SYSTEM_ACTOR).catch((err) => console.error('pullroom end failed', err));
  }),
);

client.on(
  Events.GuildMemberUpdate,
  safely('guildMemberUpdate', (_old, m) => setMemberRoles(ctx, m.guild.id, m.id, [...m.roles.cache.keys()].filter((r) => r !== m.guild.id))),
);

client.on(
  Events.MessageReactionAdd,
  safely('messageReactionAdd', (reaction, user, details) => {
    const guild = reaction.message.guild;
    if (!guild || user.bot) return;
    onReactionXp(bot, guild.id, user.id, reaction.message.channelId, !!details?.burst, guild.members.cache.get(user.id));
    onInsightsReaction(bot, guild.id, reaction.message.id, user.id, 1);
  }),
);

client.on(
  Events.MessageReactionRemove,
  safely('messageReactionRemove', (reaction, user) => {
    const guild = reaction.message.guild;
    if (guild && !user.bot) onInsightsReaction(bot, guild.id, reaction.message.id, user.id, -1);
  }),
);

client.on(
  Events.MessageDelete,
  safely('messageDelete', (m) => {
    if (m.guildId) onInsightsDelete(bot, m.guildId, m.id);
  }),
);

client.on(
  Events.ThreadCreate,
  safely('threadCreate', (t) => onInsightsThread(bot, t.guild.id, t.id)),
);

client.on(Events.InviteCreate, (inv) => void (inv.guild && 'invites' in inv.guild ? cacheInvites(inv.guild as never) : undefined));
client.on(Events.InviteDelete, (inv) => void (inv.guild && 'invites' in inv.guild ? cacheInvites(inv.guild as never) : undefined));

// The bot was removed from a server: delete what Insights recorded there.
client.on(
  Events.GuildDelete,
  safely('guildDelete', (g) => {
    if (g.available !== false) forgetGuild(ctx, g.id);
  }),
);

client.on(
  Events.ChannelCreate,
  safely('channelCreate', (ch) => void hideNewChannel(bot, ch).catch(() => undefined)),
);

// Log and keep running: one failed handler must not take the bot down for every server.
client.on(Events.Error, (err) => console.error('discord client error', err));
}
attach(client);
process.on('unhandledRejection', (err) => console.error('unhandled rejection', err));

const shutdown = () => {
  console.log('shutting down');
  void client.destroy().finally(() => {
    ctx.db.close();
    process.exit(0);
  });
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

const disallowed = (e: { code?: string | number; message?: string }) => e.code === 4014 || /disallowed intents/i.test(e.message ?? '');
try {
  try {
    await client.login(config.token);
  } catch (err) {
    if (!WANT_CONTENT || !disallowed(err as { code?: number })) throw err;
    console.warn(
      '⚠️  "Message Content Intent" is off in the Developer Portal, so GIF XP and Pullroom transcripts are off.' +
        '\n   Turn it on: Developer Portal → your app → Bot → Privileged Gateway Intents → Message Content Intent → Save, then restart.',
    );
    await client.destroy();
    client = makeClient(false);
    bot.client = client;
    attach(client);
    await client.login(config.token);
  }
} catch (err) {
  const e = err as { code?: string | number; status?: number; message?: string };
  if (e.code === 'TokenInvalid' || e.status === 401 || /invalid token|unauthorized/i.test(e.message ?? '')) {
    console.error('❌ Discord rejected the bot token. Copy a fresh one from Developer Portal → your app → Bot → Reset Token, and put it in .env as DISCORD_TOKEN.');
  } else if (disallowed(e)) {
    console.error('❌ Discord refused the connection: turn on "Server Members Intent" in Developer Portal → your app → Bot → Privileged Gateway Intents, then save.');
  } else {
    console.error('❌ Could not connect to Discord:', err);
  }
  ctx.db.close();
  process.exit(1);
}
