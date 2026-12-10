import { DateTime } from 'luxon';
import { getConfig } from '../config.js';
import type { Ctx } from '../context.js';
import { DAY, FLAG } from './store.js';

// Reports built from what Insights recorded. Comparisons between kinds of
// posts only use posts at least a day old (so late replies are counted), and
// groups too small to trust are marked instead of ranked.

/** Groups with fewer posts than this are shown as "not enough data". */
export const MIN_SAMPLE = 10;
/** Posts younger than this are left out of engagement comparisons: their replies may still be coming. */
export const SETTLE_MS = DAY;

interface Row {
  message_id: string;
  channel_id: string;
  in_thread: number;
  author_id: string | null;
  is_staff: number;
  created_at: number;
  flags: number;
  length: number;
  reply_to: string | null;
  replies: number;
  reactions: number;
  first_reply_at: number | null;
}

function rows(ctx: Ctx, guildId: string, from: number, to: number, channelId?: string | null): Row[] {
  return (
    channelId
      ? ctx.db.prepare('SELECT * FROM ins_messages WHERE guild_id = ? AND created_at >= ? AND created_at < ? AND channel_id = ?').all(guildId, from, to, channelId)
      : ctx.db.prepare('SELECT * FROM ins_messages WHERE guild_id = ? AND created_at >= ? AND created_at < ?').all(guildId, from, to)
  ) as Row[];
}

/** A post that starts a conversation: not a reply and not inside a thread. */
const isTopLevel = (r: Row) => !r.in_thread && !(r.flags & FLAG.REPLY);
const engagement = (r: Row) => r.replies + r.reactions;

function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

const zoneOf = (ctx: Ctx, guildId: string) => getConfig(ctx, guildId).timezone;

export interface Period {
  from: number;
  to: number;
  days: number;
}

/** The last `days` days, up to and including this moment. */
export function period(ctx: Ctx, days: number): Period {
  const to = ctx.now() + 1;
  return { from: to - days * DAY, to, days };
}

const previous = (p: Period): Period => ({ from: p.from - (p.to - p.from), to: p.from, days: p.days });

// ── Overview ────────────────────────────────────────────────────────

export interface Totals {
  messages: number;
  /** Members who posted (opted-out members not counted by name). */
  posters: number;
  voiceMinutes: number;
  voiceMembers: number;
  /** Members active in either chat or voice. */
  activeMembers: number;
  joins: number;
  leaves: number;
  topLevelPosts: number;
  /** Share of settled top-level posts that got any reply or reaction. */
  responseRate: number | null;
  /** Median minutes until the first reply, for posts that got one. */
  medianFirstReplyMin: number | null;
  avgEngagement: number | null;
}

export function totals(ctx: Ctx, guildId: string, p: Period): Totals {
  const rs = rows(ctx, guildId, p.from, p.to);
  const voice = ctx.db
    .prepare("SELECT COALESCE(SUM(minutes), 0) m FROM ins_voice WHERE guild_id = ? AND hour_start >= ? AND hour_start < ?")
    .get(guildId, p.from, p.to) as { m: number };
  const voiceUsers = (ctx.db.prepare("SELECT DISTINCT user_id u FROM ins_voice WHERE guild_id = ? AND user_id != '' AND hour_start >= ? AND hour_start < ?").all(guildId, p.from, p.to) as { u: string }[]).map((r) => r.u);
  const posters = new Set(rs.map((r) => r.author_id).filter((a): a is string => !!a));
  const settled = rs.filter((r) => isTopLevel(r) && r.created_at <= ctx.now() - SETTLE_MS);
  const replied = settled.filter((r) => r.first_reply_at !== null);
  const count = (sql: string) => (ctx.db.prepare(sql).get(guildId, p.from, p.to) as { n: number }).n;
  return {
    messages: rs.length,
    posters: posters.size,
    voiceMinutes: voice.m,
    voiceMembers: voiceUsers.length,
    activeMembers: new Set([...posters, ...voiceUsers]).size,
    joins: count('SELECT COUNT(*) n FROM ins_members WHERE guild_id = ? AND seen_join = 1 AND joined_at >= ? AND joined_at < ?'),
    leaves: count('SELECT COUNT(*) n FROM ins_members WHERE guild_id = ? AND left_at >= ? AND left_at < ?'),
    topLevelPosts: rs.filter(isTopLevel).length,
    responseRate: settled.length ? settled.filter((r) => engagement(r) > 0).length / settled.length : null,
    medianFirstReplyMin: median(replied.map((r) => (r.first_reply_at! - r.created_at) / 60_000)),
    avgEngagement: settled.length ? settled.reduce((a, r) => a + engagement(r), 0) / settled.length : null,
  };
}

export interface Overview {
  now: Totals;
  before: Totals;
  /** Average daily, and over the last 7 and 30 days, of members active in chat or voice. */
  dau: number;
  wau: number;
  mau: number;
  topChannel: { channelId: string; messages: number } | null;
  peak: { weekday: number; hour: number } | null;
}

function activeBetween(ctx: Ctx, guildId: string, from: number, to: number): Set<string> {
  const a = ctx.db.prepare('SELECT DISTINCT author_id u FROM ins_messages WHERE guild_id = ? AND author_id IS NOT NULL AND created_at >= ? AND created_at < ?').all(guildId, from, to) as { u: string }[];
  const b = ctx.db.prepare("SELECT DISTINCT user_id u FROM ins_voice WHERE guild_id = ? AND user_id != '' AND hour_start >= ? AND hour_start < ?").all(guildId, from, to) as { u: string }[];
  return new Set([...a, ...b].map((r) => r.u));
}

export function overview(ctx: Ctx, guildId: string, days: number): Overview {
  const p = period(ctx, days);
  const now = ctx.now() + 1;
  let dauSum = 0;
  const span = Math.max(1, Math.min(days, 30));
  for (let k = 1; k <= span; k++) dauSum += activeBetween(ctx, guildId, now - k * DAY, now - (k - 1) * DAY).size;
  const ch = ctx.db
    .prepare('SELECT channel_id, COUNT(*) n FROM ins_messages WHERE guild_id = ? AND created_at >= ? GROUP BY channel_id ORDER BY n DESC LIMIT 1')
    .get(guildId, p.from) as { channel_id: string; n: number } | undefined;
  const heat = heatmap(ctx, guildId, days, 'messages');
  let peak: Overview['peak'] = null;
  let best = 0;
  heat.cells.forEach((row, wd) => row.forEach((v, h) => v > best && ((best = v), (peak = { weekday: wd + 1, hour: h }))));
  return {
    now: totals(ctx, guildId, p),
    before: totals(ctx, guildId, previous(p)),
    dau: dauSum / span,
    wau: activeBetween(ctx, guildId, now - 7 * DAY, now).size,
    mau: activeBetween(ctx, guildId, now - 30 * DAY, now).size,
    topChannel: ch ? { channelId: ch.channel_id, messages: ch.n } : null,
    peak,
  };
}

// ── Peak hours ──────────────────────────────────────────────────────

export type HeatMetric = 'messages' | 'members' | 'voice';

export interface Heatmap {
  metric: HeatMetric;
  /** [weekday 0 = Monday][hour 0–23]: the average per occurrence of that hour in the period. */
  cells: number[][];
  zone: string;
}

/** Activity by weekday and hour, in the server's timezone, averaged over how often each hour occurred. */
export function heatmap(ctx: Ctx, guildId: string, days: number, metric: HeatMetric): Heatmap {
  const zone = zoneOf(ctx, guildId);
  const p = period(ctx, days);
  const sums = Array.from({ length: 7 }, () => Array<number>(24).fill(0));
  const slot = (ms: number) => {
    const d = DateTime.fromMillis(ms, { zone });
    return [d.weekday - 1, d.hour] as const;
  };
  if (metric === 'voice') {
    for (const r of ctx.db.prepare('SELECT hour_start, SUM(minutes) m FROM ins_voice WHERE guild_id = ? AND hour_start >= ? GROUP BY hour_start').all(guildId, p.from) as { hour_start: number; m: number }[]) {
      const [w, h] = slot(r.hour_start);
      sums[w]![h]! += r.m;
    }
  } else {
    const seen = new Map<string, Set<string>>();
    for (const r of rows(ctx, guildId, p.from, p.to)) {
      const [w, h] = slot(r.created_at);
      if (metric === 'messages') sums[w]![h]! += 1;
      else if (r.author_id) {
        const key = `${Math.floor(r.created_at / 3_600_000)}`;
        const set = seen.get(key) ?? new Set();
        if (!set.has(r.author_id)) {
          set.add(r.author_id);
          sums[w]![h]! += 1;
        }
        seen.set(key, set);
      }
    }
  }
  // How many times each weekday/hour occurred in the period, so busy-but-rare slots aren't overcounted.
  const occ = Array.from({ length: 7 }, () => Array<number>(24).fill(0));
  for (let t = Math.ceil(p.from / 3_600_000) * 3_600_000; t < p.to; t += 3_600_000) {
    const [w, h] = slot(t);
    occ[w]![h]! += 1;
  }
  return { metric, zone, cells: sums.map((row, w) => row.map((v, h) => (occ[w]![h]! ? v / occ[w]![h]! : 0))) };
}

export interface PostTime {
  hour: number;
  posts: number;
  avgEngagement: number;
  responseRate: number;
}

/** The hours (server time) when new posts get the most replies and reactions, with enough posts to judge. */
export function bestPostingHours(ctx: Ctx, guildId: string, days: number): PostTime[] {
  const zone = zoneOf(ctx, guildId);
  const p = period(ctx, days);
  const by = new Map<number, Row[]>();
  for (const r of rows(ctx, guildId, p.from, ctx.now() - SETTLE_MS).filter(isTopLevel)) {
    const h = DateTime.fromMillis(r.created_at, { zone }).hour;
    by.set(h, [...(by.get(h) ?? []), r]);
  }
  return [...by]
    .filter(([, rs]) => rs.length >= MIN_SAMPLE)
    .map(([hour, rs]) => ({
      hour,
      posts: rs.length,
      avgEngagement: rs.reduce((a, r) => a + engagement(r), 0) / rs.length,
      responseRate: rs.filter((r) => engagement(r) > 0).length / rs.length,
    }))
    .sort((a, b) => b.avgEngagement - a.avgEngagement);
}

// ── Members ─────────────────────────────────────────────────────────

export const MEMBER_SORTS = ['messages', 'voice', 'reactions-received', 'replies-received', 'reactions-given'] as const;
export type MemberSort = (typeof MEMBER_SORTS)[number];

export interface MemberActivity {
  userId: string;
  messages: number;
  voiceMinutes: number;
  reactionsReceived: number;
  repliesReceived: number;
  reactionsGiven: number;
  /** Days with any activity in the period. */
  activeDays: number;
}

/** Per-member activity (opted-out members never appear). */
export function memberActivity(ctx: Ctx, guildId: string, days: number, sort: MemberSort): MemberActivity[] {
  const p = period(ctx, days);
  const zone = zoneOf(ctx, guildId);
  const out = new Map<string, MemberActivity & { days: Set<string> }>();
  const get = (u: string) => {
    let m = out.get(u);
    if (!m) out.set(u, (m = { userId: u, messages: 0, voiceMinutes: 0, reactionsReceived: 0, repliesReceived: 0, reactionsGiven: 0, activeDays: 0, days: new Set() }));
    return m;
  };
  const day = (ms: number) => DateTime.fromMillis(ms, { zone }).toISODate()!;
  for (const r of rows(ctx, guildId, p.from, p.to)) {
    if (!r.author_id) continue;
    const m = get(r.author_id);
    m.messages++;
    m.reactionsReceived += r.reactions;
    m.repliesReceived += r.replies;
    m.days.add(day(r.created_at));
  }
  for (const v of ctx.db.prepare("SELECT user_id, hour_start, minutes FROM ins_voice WHERE guild_id = ? AND user_id != '' AND hour_start >= ?").all(guildId, p.from) as { user_id: string; hour_start: number; minutes: number }[]) {
    const m = get(v.user_id);
    m.voiceMinutes += v.minutes;
    m.days.add(day(v.hour_start));
  }
  for (const g of ctx.db.prepare('SELECT user_id, SUM(count) c FROM ins_reactions_given WHERE guild_id = ? AND day >= ? GROUP BY user_id').all(guildId, day(p.from)) as { user_id: string; c: number }[]) {
    get(g.user_id).reactionsGiven += g.c;
  }
  const optedOut = new Set((ctx.db.prepare('SELECT user_id FROM ins_optout WHERE guild_id = ?').all(guildId) as { user_id: string }[]).map((r) => r.user_id));
  const key: Record<MemberSort, (m: MemberActivity) => number> = {
    messages: (m) => m.messages,
    voice: (m) => m.voiceMinutes,
    'reactions-received': (m) => m.reactionsReceived,
    'replies-received': (m) => m.repliesReceived,
    'reactions-given': (m) => m.reactionsGiven,
  };
  return [...out.values()]
    .filter((m) => !optedOut.has(m.userId))
    .map(({ days: d, ...m }) => ({ ...m, activeDays: d.size }))
    .filter((m) => key[sort](m) > 0)
    .sort((a, b) => key[sort](b) - key[sort](a) || a.userId.localeCompare(b.userId));
}

// ── Content ─────────────────────────────────────────────────────────

export interface ContentGroup {
  label: string;
  posts: number;
  avgReplies: number;
  avgReactions: number;
  /** Share that got any reply or reaction. */
  responseRate: number;
  medianFirstReplyMin: number | null;
  /** Fewer than MIN_SAMPLE posts: shown, but not ranked. */
  small: boolean;
}

/** The main kind of a post, for grouping. */
export function postKind(flags: number): string {
  if (flags & FLAG.POLL) return '📊 Polls';
  if (flags & FLAG.VIDEO) return '🎥 Videos';
  if (flags & FLAG.GIF) return '🎞️ GIFs';
  if (flags & FLAG.IMAGE) return '🖼️ Images';
  if (flags & FLAG.STICKER) return '🏷️ Stickers';
  if (flags & FLAG.LINK) return '🔗 Links';
  if (flags & FLAG.FILE) return '📎 Files';
  return '💬 Text only';
}

function group(label: string, rs: Row[]): ContentGroup {
  const replied = rs.filter((r) => r.first_reply_at !== null);
  return {
    label,
    posts: rs.length,
    avgReplies: rs.length ? rs.reduce((a, r) => a + r.replies, 0) / rs.length : 0,
    avgReactions: rs.length ? rs.reduce((a, r) => a + r.reactions, 0) / rs.length : 0,
    responseRate: rs.length ? rs.filter((r) => engagement(r) > 0).length / rs.length : 0,
    medianFirstReplyMin: median(replied.map((r) => (r.first_reply_at! - r.created_at) / 60_000)),
    small: rs.length < MIN_SAMPLE,
  };
}

const rank = (gs: ContentGroup[]) =>
  gs.filter((g) => g.posts > 0).sort((a, b) => Number(a.small) - Number(b.small) || b.avgReplies + b.avgReactions - (a.avgReplies + a.avgReactions));

export interface ContentReport {
  posts: number;
  byKind: ContentGroup[];
  /** Posts with and without a feature (a question, a mention, emoji, an @everyone ping). */
  byFeature: ContentGroup[];
  byLength: ContentGroup[];
  byAuthor: ContentGroup[];
}

/** Which kinds of new posts get the most replies and reactions (posts at least a day old). */
export function contentReport(ctx: Ctx, guildId: string, days: number, channelId?: string | null): ContentReport {
  const p = period(ctx, days);
  const rs = rows(ctx, guildId, p.from, ctx.now() - SETTLE_MS, channelId).filter(isTopLevel);
  const kinds = new Map<string, Row[]>();
  for (const r of rs) kinds.set(postKind(r.flags), [...(kinds.get(postKind(r.flags)) ?? []), r]);
  const feature = (label: string, f: (r: Row) => boolean) => [group(`${label}`, rs.filter(f)), group(`No ${label.replace(/^\S+ /, '').toLowerCase()}`, rs.filter((r) => !f(r)))];
  return {
    posts: rs.length,
    byKind: rank([...kinds].map(([k, g]) => group(k, g))),
    byFeature: [
      ...feature('❓ Asks a question', (r) => !!(r.flags & FLAG.QUESTION)),
      ...feature('🧵 Started a thread', (r) => !!(r.flags & FLAG.THREAD)),
      ...feature('📣 Pings @everyone/@here', (r) => !!(r.flags & FLAG.EVERYONE)),
      ...feature('👋 Mentions someone', (r) => !!(r.flags & FLAG.MENTION)),
      ...feature('😀 Uses emoji', (r) => !!(r.flags & FLAG.EMOJI)),
    ].filter((g) => g.posts > 0),
    byLength: rank([
      group('Short (under 40 characters)', rs.filter((r) => r.length < 40)),
      group('Medium (40–200)', rs.filter((r) => r.length >= 40 && r.length <= 200)),
      group('Long (over 200)', rs.filter((r) => r.length > 200)),
    ]),
    byAuthor: [group('🛡️ Staff posts', rs.filter((r) => r.is_staff)), group('🙂 Member posts', rs.filter((r) => !r.is_staff))].filter((g) => g.posts > 0),
  };
}

// ── Channels ────────────────────────────────────────────────────────

export interface ChannelStat {
  channelId: string;
  messages: number;
  previousMessages: number;
  posters: number;
  topLevelPosts: number;
  responseRate: number | null;
}

export function channelStats(ctx: Ctx, guildId: string, days: number): ChannelStat[] {
  const p = period(ctx, days);
  const prev = previous(p);
  const cur = rows(ctx, guildId, p.from, p.to);
  const before = new Map<string, number>();
  for (const r of rows(ctx, guildId, prev.from, prev.to)) before.set(r.channel_id, (before.get(r.channel_id) ?? 0) + 1);
  const by = new Map<string, Row[]>();
  for (const r of cur) by.set(r.channel_id, [...(by.get(r.channel_id) ?? []), r]);
  for (const id of before.keys()) if (!by.has(id)) by.set(id, []);
  return [...by]
    .map(([channelId, rs]) => {
      const settled = rs.filter((r) => isTopLevel(r) && r.created_at <= ctx.now() - SETTLE_MS);
      return {
        channelId,
        messages: rs.length,
        previousMessages: before.get(channelId) ?? 0,
        posters: new Set(rs.map((r) => r.author_id).filter(Boolean)).size,
        topLevelPosts: rs.filter(isTopLevel).length,
        responseRate: settled.length >= MIN_SAMPLE ? settled.filter((r) => engagement(r) > 0).length / settled.length : null,
      };
    })
    .sort((a, b) => b.messages - a.messages);
}

// ── Growth ──────────────────────────────────────────────────────────

export interface Growth {
  joins: number;
  leaves: number;
  /** Of members who joined at least 7 days ago in the period: share who posted within their first 7 days. */
  activation: { eligible: number; rate: number | null };
  /** Of members who joined at least 30 days ago in the period: share still in the server 30 days later. */
  retention30: { eligible: number; rate: number | null };
  /** Joins per invite code (null: unknown, e.g. joined while the bot was offline). */
  invites: { code: string | null; joins: number; stayed: number }[];
  /** Total members joined before recording began aren't counted as joins. */
  daily: { day: string; joins: number; leaves: number }[];
}

export function growth(ctx: Ctx, guildId: string, days: number): Growth {
  const p = period(ctx, days);
  const now = ctx.now();
  const joined = ctx.db
    .prepare('SELECT user_id, joined_at, left_at, invite_code, first_message_at FROM ins_members WHERE guild_id = ? AND seen_join = 1 AND joined_at >= ? AND joined_at < ?')
    .all(guildId, p.from, p.to) as { user_id: string; joined_at: number; left_at: number | null; invite_code: string | null; first_message_at: number | null }[];
  const leaves = (ctx.db.prepare('SELECT COUNT(*) n FROM ins_members WHERE guild_id = ? AND left_at >= ? AND left_at < ?').get(guildId, p.from, p.to) as { n: number }).n;
  const act = joined.filter((m) => m.joined_at <= now - 7 * DAY);
  const ret = joined.filter((m) => m.joined_at <= now - 30 * DAY);
  const invites = new Map<string | null, { joins: number; stayed: number }>();
  for (const m of joined) {
    const v = invites.get(m.invite_code) ?? { joins: 0, stayed: 0 };
    v.joins++;
    if (m.left_at === null) v.stayed++;
    invites.set(m.invite_code, v);
  }
  const zone = zoneOf(ctx, guildId);
  const daily = new Map<string, { joins: number; leaves: number }>();
  for (let t = p.from; t < p.to; t += DAY) daily.set(DateTime.fromMillis(t, { zone }).toISODate()!, { joins: 0, leaves: 0 });
  for (const m of joined) {
    const d = daily.get(DateTime.fromMillis(m.joined_at, { zone }).toISODate()!);
    if (d) d.joins++;
  }
  for (const r of ctx.db.prepare('SELECT left_at FROM ins_members WHERE guild_id = ? AND left_at >= ? AND left_at < ?').all(guildId, p.from, p.to) as { left_at: number }[]) {
    const d = daily.get(DateTime.fromMillis(r.left_at, { zone }).toISODate()!);
    if (d) d.leaves++;
  }
  return {
    joins: joined.length,
    leaves,
    activation: { eligible: act.length, rate: act.length ? act.filter((m) => m.first_message_at !== null && m.first_message_at <= m.joined_at + 7 * DAY).length / act.length : null },
    retention30: { eligible: ret.length, rate: ret.length ? ret.filter((m) => m.left_at === null || m.left_at > m.joined_at + 30 * DAY).length / ret.length : null },
    invites: [...invites].map(([code, v]) => ({ code, ...v })).sort((a, b) => b.joins - a.joins),
    daily: [...daily].map(([day, v]) => ({ day, ...v })),
  };
}

// ── Long-term trend (daily totals, kept beyond the retention period) ─

export function dailyTotals(ctx: Ctx, guildId: string, sinceDay: string) {
  return ctx.db.prepare('SELECT * FROM ins_daily WHERE guild_id = ? AND day >= ? ORDER BY day').all(guildId, sinceDay) as {
    day: string;
    messages: number;
    posters: number;
    voice_minutes: number;
    voice_members: number;
    joins: number;
    leaves: number;
  }[];
}

// ── Games ───────────────────────────────────────────────────────────

export interface GameStats {
  townlePlayers: number;
  townleRuns: number;
  snowballThrowers: number;
  snowballThrows: number;
  halloweenWinners: number;
  halloweenWins: number;
  adventOpeners: number;
  adventOpens: number;
}

export function gameStats(ctx: Ctx, guildId: string, days: number): GameStats {
  const p = period(ctx, days);
  const q = (sql: string) => ctx.db.prepare(sql).get(guildId, p.from) as { a: number; b: number };
  const t = q('SELECT COUNT(DISTINCT user_id) a, COUNT(*) b FROM townle_runs WHERE guild_id = ? AND started_at >= ?');
  const s = q('SELECT COUNT(DISTINCT thrower_id) a, COUNT(*) b FROM snowball_throws WHERE guild_id = ? AND created_at >= ?');
  const h = q("SELECT COUNT(DISTINCT winner_id) a, COUNT(winner_id) b FROM hw_encounters WHERE guild_id = ? AND opened_at >= ? AND winner_id IS NOT NULL");
  const a = q('SELECT COUNT(DISTINCT user_id) a, COUNT(*) b FROM advent_claims WHERE guild_id = ? AND claimed_at >= ?');
  return { townlePlayers: t.a, townleRuns: t.b, snowballThrowers: s.a, snowballThrows: s.b, halloweenWinners: h.a, halloweenWins: h.b, adventOpeners: a.a, adventOpens: a.b };
}
