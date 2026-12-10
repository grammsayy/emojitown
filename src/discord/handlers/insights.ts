import { AttachmentBuilder, ButtonStyle, ChannelType, PermissionFlagsBits, type EmbedBuilder, type Guild, type GuildBasedChannel, type GuildMember, type Message } from 'discord.js';
import { DateTime } from 'luxon';
import { audit } from '../../domain/audit.js';
import { getConfig } from '../../domain/config.js';
import { UserError } from '../../domain/errors.js';
import {
  bestPostingHours,
  channelStats,
  contentReport,
  gameStats,
  growth,
  heatmap,
  memberActivity,
  MEMBER_SORTS,
  MIN_SAMPLE,
  overview,
  type ContentGroup,
  type HeatMetric,
  type MemberSort,
  type Totals,
} from '../../domain/insights/analyze.js';
import {
  dailyMaintenance,
  DAY,
  deleteMemberData,
  FLAG,
  getInsightsSettings,
  memberDataSummary,
  optIn,
  optOut,
  recordDelete,
  recordJoin,
  recordLeave,
  recordMessage,
  recordReaction,
  recordThreadStart,
  recordVoice,
  recountReplies,
  seedMember,
  setReactionCount,
  updateInsightsSettings,
} from '../../domain/insights/store.js';
import { paginate } from '../../domain/ranking.js';
import { askConfirm, reply, type ChatInput, type HandlerSet } from '../interaction.js';
import type { Panel } from '../panels.js';
import { fetchTextChannel, isModerator, memberName, postToLogs, type Bot } from '../runtime.js';
import { button, cid, COLORS, embed, field, row, truncate } from '../ui.js';
import { hasGif } from './xp.js';

// Insights: analytics for staff (/insights) and data controls for members
// (/mydata). Everything is recorded live from Discord events; no message
// text is stored. See PRIVACY.md.

const n = (v: number) => Math.round(v).toLocaleString('en-US');
const pct = (v: number | null) => (v === null ? '—' : `${Math.round(v * 100)}%`);
const dec = (v: number) => (v >= 10 ? v.toFixed(0) : v.toFixed(1));
const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const hourLabel = (h: number) => `${String(h).padStart(2, '0')}:00`;

function change(now: number, before: number): string {
  if (!before) return now ? ' (new)' : '';
  const d = Math.round(((now - before) / before) * 100);
  return d === 0 ? ' (±0%)' : ` (${d > 0 ? '▲' : '▼'}${Math.abs(d)}%)`;
}

function minutes(m: number | null): string {
  if (m === null) return '—';
  if (m < 1) return 'under a minute';
  if (m < 90) return `${Math.round(m)} min`;
  return `${(m / 60).toFixed(1)} h`;
}

// ── Recording ───────────────────────────────────────────────────────

/** Whether a channel is recorded: Insights on, not excluded, and (when "public only") visible to everyone. */
function tracked(bot: Bot, guild: Guild, channel: GuildBasedChannel | null): boolean {
  if (!channel) return false;
  const s = getInsightsSettings(bot.ctx, guild.id);
  if (!s.enabled) return false;
  const parent = channel.isThread() ? channel.parent : channel;
  if (!parent || s.excludedChannels.includes(parent.id) || (parent.parentId && s.excludedChannels.includes(parent.parentId))) return false;
  if (!s.publicOnly) return true;
  if (channel.type === ChannelType.PrivateThread) return false;
  const everyone = guild.roles.everyone;
  return 'permissionsFor' in parent ? !!parent.permissionsFor(everyone)?.has(PermissionFlagsBits.ViewChannel) : false;
}

const LINK = /https?:\/\/\S+/i;
const EMOJI = /<a?:\w+:\d+>|\p{Extended_Pictographic}/u;

/** What a message contains, as flags. */
export function messageFlags(m: Pick<Message, 'content' | 'attachments' | 'embeds' | 'stickers' | 'poll' | 'mentions'>): number {
  let f = 0;
  const files = [...(m.attachments?.values() ?? [])];
  if (files.some((a) => a.contentType?.startsWith('image/') && a.contentType !== 'image/gif')) f |= FLAG.IMAGE;
  if (files.some((a) => a.contentType?.startsWith('video/'))) f |= FLAG.VIDEO;
  if (files.some((a) => !a.contentType || (!a.contentType.startsWith('image/') && !a.contentType.startsWith('video/')))) f |= FLAG.FILE;
  if (hasGif(m)) f |= FLAG.GIF;
  else if (LINK.test(m.content ?? '')) f |= FLAG.LINK;
  if (m.stickers?.size) f |= FLAG.STICKER;
  if (m.poll) f |= FLAG.POLL;
  const text = m.content ?? '';
  if (/\?\s*($|\n)|\?["')\s]/.test(text) || text.trim().endsWith('?')) f |= FLAG.QUESTION;
  if (m.mentions?.users?.size || m.mentions?.roles?.size) f |= FLAG.MENTION;
  if (m.mentions?.everyone) f |= FLAG.EVERYONE;
  if (EMOJI.test(text)) f |= FLAG.EMOJI;
  return f;
}

export function onInsightsMessage(bot: Bot, m: Message<true>): void {
  if (!tracked(bot, m.guild, m.channel)) return;
  ingest(bot, m);
}

function ingest(bot: Bot, m: Message<true>): void {
  const inThread = m.channel.isThread();
  recordMessage(bot.ctx, {
    guildId: m.guildId,
    messageId: m.id,
    channelId: inThread ? (m.channel.parentId ?? m.channelId) : m.channelId,
    inThread,
    authorId: m.author.id,
    isStaff: !!m.member && isModerator(bot, m.member),
    createdAt: m.createdTimestamp,
    flags: messageFlags(m),
    length: (m.content ?? '').length,
    replyTo: m.reference?.messageId && m.reference.guildId === m.guildId ? m.reference.messageId : null,
    threadStarter: inThread ? m.channelId : null,
  });
}

export function onInsightsReaction(bot: Bot, guildId: string, messageId: string, userId: string, delta: 1 | -1): void {
  if (!getInsightsSettings(bot.ctx, guildId).enabled) return;
  recordReaction(bot.ctx, guildId, messageId, userId, delta);
}

export function onInsightsDelete(bot: Bot, guildId: string, messageId: string): void {
  recordDelete(bot.ctx, guildId, messageId);
}

export function onInsightsThread(bot: Bot, guildId: string, threadId: string): void {
  recordThreadStart(bot.ctx, guildId, threadId);
}

// Invites: remembered per server so a join can be matched to the invite whose use count went up.
const inviteUses = new Map<string, Map<string, number>>();

export async function cacheInvites(guild: Guild): Promise<void> {
  try {
    const list = await guild.invites.fetch();
    const map = new Map<string, number>([...list.values()].map((i) => [i.code, i.uses ?? 0]));
    if (guild.vanityURLCode) map.set(guild.vanityURLCode, (await guild.fetchVanityData().catch(() => null))?.uses ?? 0);
    inviteUses.set(guild.id, map);
  } catch {
    // Without Manage Server the bot can't see invites; joins are recorded without one.
  }
}

async function findInvite(guild: Guild): Promise<string | null> {
  const before = inviteUses.get(guild.id);
  await cacheInvites(guild);
  const after = inviteUses.get(guild.id);
  if (!before || !after) return null;
  const used = [...after].filter(([code, uses]) => uses > (before.get(code) ?? 0));
  return used.length === 1 ? used[0]![0] : null;
}

export async function onInsightsJoin(bot: Bot, member: GuildMember): Promise<void> {
  if (!getInsightsSettings(bot.ctx, member.guild.id).enabled || member.user.bot) return;
  recordJoin(bot.ctx, member.guild.id, member.id, member.joinedTimestamp ?? bot.ctx.now(), await findInvite(member.guild));
}

export function onInsightsLeave(bot: Bot, guildId: string, userId: string): void {
  if (!getInsightsSettings(bot.ctx, guildId).enabled) return;
  recordLeave(bot.ctx, guildId, userId, bot.ctx.now());
}

const lastVoice = new Map<string, number>();
const seeded = new Set<string>();

/** Once a minute: voice time. Once a day: totals and clean-up. Once a week: the report. */
export async function tickInsights(bot: Bot, guild: Guild): Promise<void> {
  const s = getInsightsSettings(bot.ctx, guild.id);
  if (!s.enabled) return;
  const now = bot.ctx.now();
  const last = lastVoice.get(guild.id);
  if (last === undefined) lastVoice.set(guild.id, now);
  else {
    const mins = Math.min(5, Math.floor((now - last) / 60_000));
    if (mins >= 1) {
      lastVoice.set(guild.id, last + mins * 60_000);
      for (const v of guild.voiceStates?.cache.values() ?? []) {
        if (!v.channelId || !v.member || v.member.user.bot || v.channelId === guild.afkChannelId) continue;
        if (!tracked(bot, guild, v.channel ?? null)) continue;
        recordVoice(bot.ctx, guild.id, v.id, v.channelId, now, mins);
      }
    }
  }
  if (!seeded.has(guild.id) && guild.members.cache.size > 1) {
    seeded.add(guild.id);
    for (const m of guild.members.cache.values()) if (!m.user?.bot) seedMember(bot.ctx, guild.id, m.id, m.joinedTimestamp ?? null);
    if (!inviteUses.has(guild.id)) await cacheInvites(guild);
  }
  dailyMaintenance(bot.ctx, guild.id);
  await weeklyReport(bot, guild);
}

async function weeklyReport(bot: Bot, guild: Guild, force = false): Promise<boolean> {
  const s = getInsightsSettings(bot.ctx, guild.id);
  if (!s.reportChannelId) return false;
  const local = DateTime.fromMillis(bot.ctx.now(), { zone: getConfig(bot.ctx, guild.id).timezone });
  const week = local.toFormat("kkkk-'W'WW");
  if (!force && (local.weekday !== s.reportWeekday || local.hour < 9 || s.lastReportWeek === week)) return false;
  const channel = await fetchTextChannel(guild, s.reportChannelId);
  if (!channel) return false;
  updateInsightsSettings(bot.ctx, guild.id, { lastReportWeek: week });
  const files = heatmapFile(heatmap(bot.ctx, guild.id, 7, 'messages'));
  await channel.send({ content: '📊 **Weekly Insights report** (last 7 days)', embeds: [overviewEmbed(bot, guild, 7), tipsEmbed(bot, guild, 30)], files, allowedMentions: { parse: [] } });
  return true;
}

// ── Importing earlier messages ──────────────────────────────────────

/** Days an import reaches back: 30, or less if detail isn't kept that long. */
export const BACKFILL_DAYS = 30;

type HistoryChannel = GuildBasedChannel & {
  messages: { fetch(o: { limit: number; before?: string }): Promise<Map<string, Message<true>>> };
};

/** Channels and threads an import reads: recorded ones the bot can read history in. */
async function historyChannels(bot: Bot, guild: Guild, since: number): Promise<{ channels: HistoryChannel[]; threads: HistoryChannel[] }> {
  const me = guild.members.me;
  const readable = (c: GuildBasedChannel) =>
    'messages' in c && (!me || !('permissionsFor' in c) || !!c.permissionsFor(me)?.has(PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ReadMessageHistory)) && tracked(bot, guild, c);
  const channels = [...guild.channels.cache.values()].filter((c) => !c.isThread() && readable(c)) as HistoryChannel[];
  const threads = new Map<string, HistoryChannel>();
  const active = await Promise.resolve()
    .then(() => guild.channels.fetchActiveThreads())
    .catch(() => null);
  for (const t of active?.threads.values() ?? []) if (readable(t)) threads.set(t.id, t as unknown as HistoryChannel);
  // Archived public threads of each text, announcement and forum channel, newest first, until older than the window.
  for (const c of guild.channels.cache.values()) {
    if (c.isThread() || !('threads' in c) || !tracked(bot, guild, c)) continue;
    let before: string | undefined;
    for (let page = 0; page < 20; page++) {
      const res = await (c.threads as unknown as { fetchArchived(o: { type: 'public'; limit: number; before?: string }): Promise<{ threads: Map<string, GuildBasedChannel & { archiveTimestamp: number | null }>; hasMore: boolean }> })
        .fetchArchived({ type: 'public', limit: 100, before })
        .catch(() => null);
      if (!res) break;
      const list = [...res.threads.values()];
      for (const t of list) if ((t.archiveTimestamp ?? 0) >= since && readable(t)) threads.set(t.id, t as unknown as HistoryChannel);
      if (!res.hasMore || !list.length || (list.at(-1)!.archiveTimestamp ?? 0) < since) break;
      before = list.at(-1)!.id;
    }
  }
  return { channels, threads: [...threads.values()] };
}

/** Every message in a channel since a time (oldest first). */
async function history(c: HistoryChannel, since: number): Promise<Message<true>[]> {
  const out: Message<true>[] = [];
  let before: string | undefined;
  for (;;) {
    const batch = [...(await c.messages.fetch({ limit: 100, before }).catch(() => new Map<string, Message<true>>())).values()];
    if (!batch.length) break;
    for (const m of batch) if (m.createdTimestamp >= since) out.push(m);
    const oldest = batch.reduce((a, b) => (a.createdTimestamp < b.createdTimestamp ? a : b));
    if (batch.length < 100 || oldest.createdTimestamp < since) break;
    before = oldest.id;
  }
  return out.sort((a, b) => a.createdTimestamp - b.createdTimestamp);
}

function reactionTotal(m: Message<true>): number {
  // Every reaction on the message, minus the bot's own. (Who reacted isn't fetched: that would take a request per emoji.)
  return [...(m.reactions?.cache.values() ?? [])].reduce((a, r) => a + (r.count ?? 0) - (r.me ? 1 : 0), 0);
}

const backfilling = new Set<string>();

/**
 * Imports the last 30 days of messages from the channels Insights records:
 * the same details live recording keeps (never the text), opted-out members
 * without their name. Safe to run alongside live recording; anything already
 * recorded is skipped. Reports to the staff log.
 */
export async function backfillInsights(bot: Bot, guild: Guild, actorId: string): Promise<{ messages: number; channels: number; threads: number }> {
  if (backfilling.has(guild.id)) throw new UserError('An import is already running.');
  backfilling.add(guild.id);
  const s = getInsightsSettings(bot.ctx, guild.id);
  const since = bot.ctx.now() - Math.min(BACKFILL_DAYS, s.retentionDays) * DAY;
  updateInsightsSettings(bot.ctx, guild.id, { backfill: { status: 'running', at: bot.ctx.now(), since } });
  try {
    const { channels, threads } = await historyChannels(bot, guild, since);
    let count = 0;
    // Channels first, then threads, each oldest first, so a reply's original is there before it.
    for (const group of [channels, threads]) {
      const all: Message<true>[] = [];
      for (const c of group) all.push(...(await history(c, since)));
      all.sort((a, b) => a.createdTimestamp - b.createdTimestamp);
      for (const m of all) {
        if (m.author?.bot || m.webhookId || m.system) continue;
        ingest(bot, m);
        setReactionCount(bot.ctx, guild.id, m.id, reactionTotal(m));
        count++;
      }
    }
    recountReplies(bot.ctx, guild.id, since);
    const cur = getInsightsSettings(bot.ctx, guild.id);
    updateInsightsSettings(bot.ctx, guild.id, {
      backfill: { status: 'done', at: bot.ctx.now(), messages: count, since },
      trackingSince: Math.min(cur.trackingSince ?? bot.ctx.now(), since),
    });
    audit(bot.ctx, { guildId: guild.id, actorId, action: 'insights.import', after: { messages: count, channels: channels.length, threads: threads.length, days: Math.round((bot.ctx.now() - since) / DAY) } });
    return { messages: count, channels: channels.length, threads: threads.length };
  } catch (err) {
    updateInsightsSettings(bot.ctx, guild.id, { backfill: null });
    throw err;
  } finally {
    backfilling.delete(guild.id);
  }
}

// ── Reports ─────────────────────────────────────────────────────────

function dataNote(bot: Bot, guildId: string, days: number): string {
  const since = getInsightsSettings(bot.ctx, guildId).trackingSince;
  if (!since) return 'No data yet: Insights starts counting from now.';
  const have = (bot.ctx.now() - since) / DAY;
  return have < days
    ? `⚠️ Only ${have < 1 ? 'less than a day' : `${Math.floor(have)} day${Math.floor(have) === 1 ? '' : 's'}`} of data so far (since <t:${Math.floor(since / 1000)}:d>), so this covers less than ${days} days.`
    : `Data since <t:${Math.floor(since / 1000)}:d>.`;
}

function totalsLines(t: Totals, b: Totals): string[] {
  return [
    `💬 **${n(t.messages)}** messages${change(t.messages, b.messages)}`,
    `🙋 **${n(t.activeMembers)}** active members${change(t.activeMembers, b.activeMembers)} · ${n(t.posters)} chatted · ${n(t.voiceMembers)} in voice`,
    `🎙️ **${n(t.voiceMinutes / 60)}** voice hours${change(t.voiceMinutes, b.voiceMinutes)}`,
    `👋 **${n(t.joins)}** joined · **${n(t.leaves)}** left · net ${t.joins - t.leaves >= 0 ? '+' : ''}${t.joins - t.leaves}`,
    `📣 **${pct(t.responseRate)}** of new posts got a reply or reaction · first reply after ${minutes(t.medianFirstReplyMin)} (median)`,
  ];
}

function overviewEmbed(bot: Bot, guild: Guild, days: number): EmbedBuilder {
  const o = overview(bot.ctx, guild.id, days);
  const e = embed(COLORS.brand, `📊 Insights · last ${days} days`, `${totalsLines(o.now, o.before).join('\n')}\n-# ▲▼ compared with the ${days} days before.`);
  e.addFields(
    field('Active members', `**${dec(o.dau)}** a day on average · **${n(o.wau)}** this week · **${n(o.mau)}** this month${o.mau ? ` · stickiness ${pct(o.dau / o.mau)}` : ''}`),
    field('Busiest', [o.peak ? `${WEEKDAYS[o.peak.weekday - 1]} around ${hourLabel(o.peak.hour)} (${getConfig(bot.ctx, guild.id).timezone})` : '—', o.topChannel ? `<#${o.topChannel.channelId}> (${n(o.topChannel.messages)} messages)` : ''].filter(Boolean).join('\n')),
  );
  return e.setFooter({ text: `${dataNote(bot, guild.id, days).replace(/<t:(\d+):d>/g, (_, s) => new Date(Number(s) * 1000).toISOString().slice(0, 10))} Members who opted out count in totals only.` });
}

/** Plain-language suggestions drawn from the data, each with the numbers behind it. */
function tipsEmbed(bot: Bot, guild: Guild, days: number): EmbedBuilder {
  const tips: string[] = [];
  const hours = bestPostingHours(bot.ctx, guild.id, days);
  if (hours.length >= 2) {
    const best = hours.slice(0, 2).map((h) => hourLabel(h.hour)).join(' or ');
    tips.push(`⏰ **Post announcements around ${best}.** New posts then get ${dec(hours[0]!.avgEngagement)} replies and reactions on average, vs ${dec(hours.at(-1)!.avgEngagement)} at ${hourLabel(hours.at(-1)!.hour)}.`);
  }
  const c = contentReport(bot.ctx, guild.id, days);
  const ranked = c.byKind.filter((g) => !g.small);
  if (ranked.length >= 2) {
    const top = ranked[0]!;
    const text = ranked.find((g) => g.label.includes('Text only'));
    tips.push(`🖼️ **${top.label} spark the most engagement:** ${dec(top.avgReplies + top.avgReactions)} per post${text && text !== top ? ` vs ${dec(text.avgReplies + text.avgReactions)} for text only` : ''}.`);
  }
  const q = c.byFeature.filter((g) => !g.small);
  const ask = q.find((g) => g.label.includes('question'));
  const noAsk = q.find((g) => g.label === 'No asks a question');
  if (ask && noAsk && ask.avgReplies > noAsk.avgReplies * 1.2) tips.push(`❓ **Ask questions.** Posts with a question get ${dec(ask.avgReplies)} replies on average vs ${dec(noAsk.avgReplies)} without.`);
  const g = growth(bot.ctx, guild.id, days);
  if (g.activation.rate !== null && g.activation.eligible >= MIN_SAMPLE && g.activation.rate < 0.5) {
    tips.push(`👋 **Welcome newcomers.** Only ${pct(g.activation.rate)} of new members said anything in their first week. A greeter or a "say hi" prompt can help.`);
  }
  const quiet = channelStats(bot.ctx, guild.id, days).filter((ch) => ch.messages === 0 && ch.previousMessages > 0);
  if (quiet.length) tips.push(`🌙 **Quiet channels:** ${quiet.slice(0, 5).map((ch) => `<#${ch.channelId}>`).join(', ')} had no messages lately. Revive or archive them.`);
  if (!tips.length) tips.push(`Not enough data for suggestions yet. They appear once there are at least ${MIN_SAMPLE} posts in a group to compare (posts count after they are a day old).`);
  return embed(COLORS.staff, `💡 What the data suggests (last ${days} days)`, tips.join('\n\n'));
}

function heatmapFile(h: ReturnType<typeof heatmap>): AttachmentBuilder[] {
  // Loaded lazily so the bot runs even if the image library is missing.
  try {
    return [new AttachmentBuilder(renderHeatmapSync(h), { name: 'peak-hours.png' })];
  } catch (err) {
    console.warn('insights chart failed', err);
    return [];
  }
}

let renderHeatmapSync: (h: ReturnType<typeof heatmap>) => Buffer = () => {
  throw new Error('chart not loaded');
};
void import('../insightsChart.js')
  .then((m) => (renderHeatmapSync = m.renderHeatmap))
  .catch(() => undefined);

/** A text heatmap for when images aren't available (and for quick reading). */
function topSlots(h: ReturnType<typeof heatmap>, count = 5): string {
  const all = h.cells.flatMap((row, d) => row.map((v, hr) => ({ d, hr, v }))).filter((x) => x.v > 0);
  return all
    .sort((a, b) => b.v - a.v)
    .slice(0, count)
    .map((x, k) => `${k + 1}. ${WEEKDAYS[x.d]} ${hourLabel(x.hr)} · ${dec(x.v)} ${h.metric === 'voice' ? 'voice min' : h.metric === 'members' ? 'members' : 'messages'} on average`)
    .join('\n');
}

function groupLine(g: ContentGroup): string {
  const base = `**${g.label}** · ${n(g.posts)} post${g.posts === 1 ? '' : 's'}`;
  if (g.small) return `${base} · _not enough to compare_`;
  return `${base} · ${dec(g.avgReplies)} replies · ${dec(g.avgReactions)} reactions · ${pct(g.responseRate)} answered · first reply ${minutes(g.medianFirstReplyMin)}`;
}

const PAGE = 15;

function membersView(bot: Bot, guildId: string, days: number, sort: MemberSort, page: number) {
  const all = memberActivity(bot.ctx, guildId, days, sort);
  const pg = paginate(all, page, PAGE);
  const lines = pg.items.map(
    (m, k) =>
      `**${(pg.page - 1) * PAGE + k + 1}.** ${memberName(bot, guildId, m.userId)} · ${n(m.messages)} msgs · ${n(m.voiceMinutes / 60)}h voice · ${n(m.reactionsReceived)} reactions got · ${n(m.repliesReceived)} replies got · ${n(m.reactionsGiven)} reactions given · ${m.activeDays} active day${m.activeDays === 1 ? '' : 's'}`,
  );
  const e = embed(COLORS.staff, `🙋 Most active members · ${days} days · by ${sort.replace('-', ' ')}`, lines.join('\n') || 'No activity recorded yet.').setFooter({
    text: `${all.length} active members. Members who opted out (/mydata) are not listed. Staff only.`,
  });
  const components =
    pg.pages > 1
      ? [
          row(
            button(cid('insm', days, sort, pg.page - 1, 'p'), 'Previous', ButtonStyle.Secondary, '◀️', pg.page <= 1),
            button(cid('noop', 'insm'), `Page ${pg.page} of ${pg.pages}`, ButtonStyle.Secondary, undefined, true),
            button(cid('insm', days, sort, pg.page + 1, 'n'), 'Next', ButtonStyle.Secondary, '▶️', pg.page >= pg.pages),
          ),
        ]
      : [];
  return { embeds: [e], components };
}

const days = (i: ChatInput) => i.options.getInteger('days') ?? 30;

// ── Staff menu: /insights settings ──────────────────────────────────

export const insightsPanel: Panel = {
  name: 'insights',
  intro: (bot, guild) => {
    const s = getInsightsSettings(bot.ctx, guild.id);
    return embed(COLORS.staff, '📊 Insights settings', s.enabled ? '▶️ Recording' : '⏸️ Off: nothing is recorded').addFields(
      field('Weekly report', s.reportChannelId ? `<#${s.reportChannelId}>, ${WEEKDAYS[s.reportWeekday - 1]}s at 09:00` : 'off', true),
      field('Channels', `${s.publicOnly ? 'Public channels only' : 'All channels the bot can see'}${s.excludedChannels.length ? `, except ${s.excludedChannels.map((c) => `<#${c}>`).join(' ')}` : ''}`, true),
      field('Detail kept for', `${s.retentionDays} days (daily totals after that)`, true),
      field('Recording since', s.trackingSince ? `<t:${Math.floor(s.trackingSince / 1000)}:D>` : 'not yet', true),
      field('Earlier messages', s.backfill?.status === 'done' ? `Imported (${n(s.backfill.messages ?? 0)} messages)` : s.backfill?.status === 'running' ? 'Importing now…' : 'Not imported: **Import the last 30 days**', true),
    );
  },
  actions: [
    {
      id: 'settings',
      label: 'Settings',
      description: 'On or off, the weekly report, public channels only, how long detail is kept',
      emoji: '⚙️',
      level: 'admin',
      fields: (bot, guild) => {
        const s = getInsightsSettings(bot.ctx, guild.id);
        return [
          { kind: 'select', id: 'enabled', label: 'Record activity?', required: true, options: [{ label: 'On', value: 'yes', default: s.enabled }, { label: 'Off', value: 'no', default: !s.enabled }] as never },
          { kind: 'channel', id: 'report', label: 'Weekly report channel (optional)', description: 'A staff channel. Empty: no weekly report', types: [ChannelType.GuildText], value: s.reportChannelId ? [s.reportChannelId] : [] },
          { kind: 'select', id: 'weekday', label: 'Report day (09:00 server time)', required: true, options: WEEKDAYS.map((d, k) => ({ label: d, value: String(k + 1), default: s.reportWeekday === k + 1 })) as never },
          {
            kind: 'select',
            id: 'public',
            label: 'Which channels',
            required: true,
            options: [
              { label: 'Only channels everyone can see (recommended)', value: 'yes', default: s.publicOnly },
              { label: 'Every channel the bot can see', value: 'no', default: !s.publicOnly },
            ] as never,
          },
          { kind: 'number', id: 'retention', label: 'Days to keep detail (7–365)', description: 'After this only daily totals without names are kept', value: s.retentionDays, min: 7, max: 365, required: true },
        ];
      },
      run: async (bot, i) => {
        const report = i.options.getChannel('report') as { id: string } | null;
        updateInsightsSettings(
          bot.ctx,
          i.guildId,
          {
            enabled: !!i.options.getBoolean('enabled', true),
            reportChannelId: report?.id ?? null,
            reportWeekday: Number(i.options.getString('weekday', true)),
            publicOnly: !!i.options.getBoolean('public', true),
            retentionDays: i.options.getInteger('retention', true)!,
          },
          i.user.id,
        );
        await reply(i, { embeds: [(await insightsPanel.intro(bot, i.guild, i.member)).setTitle('📊 Insights saved')] });
      },
    },
    {
      id: 'exclude',
      label: 'Leave out channels',
      description: 'Channels (or whole categories) that are never recorded',
      emoji: '🙈',
      level: 'admin',
      fields: (bot, guild) => [
        { kind: 'channel', id: 'channels', label: 'Never record', multi: true, types: [ChannelType.GuildText, ChannelType.GuildVoice, ChannelType.GuildForum, ChannelType.GuildAnnouncement, ChannelType.GuildCategory], value: getInsightsSettings(bot.ctx, guild.id).excludedChannels },
      ],
      run: async (bot, i) => {
        const ids = (i.options as unknown as { getIds(n: string): string[] | null }).getIds('channels') ?? [];
        updateInsightsSettings(bot.ctx, i.guildId, { excludedChannels: ids }, i.user.id);
        await reply(i, ids.length ? `🙈 Not recorded from now on: ${ids.map((c) => `<#${c}>`).join(' ')}` : 'Every channel is recorded again (within the channel setting).');
      },
    },
    {
      id: 'import',
      label: 'Import the last 30 days',
      description: 'One time: fill the reports from earlier messages. Shows what it will read first',
      emoji: '⏪',
      level: 'admin',
      run: async (bot, i) => {
        const s = getInsightsSettings(bot.ctx, i.guildId);
        if (!s.enabled) throw new UserError('Turn Insights on first (**Settings**).');
        if (s.backfill?.status === 'done') {
          throw new UserError(`The last ${BACKFILL_DAYS} days were already imported on <t:${Math.floor(s.backfill.at / 1000)}:D> (${n(s.backfill.messages ?? 0)} messages). Everything since is recorded live.`);
        }
        const since = bot.ctx.now() - Math.min(BACKFILL_DAYS, s.retentionDays) * DAY;
        const { channels, threads } = await historyChannels(bot, i.guild, since);
        if (!channels.length) throw new UserError("There are no channels to read: Insights doesn't record any channel the bot can read history in.");
        const list = channels.map((c) => `<#${c.id}>`).join(' ');
        await askConfirm(
          bot,
          i,
          'insights.import',
          {},
          embed(COLORS.staff, `Import the last ${Math.round((bot.ctx.now() - since) / DAY)} days?`, `The bot reads the message history of these channels (plus ${threads.length} thread${threads.length === 1 ? '' : 's'}) and records the same details as live recording: when, where, who, what kind of post, replies and reactions. **Message text is not stored.** Members who opted out are recorded without their name.`).addFields(
            field(`Channels (${channels.length})`, truncate(list, 1024)),
            field('Not available from history', 'Voice time, members who already left, which invite people used, and who reacted (only how many). Those count from the day Insights was switched on.'),
            field('How long', 'A few minutes for most servers. It runs in the background and posts in the staff log when done. You can only do this once.'),
          ),
        );
      },
    },
    {
      id: 'delete-member',
      label: "Delete a member's data",
      description: 'For privacy requests: removes everything Insights holds about them',
      emoji: '🗑️',
      level: 'moderator',
      fields: () => [
        { kind: 'user', id: 'member', label: 'Member', required: true },
        { kind: 'text', id: 'reason', label: 'Reason', description: 'Saved in the staff log', required: true, max: 300 },
      ],
      run: async (bot, i) => {
        const user = i.options.getUser('member', true)!;
        await askConfirm(bot, i, 'insights.delete-member', { userId: user.id, reason: i.options.getString('reason', true) }, embed(COLORS.warn, 'Delete their Insights data?', `Removes every Insights record about ${memberName(bot, i.guildId, user.id)} and stops recording them by name. Can't be undone.`));
      },
    },
  ],
};

export const insightsHandlers: HandlerSet = {
  chat: {
    'insights overview': async (bot, i) => {
      const d = days(i);
      await reply(i, { content: dataNote(bot, i.guildId, d), embeds: [overviewEmbed(bot, i.guild, d), tipsEmbed(bot, i.guild, d)] });
    },
    'insights peak': async (bot, i) => {
      const d = days(i);
      const metric = (i.options.getString('measure') ?? 'messages') as HeatMetric;
      const h = heatmap(bot.ctx, i.guildId, d, metric);
      const best = bestPostingHours(bot.ctx, i.guildId, d);
      const e = embed(COLORS.staff, `⏰ Peak hours · last ${d} days`, `**Busiest times** (${h.zone}):\n${topSlots(h) || 'No activity recorded yet.'}`).addFields(
        field(
          'Best hours to post something new',
          best.length
            ? best
                .slice(0, 5)
                .map((b) => `${hourLabel(b.hour)} · ${dec(b.avgEngagement)} replies+reactions per post · ${pct(b.responseRate)} answered · ${b.posts} posts`)
                .join('\n')
            : `Needs at least ${MIN_SAMPLE} posts (a day old or more) in an hour to compare.`,
        ),
      );
      const files = heatmapFile(h);
      if (files.length) e.setImage('attachment://peak-hours.png');
      await reply(i, { content: dataNote(bot, i.guildId, d), embeds: [e], files });
    },
    'insights members': async (bot, i) => {
      const sort = (i.options.getString('sort') ?? 'messages') as MemberSort;
      await reply(i, membersView(bot, i.guildId, days(i), MEMBER_SORTS.includes(sort) ? sort : 'messages', 1));
    },
    'insights content': async (bot, i) => {
      const d = days(i);
      const channel = i.options.getChannel('channel') as { id: string } | null;
      const c = contentReport(bot.ctx, i.guildId, d, channel?.id);
      const e = embed(
        COLORS.staff,
        `🧪 What sparks engagement · last ${d} days${channel ? '' : ''}`,
        `${channel ? `In <#${channel.id}>. ` : ''}Based on **${n(c.posts)}** new posts (not replies), each at least a day old so late replies count. Groups under ${MIN_SAMPLE} posts aren't compared.`,
      ).addFields(
        field('By kind of post', truncate(c.byKind.map(groupLine).join('\n') || '—', 1024)),
        field('With or without…', truncate(c.byFeature.map(groupLine).join('\n') || '—', 1024)),
        field('By length', truncate(c.byLength.map(groupLine).join('\n') || '—', 1024)),
        field('Staff vs members', truncate(c.byAuthor.map(groupLine).join('\n') || '—', 1024)),
      );
      await reply(i, { content: dataNote(bot, i.guildId, d), embeds: [e.setFooter({ text: 'These show what goes together with engagement, not proof that one causes the other.' })] });
    },
    'insights channels': async (bot, i) => {
      const d = days(i);
      const list = channelStats(bot.ctx, i.guildId, d);
      const lines = list
        .slice(0, 20)
        .map((c) => `<#${c.channelId}> · ${n(c.messages)} msgs${change(c.messages, c.previousMessages)} · ${n(c.posters)} people · ${c.responseRate === null ? 'too few posts to rate' : `${pct(c.responseRate)} of posts answered`}`);
      await reply(i, { content: dataNote(bot, i.guildId, d), embeds: [embed(COLORS.staff, `📺 Channels · last ${d} days`, lines.join('\n') || 'No activity recorded yet.').setFooter({ text: '▲▼ compared with the period before.' })] });
    },
    'insights growth': async (bot, i) => {
      const d = days(i);
      const g = growth(bot.ctx, i.guildId, d);
      const invites = g.invites.slice(0, 10).map((v) => `${v.code ? `discord.gg/${v.code}` : 'Unknown invite'} · ${v.joins} joined · ${v.stayed} still here`);
      const spark = g.daily.map((x) => x.joins).join(' ');
      const e = embed(COLORS.staff, `🌱 Growth · last ${d} days`, `👋 **${g.joins}** joined · 🚪 **${g.leaves}** left · net **${g.joins - g.leaves >= 0 ? '+' : ''}${g.joins - g.leaves}**`).addFields(
        field('First week', g.activation.rate === null ? 'No members old enough yet (joined over 7 days ago).' : `**${pct(g.activation.rate)}** of ${g.activation.eligible} new members said something in their first week`),
        field('Stayed 30 days', g.retention30.rate === null ? 'No members old enough yet (joined over 30 days ago).' : `**${pct(g.retention30.rate)}** of ${g.retention30.eligible} new members were still here after 30 days`),
        field('Where they came from', invites.join('\n') || 'No joins recorded yet.'),
        field('Joins per day (oldest first)', truncate(spark || '—', 1024)),
      );
      await reply(i, { content: dataNote(bot, i.guildId, d), embeds: [e.setFooter({ text: 'Invite tracking needs the bot to have Manage Server.' })] });
    },
    'insights games': async (bot, i) => {
      const d = days(i);
      const g = gameStats(bot.ctx, i.guildId, d);
      await reply(i, {
        embeds: [
          embed(COLORS.staff, `🎮 Games · last ${d} days`, [
            `🏙️ Townle: **${g.townlePlayers}** players · ${g.townleRuns} games`,
            `❄️ Snowball Fights: **${g.snowballThrowers}** throwers · ${g.snowballThrows} throws`,
            `🎃 Halloween: **${g.halloweenWinners}** winners · ${g.halloweenWins} visitors won`,
            `🎄 Advent: **${g.adventOpeners}** members · ${g.adventOpens} doors opened`,
          ].join('\n')),
        ],
      });
    },
    'insights report': async (bot, i) => {
      if (!getInsightsSettings(bot.ctx, i.guildId).reportChannelId) throw new UserError('Pick a report channel first: `/insights settings` → **Settings**.');
      await weeklyReport(bot, i.guild, true);
      await reply(i, '📊 Report posted.');
    },
    'mydata view': async (bot, i) => {
      const d = memberDataSummary(bot.ctx, i.guildId, i.user.id);
      const e = embed(COLORS.brand, '🔒 Your data in Insights').addFields(
        field('Recorded about you', [`${n(d.messages)} message records (when and where, and what kind; never the text)`, `${n(d.voiceMinutes)} voice minutes`, `${n(d.reactionsGiven)} reactions given`, d.joinedAt ? `Joined <t:${Math.floor(d.joinedAt / 1000)}:D>${d.inviteCode ? ` via discord.gg/${d.inviteCode}` : ''}` : null].filter(Boolean).join('\n')),
        field('Your choices', d.optedOut ? "You're **opted out**: your activity counts only in totals, without your name. `/mydata opt-in` to change." : '`/mydata opt-out`: count me only in totals, without my name.\n`/mydata delete`: delete everything about me.'),
        field('Other features', 'XP: `/xp privacy` hides you from leaderboards. Ask staff to remove game data.'),
      );
      await reply(i, { embeds: [e] });
    },
    'mydata opt-out': async (bot, i) => {
      optOut(bot.ctx, i.guildId, i.user.id);
      await reply(i, "🙈 Done. Staff stats no longer show you by name, including what was already recorded. Your activity still counts in server totals, anonymously.");
    },
    'mydata opt-in': async (bot, i) => {
      optIn(bot.ctx, i.guildId, i.user.id);
      await reply(i, '👀 You count by name in staff stats again (from now on).');
    },
    'mydata delete': async (bot, i) => {
      await askConfirm(bot, i, 'insights.delete-me', {}, embed(COLORS.warn, 'Delete your Insights data?', "Removes every record Insights holds about you and opts you out. This can't be undone."));
    },
  },
  components: {
    insm: async (bot, i, [d, sort, page]) => {
      if (!i.isButton()) return;
      if (!isModerator(bot, i.member)) throw new UserError('Only staff can see this.');
      await i.update(membersView(bot, i.guildId, Number(d), sort as MemberSort, Number(page)));
    },
  },
  confirms: {
    'insights.import': {
      level: 'admin',
      run: async (bot, i) => {
        const guild = i.guild;
        void backfillInsights(bot, guild, i.user.id)
          .then((r) =>
            postToLogs(bot, guild.id, {
              embeds: [embed(COLORS.hit, '⏪ Insights import finished', `Imported **${n(r.messages)}** messages from ${r.channels} channels and ${r.threads} threads. \`/insights\` reports now include the last ${BACKFILL_DAYS} days.`)],
            }),
          )
          .catch((err) => {
            console.error(`[${guild.id}] insights import failed`, err);
            return postToLogs(bot, guild.id, { embeds: [embed(COLORS.warn, '⏪ Insights import stopped', `${err instanceof UserError ? err.message : 'Something went wrong.'} Nothing is lost; you can run it again from \`/insights settings\`.`)] });
          });
        return `⏪ Import started. It runs in the background; the staff log gets a message when it's done.`;
      },
    },
    'insights.delete-me': {
      level: 'member',
      run: async (bot, i) => {
        const k = deleteMemberData(bot.ctx, i.guildId, i.user.id);
        return `🗑️ Deleted ${k} record${k === 1 ? '' : 's'}. You're opted out, so you won't be recorded by name again.`;
      },
    },
    'insights.delete-member': {
      level: 'moderator',
      run: async (bot, i, p: { userId: string; reason: string }) => {
        const k = deleteMemberData(bot.ctx, i.guildId, p.userId);
        audit(bot.ctx, { guildId: i.guildId, actorId: i.user.id, action: 'insights.delete-member', targetId: p.userId, after: { records: k }, reason: p.reason });
        return `🗑️ Deleted ${k} Insights record${k === 1 ? '' : 's'} for ${memberName(bot, i.guildId, p.userId)}.`;
      },
    },
  },
};
