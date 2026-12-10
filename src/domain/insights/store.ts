import { DateTime } from 'luxon';
import { audit } from '../audit.js';
import { getConfig } from '../config.js';
import { tx, type Ctx } from '../context.js';

// Insights: what happens in the server, recorded as it happens, for staff
// reports. Message text is never stored: only when, where, who, what kind of
// post, and how people responded. Members can opt out (their activity still
// counts in totals, without their name) or have their data deleted.

export const DAY = 24 * 60 * 60_000;

/** What a message contained. */
export const FLAG = {
  IMAGE: 1,
  VIDEO: 2,
  LINK: 4,
  GIF: 8,
  STICKER: 16,
  POLL: 32,
  QUESTION: 64,
  MENTION: 128,
  EMOJI: 256,
  FILE: 512,
  /** Someone started a thread on it. */
  THREAD: 1024,
  /** It is a reply to another message. */
  REPLY: 2048,
  /** It pings @everyone or @here. */
  EVERYONE: 4096,
} as const;

export interface InsightsSettings {
  enabled: boolean;
  /** Where the weekly report goes (null: no report). */
  reportChannelId: string | null;
  /** 1 = Monday … 7 = Sunday, at 09:00 server time. */
  reportWeekday: number;
  lastReportWeek: string | null;
  /** Channels never recorded. */
  excludedChannels: string[];
  /** Only record channels everyone can see (keeps staff and private channels out). */
  publicOnly: boolean;
  /** Days detailed records are kept; after that only daily totals remain. */
  retentionDays: number;
  lastRollupDay: string | null;
  /** When recording began. */
  trackingSince: number | null;
  /** The one-time import of earlier messages: when it finished (or started, while running). */
  backfill: { status: 'running' | 'done'; at: number; messages?: number; since?: number } | null;
}

const DEFAULTS: InsightsSettings = {
  enabled: true,
  reportChannelId: null,
  reportWeekday: 1,
  lastReportWeek: null,
  excludedChannels: [],
  publicOnly: true,
  retentionDays: 90,
  lastRollupDay: null,
  trackingSince: null,
  backfill: null,
};

export function getInsightsSettings(ctx: Ctx, guildId: string): InsightsSettings {
  const r = ctx.db.prepare('SELECT settings_json FROM ins_settings WHERE guild_id = ?').get(guildId) as { settings_json: string } | undefined;
  return { ...DEFAULTS, ...(r ? (JSON.parse(r.settings_json) as Partial<InsightsSettings>) : {}) };
}

export function updateInsightsSettings(ctx: Ctx, guildId: string, patch: Partial<InsightsSettings>, actorId?: string): InsightsSettings {
  return tx(ctx, () => {
    const before = getInsightsSettings(ctx, guildId);
    const after = { ...before, ...patch };
    ctx.db
      .prepare('INSERT INTO ins_settings (guild_id, settings_json) VALUES (?, ?) ON CONFLICT (guild_id) DO UPDATE SET settings_json = excluded.settings_json')
      .run(guildId, JSON.stringify(after));
    if (actorId) audit(ctx, { guildId, actorId, action: 'insights.settings', before: patch && Object.fromEntries(Object.keys(patch).map((k) => [k, before[k as keyof InsightsSettings]])), after: patch });
    return after;
  });
}

export function isOptedOut(ctx: Ctx, guildId: string, userId: string): boolean {
  return !!ctx.db.prepare('SELECT 1 FROM ins_optout WHERE guild_id = ? AND user_id = ?').get(guildId, userId);
}

function markTracking(ctx: Ctx, guildId: string): void {
  const s = getInsightsSettings(ctx, guildId);
  if (s.trackingSince === null) updateInsightsSettings(ctx, guildId, { trackingSince: ctx.now() });
}

export function localDay(ctx: Ctx, guildId: string, ms: number): string {
  return DateTime.fromMillis(ms, { zone: getConfig(ctx, guildId).timezone }).toISODate()!;
}

// ── Recording ───────────────────────────────────────────────────────

export interface MessageIn {
  guildId: string;
  messageId: string;
  /** The channel; for a message in a thread, the thread's parent channel. */
  channelId: string;
  inThread: boolean;
  authorId: string;
  isStaff: boolean;
  createdAt: number;
  flags: number;
  length: number;
  /** The message this one replies to (Discord's Reply). */
  replyTo: string | null;
  /** For a message in a thread: the message the thread was started from. */
  threadStarter: string | null;
}

/**
 * Records one message. Replies (and messages in a thread) count as a reply
 * to the message they answer, unless the author answers themselves.
 */
export function recordMessage(ctx: Ctx, m: MessageIn): void {
  tx(ctx, () => {
    markTracking(ctx, m.guildId);
    const author = isOptedOut(ctx, m.guildId, m.authorId) ? null : m.authorId;
    const inserted = ctx.db
      .prepare(
        `INSERT OR IGNORE INTO ins_messages (guild_id, message_id, channel_id, in_thread, author_id, is_staff, created_at, flags, length, reply_to, thread_of)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(m.guildId, m.messageId, m.channelId, m.inThread ? 1 : 0, author, m.isStaff ? 1 : 0, m.createdAt, m.flags | (m.replyTo ? FLAG.REPLY : 0), m.length, m.replyTo, m.threadStarter).changes;
    if (!inserted) return;
    for (const parent of [m.replyTo, m.threadStarter]) {
      if (!parent || parent === m.messageId) continue;
      ctx.db
        .prepare(
          `UPDATE ins_messages SET replies = replies + 1, first_reply_at = COALESCE(first_reply_at, ?)
           WHERE guild_id = ? AND message_id = ? AND (author_id IS NULL OR author_id != ?)`,
        )
        .run(m.createdAt, m.guildId, parent, m.authorId);
      if (parent === m.threadStarter) ctx.db.prepare(`UPDATE ins_messages SET flags = flags | ${FLAG.THREAD} WHERE guild_id = ? AND message_id = ?`).run(m.guildId, parent);
      if (m.replyTo && m.threadStarter) break; // one reply, not two
    }
    ctx.db
      .prepare(
        `INSERT INTO ins_members (guild_id, user_id, first_message_at) VALUES (?, ?, ?)
         ON CONFLICT (guild_id, user_id) DO UPDATE SET first_message_at = COALESCE(first_message_at, excluded.first_message_at)`,
      )
      .run(m.guildId, m.authorId, m.createdAt);
  });
}

/** Sets a message's reaction count directly (used when importing earlier messages). */
export function setReactionCount(ctx: Ctx, guildId: string, messageId: string, count: number): void {
  ctx.db.prepare('UPDATE ins_messages SET reactions = ? WHERE guild_id = ? AND message_id = ?').run(Math.max(0, count), guildId, messageId);
}

/**
 * Recounts replies, first-reply times and "started a thread" for messages
 * since a time, from the stored messages. Run after an import, so replies
 * recorded before their original was imported are counted too. A message
 * counts once: as a reply to what it replies to, or else to its thread's start.
 * Replies to yourself don't count.
 */
export function recountReplies(ctx: Ctx, guildId: string, since: number): void {
  ctx.db
    .prepare(
      `UPDATE ins_messages AS p SET
         replies = (SELECT COUNT(*) FROM ins_messages c WHERE c.guild_id = p.guild_id
           AND (c.reply_to = p.message_id OR (c.reply_to IS NULL AND c.thread_of = p.message_id))
           AND (p.author_id IS NULL OR c.author_id IS NULL OR c.author_id != p.author_id)),
         first_reply_at = (SELECT MIN(c.created_at) FROM ins_messages c WHERE c.guild_id = p.guild_id
           AND (c.reply_to = p.message_id OR (c.reply_to IS NULL AND c.thread_of = p.message_id))
           AND (p.author_id IS NULL OR c.author_id IS NULL OR c.author_id != p.author_id)),
         flags = CASE WHEN EXISTS (SELECT 1 FROM ins_messages c WHERE c.guild_id = p.guild_id AND c.thread_of = p.message_id)
           THEN p.flags | ${FLAG.THREAD} ELSE p.flags END
       WHERE p.guild_id = ? AND p.created_at >= ?`,
    )
    .run(guildId, since);
}

/** A thread was started on a message. */
export function recordThreadStart(ctx: Ctx, guildId: string, starterId: string): void {
  ctx.db.prepare(`UPDATE ins_messages SET flags = flags | ${FLAG.THREAD} WHERE guild_id = ? AND message_id = ?`).run(guildId, starterId);
}

/** A reaction added (+1) or removed (-1). Reacting to your own message doesn't count. */
export function recordReaction(ctx: Ctx, guildId: string, messageId: string, reactorId: string, delta: 1 | -1): void {
  tx(ctx, () => {
    ctx.db
      .prepare('UPDATE ins_messages SET reactions = MAX(0, reactions + ?) WHERE guild_id = ? AND message_id = ? AND (author_id IS NULL OR author_id != ?)')
      .run(delta, guildId, messageId, reactorId);
    if (delta > 0 && !isOptedOut(ctx, guildId, reactorId)) {
      markTracking(ctx, guildId);
      ctx.db
        .prepare(
          `INSERT INTO ins_reactions_given (guild_id, user_id, day, count) VALUES (?, ?, ?, 1)
           ON CONFLICT (guild_id, user_id, day) DO UPDATE SET count = count + 1`,
        )
        .run(guildId, reactorId, localDay(ctx, guildId, ctx.now()));
    }
  });
}

export function recordDelete(ctx: Ctx, guildId: string, messageId: string): void {
  ctx.db.prepare('DELETE FROM ins_messages WHERE guild_id = ? AND message_id = ?').run(guildId, messageId);
}

export function recordJoin(ctx: Ctx, guildId: string, userId: string, at: number, inviteCode: string | null): void {
  markTracking(ctx, guildId);
  ctx.db
    .prepare(
      `INSERT INTO ins_members (guild_id, user_id, joined_at, invite_code, seen_join) VALUES (?, ?, ?, ?, 1)
       ON CONFLICT (guild_id, user_id) DO UPDATE SET joined_at = excluded.joined_at, invite_code = excluded.invite_code, left_at = NULL, seen_join = 1, first_message_at = NULL`,
    )
    .run(guildId, userId, at, inviteCode);
}

export function recordLeave(ctx: Ctx, guildId: string, userId: string, at: number): void {
  ctx.db
    .prepare(`INSERT INTO ins_members (guild_id, user_id, left_at) VALUES (?, ?, ?) ON CONFLICT (guild_id, user_id) DO UPDATE SET left_at = excluded.left_at`)
    .run(guildId, userId, at);
}

/** Members already in the server when recording began: their join date, for growth reports. */
export function seedMember(ctx: Ctx, guildId: string, userId: string, joinedAt: number | null): void {
  ctx.db
    .prepare(
      `INSERT INTO ins_members (guild_id, user_id, joined_at) VALUES (?, ?, ?)
       ON CONFLICT (guild_id, user_id) DO UPDATE SET joined_at = COALESCE(ins_members.joined_at, excluded.joined_at)`,
    )
    .run(guildId, userId, joinedAt);
}

/** Minutes in voice, counted into the hour they happened. Opted-out members count without their ID. */
export function recordVoice(ctx: Ctx, guildId: string, userId: string, channelId: string, at: number, minutes: number): void {
  markTracking(ctx, guildId);
  const who = isOptedOut(ctx, guildId, userId) ? '' : userId;
  ctx.db
    .prepare(
      `INSERT INTO ins_voice (guild_id, user_id, channel_id, hour_start, minutes) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (guild_id, user_id, channel_id, hour_start) DO UPDATE SET minutes = minutes + excluded.minutes`,
    )
    .run(guildId, who, channelId, Math.floor(at / 3_600_000) * 3_600_000, minutes);
}

// ── Privacy ─────────────────────────────────────────────────────────

/** Moves a member's voice minutes to the anonymous bucket (''), keeping the totals. */
function anonymizeVoice(ctx: Ctx, guildId: string, userId: string): void {
  ctx.db
    .prepare(
      `INSERT INTO ins_voice (guild_id, user_id, channel_id, hour_start, minutes)
       SELECT guild_id, '', channel_id, hour_start, minutes FROM ins_voice WHERE guild_id = ? AND user_id = ?
       ON CONFLICT (guild_id, user_id, channel_id, hour_start) DO UPDATE SET minutes = minutes + excluded.minutes`,
    )
    .run(guildId, userId);
  ctx.db.prepare('DELETE FROM ins_voice WHERE guild_id = ? AND user_id = ?').run(guildId, userId);
}

/**
 * Leaves a member out of every per-member statistic from now on, and removes
 * their name from what was already recorded. Their activity still counts in
 * server totals, anonymously.
 */
export function optOut(ctx: Ctx, guildId: string, userId: string): void {
  tx(ctx, () => {
    ctx.db.prepare('INSERT OR IGNORE INTO ins_optout (guild_id, user_id) VALUES (?, ?)').run(guildId, userId);
    ctx.db.prepare('UPDATE ins_messages SET author_id = NULL WHERE guild_id = ? AND author_id = ?').run(guildId, userId);
    anonymizeVoice(ctx, guildId, userId);
    ctx.db.prepare('DELETE FROM ins_reactions_given WHERE guild_id = ? AND user_id = ?').run(guildId, userId);
  });
}

export function optIn(ctx: Ctx, guildId: string, userId: string): void {
  ctx.db.prepare('DELETE FROM ins_optout WHERE guild_id = ? AND user_id = ?').run(guildId, userId);
}

/** Deletes everything Insights recorded about a member (their messages' records included) and opts them out. */
export function deleteMemberData(ctx: Ctx, guildId: string, userId: string): number {
  return tx(ctx, () => {
    let n = 0;
    n += ctx.db.prepare('DELETE FROM ins_messages WHERE guild_id = ? AND author_id = ?').run(guildId, userId).changes;
    n += ctx.db.prepare('DELETE FROM ins_voice WHERE guild_id = ? AND user_id = ?').run(guildId, userId).changes;
    n += ctx.db.prepare('DELETE FROM ins_reactions_given WHERE guild_id = ? AND user_id = ?').run(guildId, userId).changes;
    n += ctx.db.prepare('DELETE FROM ins_members WHERE guild_id = ? AND user_id = ?').run(guildId, userId).changes;
    ctx.db.prepare('INSERT OR IGNORE INTO ins_optout (guild_id, user_id) VALUES (?, ?)').run(guildId, userId);
    return n;
  });
}

/** What Insights holds about one member, for /mydata. */
export function memberDataSummary(ctx: Ctx, guildId: string, userId: string) {
  const one = (sql: string) => (ctx.db.prepare(sql).get(guildId, userId) as { n: number | null }).n ?? 0;
  const m = ctx.db.prepare('SELECT joined_at, left_at, invite_code, first_message_at FROM ins_members WHERE guild_id = ? AND user_id = ?').get(guildId, userId) as
    | { joined_at: number | null; left_at: number | null; invite_code: string | null; first_message_at: number | null }
    | undefined;
  return {
    optedOut: isOptedOut(ctx, guildId, userId),
    messages: one('SELECT COUNT(*) n FROM ins_messages WHERE guild_id = ? AND author_id = ?'),
    voiceMinutes: one('SELECT SUM(minutes) n FROM ins_voice WHERE guild_id = ? AND user_id = ?'),
    reactionsGiven: one('SELECT SUM(count) n FROM ins_reactions_given WHERE guild_id = ? AND user_id = ?'),
    joinedAt: m?.joined_at ?? null,
    inviteCode: m?.invite_code ?? null,
    firstMessageAt: m?.first_message_at ?? null,
  };
}

/** The bot left the server: everything goes. */
export function forgetGuild(ctx: Ctx, guildId: string): void {
  tx(ctx, () => {
    for (const t of ['ins_messages', 'ins_voice', 'ins_reactions_given', 'ins_members', 'ins_optout', 'ins_daily', 'ins_settings']) {
      ctx.db.prepare(`DELETE FROM ${t} WHERE guild_id = ?`).run(guildId);
    }
  });
}

// ── Keeping data small ──────────────────────────────────────────────

/**
 * Once a day: saves yesterday's totals (no member IDs) and deletes detailed
 * records older than the retention period, plus members who left long ago.
 */
export function dailyMaintenance(ctx: Ctx, guildId: string): boolean {
  const s = getInsightsSettings(ctx, guildId);
  const zone = getConfig(ctx, guildId).timezone;
  const today = localDay(ctx, guildId, ctx.now());
  if (s.lastRollupDay === today) return false;
  tx(ctx, () => {
    // Totals for every finished day that still has detail and no total yet.
    const start = s.lastRollupDay ?? (s.trackingSince ? localDay(ctx, guildId, s.trackingSince) : today);
    for (let d = DateTime.fromISO(start, { zone }); d.toISODate()! < today; d = d.plus({ days: 1 })) {
      const from = d.toMillis();
      const to = d.plus({ days: 1 }).toMillis();
      const msg = ctx.db.prepare('SELECT COUNT(*) n, COUNT(DISTINCT author_id) p FROM ins_messages WHERE guild_id = ? AND created_at >= ? AND created_at < ?').get(guildId, from, to) as { n: number; p: number };
      const voice = ctx.db
        .prepare("SELECT COALESCE(SUM(minutes), 0) m, COUNT(DISTINCT NULLIF(user_id, '')) u FROM ins_voice WHERE guild_id = ? AND hour_start >= ? AND hour_start < ?")
        .get(guildId, from, to) as { m: number; u: number };
      const joins = (ctx.db.prepare('SELECT COUNT(*) n FROM ins_members WHERE guild_id = ? AND seen_join = 1 AND joined_at >= ? AND joined_at < ?').get(guildId, from, to) as { n: number }).n;
      const leaves = (ctx.db.prepare('SELECT COUNT(*) n FROM ins_members WHERE guild_id = ? AND left_at >= ? AND left_at < ?').get(guildId, from, to) as { n: number }).n;
      ctx.db
        .prepare(
          `INSERT INTO ins_daily (guild_id, day, messages, posters, voice_minutes, voice_members, joins, leaves) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (guild_id, day) DO UPDATE SET messages = excluded.messages, posters = excluded.posters, voice_minutes = excluded.voice_minutes,
             voice_members = excluded.voice_members, joins = excluded.joins, leaves = excluded.leaves`,
        )
        .run(guildId, d.toISODate(), msg.n, msg.p, voice.m, voice.u, joins, leaves);
    }
    const cutoff = ctx.now() - s.retentionDays * DAY;
    ctx.db.prepare('DELETE FROM ins_messages WHERE guild_id = ? AND created_at < ?').run(guildId, cutoff);
    ctx.db.prepare('DELETE FROM ins_voice WHERE guild_id = ? AND hour_start < ?').run(guildId, cutoff);
    ctx.db.prepare('DELETE FROM ins_reactions_given WHERE guild_id = ? AND day < ?').run(guildId, localDay(ctx, guildId, cutoff));
    ctx.db.prepare('DELETE FROM ins_members WHERE guild_id = ? AND left_at IS NOT NULL AND left_at < ?').run(guildId, cutoff);
    updateInsightsSettings(ctx, guildId, { lastRollupDay: today });
  });
  return true;
}
