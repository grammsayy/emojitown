import { AttachmentBuilder, ButtonStyle, ChannelType, type EmbedBuilder, type Guild, type GuildMember, type Message } from 'discord.js';
import { getConfig } from '../../domain/config.js';
import { randomInt } from '../../domain/context.js';
import { UserError } from '../../domain/errors.js';
import { paginate } from '../../domain/ranking.js';
import {
  adjustXp,
  awardXp,
  BOARD_LABEL,
  BOARDS,
  boosterAnnouncements,
  createBooster,
  currentBoosters,
  desiredLevelRoles,
  EARN_SOURCES,
  endBooster,
  getXpSettings,
  levelRoleGrants,
  listXpRoles,
  markBoosterAnnounced,
  memberPrefs,
  multiplierFor,
  onCooldown,
  progressFor,
  rankOf,
  recordLevelRole,
  resetPeriod,
  setMemberPrefs,
  setMemberRoles,
  setXpRole,
  setXpRoleList,
  SOURCE_LABEL,
  standings,
  takePending,
  totalXp,
  updateXpSettings,
  type Board,
  type Booster,
  type BoosterTarget,
  type EarnSource,
  type SourceSettings,
  type XpSettings,
  type XpSource,
} from '../../domain/xp.js';
import { applyImport, parseImport, planImport, type ImportMode, type PlannedImport } from '../../domain/xpImport.js';
import { localToMs, parseDuration } from '../../util/time.js';
import { levelUpText } from '../levelMessages.js';
import { fetchAttachmentText } from './season.js';
import { askConfirm, reply, type ChatInput, type HandlerSet } from '../interaction.js';
import type { Action, Panel } from '../panels.js';
import { alertStaff, fetchTextChannel, memberName, type Bot } from '../runtime.js';
import { button, cid, COLORS, embed, field, rankLabel, row, truncate } from '../ui.js';

// XP from Discord activity: messages, GIFs, reactions (and Super Reactions)
// and voice. Game wins arrive through the game rewards. Level roles and
// level-up messages are handled in the scheduler from a queue, so XP earned
// anywhere (even with Discord briefly unreachable) gets its roles.

const STAR = '⭐';
const n = (v: number) => v.toLocaleString('en-US');
const rolesOf = (m: GuildMember | null | undefined) => (m ? [...m.roles.cache.keys()].filter((r) => r !== m.guild.id) : undefined);

function roll(bot: Bot, s: SourceSettings): number {
  return s.max > s.min ? randomInt(bot.ctx, s.min, s.max) : s.min;
}

function earn(bot: Bot, guildId: string, userId: string, source: EarnSource, channelId: string | null, roles?: string[]): number {
  const s = getXpSettings(bot.ctx, guildId).sources[source];
  if (!s.enabled || onCooldown(bot.ctx, guildId, userId, source, s.cooldownS)) return 0;
  return awardXp(bot.ctx, { guildId, userId, source, base: roll(bot, s), channelId, roles }).amount;
}

const GIF = /(?:tenor\.com|giphy\.com|\.gif(?:\?|$|\s))/i;

/** A GIF: a GIF file, a GIF link (Tenor, Giphy) or a GIF embed. Needs the Message Content intent to see others' messages. */
export function hasGif(m: Pick<Message, 'content' | 'attachments' | 'embeds'>): boolean {
  if (GIF.test(m.content ?? '')) return true;
  if ([...(m.attachments?.values() ?? [])].some((a) => a.contentType === 'image/gif' || /\.gif$/i.test(a.name ?? ''))) return true;
  return (m.embeds ?? []).some((e) => (e.data as { type?: string })?.type === 'gifv');
}

/** messageCreate: XP for chatting, plus GIF XP. */
export function onMessageXp(bot: Bot, m: Message<true>): void {
  const roles = rolesOf(m.member);
  earn(bot, m.guildId, m.author.id, 'message', m.channelId, roles);
  if (hasGif(m)) earn(bot, m.guildId, m.author.id, 'gif', m.channelId, roles);
}

/** messageReactionAdd: XP for the member who reacted. Super Reactions count separately. */
export function onReactionXp(bot: Bot, guildId: string, userId: string, channelId: string, burst: boolean, member?: GuildMember | null): void {
  earn(bot, guildId, userId, burst ? 'super_reaction' : 'reaction', channelId, rolesOf(member));
}

const lastVoice = new Map<string, number>();

/** Once a minute: XP for everyone talking in voice with enough people (not deafened, not in the AFK channel). */
function voiceTick(bot: Bot, guild: Guild): void {
  const now = bot.ctx.now();
  const last = lastVoice.get(guild.id);
  if (last === undefined) return void lastVoice.set(guild.id, now);
  const minutes = Math.min(5, Math.floor((now - last) / 60_000));
  if (minutes < 1) return;
  lastVoice.set(guild.id, last + minutes * 60_000);
  const s = getXpSettings(bot.ctx, guild.id);
  if (!s.sources.voice.enabled) return;
  const states = [...(guild.voiceStates?.cache.values() ?? [])].filter((v) => v.channelId && v.member && !v.member.user.bot && v.channelId !== guild.afkChannelId);
  const people = new Map<string, number>();
  for (const v of states) people.set(v.channelId!, (people.get(v.channelId!) ?? 0) + 1);
  for (const v of states) {
    if (v.selfDeaf || v.serverDeaf || (people.get(v.channelId!) ?? 0) < s.voiceMinPeople) continue;
    let base = 0;
    for (let k = 0; k < minutes; k++) base += roll(bot, s.sources.voice);
    awardXp(bot.ctx, { guildId: guild.id, userId: v.id, source: 'voice', base, channelId: v.channelId, roles: rolesOf(v.member) });
  }
}

const roleAlerted = new Set<string>();

/** Gives and takes level roles so a member has what their level calls for. Never removes a role they had before the bot gave it. */
export async function syncLevelRoles(bot: Bot, guild: Guild, userId: string): Promise<string[]> {
  const s = getXpSettings(bot.ctx, guild.id);
  const level = progressFor(s, totalXp(bot.ctx, guild.id, userId)).level;
  const desired = desiredLevelRoles(bot.ctx, guild.id, level);
  const granted = levelRoleGrants(bot.ctx, guild.id, userId);
  const member = await guild.members.fetch(userId).catch(() => null);
  if (!member) return [];
  const added: string[] = [];
  for (const roleId of desired.filter((r) => !granted.some((g) => g.roleId === r))) {
    if (member.roles.cache.has(roleId)) {
      recordLevelRole(bot.ctx, guild.id, userId, roleId, true, true);
      continue;
    }
    try {
      await member.roles.add(roleId, 'emojitown level role');
      recordLevelRole(bot.ctx, guild.id, userId, roleId, true);
      added.push(roleId);
    } catch (err) {
      if (!roleAlerted.has(`${guild.id}:${roleId}`)) {
        roleAlerted.add(`${guild.id}:${roleId}`);
        await alertStaff(bot, guild.id, 'Level role could not be given', `Could not give <@&${roleId}>: ${(err as Error).message}. Drag the bot's role above it in Server Settings → Roles.`);
      }
    }
  }
  for (const g of granted.filter((x) => !desired.includes(x.roleId))) {
    try {
      if (!g.preexisting && member.roles.cache.has(g.roleId)) await member.roles.remove(g.roleId, 'emojitown level role');
      recordLevelRole(bot.ctx, guild.id, userId, g.roleId, false, g.preexisting);
    } catch (err) {
      console.warn(`[${guild.id}] could not remove level role ${g.roleId}`, err);
    }
  }
  setMemberRoles(bot.ctx, guild.id, userId, rolesOf(member) ?? []);
  return added;
}

function boosterText(b: Booster, now: number): string {
  const target: Record<BoosterTarget, string> = {
    guild: 'everyone',
    member: `<@${b.targetId}>`, // shown privately to the member themselves or staff
    role: `<@&${b.targetId}>`,
    channel: `<#${b.targetId}>`,
    event: `while ${b.targetId} runs`,
  };
  const when = b.startsAt > now ? `starts <t:${Math.floor(b.startsAt / 1000)}:R>` : `ends <t:${Math.floor(b.endsAt / 1000)}:R>`;
  const sources = b.sources.length ? b.sources.map((x) => SOURCE_LABEL[x]).join(', ') : 'all XP';
  return `**${b.name}** ×${b.multiplier} · ${target[b.targetType]} · ${sources} · ${when}${b.priority ? ` · priority ${b.priority}` : ''}${b.maxTotal ? ` · max ×${b.maxTotal}` : ''}`;
}

/**
 * A level-up post, themed after the member's closest level role. Members who
 * allow pings are mentioned and pinged (a real ping always shows their name);
 * members who turned pings off are shown by name, without a mention.
 */
export function levelUpMessage(bot: Bot, guild: Guild, userId: string, level: number, added: string[] = []) {
  const roles = listXpRoles(bot.ctx, guild.id, 'level').filter((r) => guild.roles.cache.has(r.roleId) || added.includes(r.roleId));
  const nameOf = (id: string) => guild.roles.cache.get(id)?.name ?? 'a new role';
  const reached = roles.filter((r) => (r.level ?? 0) <= level).at(-1);
  const next = roles.find((r) => (r.level ?? 0) > level);
  const pings = memberPrefs(bot.ctx, guild.id, userId).pings;
  const content = levelUpText({
    who: pings ? `<@${userId}>` : memberName(bot, guild.id, userId),
    level,
    role: reached ? { name: nameOf(reached.roleId), level: reached.level ?? 0, message: reached.message } : null,
    newRole: !!reached && (reached.level === level || added.includes(reached.roleId)),
    next: next ? { name: nameOf(next.roleId), level: next.level ?? 0 } : null,
    pings,
  });
  return { content, allowedMentions: pings ? { users: [userId] } : { parse: [] as never[] } };
}

/** Level-ups, level roles and booster announcements. Safe to repeat. */
export async function tickXp(bot: Bot, guild: Guild): Promise<void> {
  voiceTick(bot, guild);
  const s = getXpSettings(bot.ctx, guild.id);
  const channel = s.announceChannelId ? await fetchTextChannel(guild, s.announceChannelId) : null;
  for (const p of takePending(bot.ctx, guild.id)) {
    const added = await syncLevelRoles(bot, guild, p.userId);
    if (p.announceLevel && channel) await channel.send(levelUpMessage(bot, guild, p.userId, p.announceLevel, added)).catch(() => undefined);
  }
  for (const a of boosterAnnouncements(bot.ctx, guild.id)) {
    markBoosterAnnounced(bot.ctx, a.booster.id, a.kind);
    if (!channel) continue;
    const e =
      a.kind === 'start'
        ? embed(COLORS.brand, `🚀 ${a.booster.name} is on!`, `Everyone earns **×${a.booster.multiplier}** ${a.booster.sources.length ? a.booster.sources.map((x) => SOURCE_LABEL[x]).join(', ') : 'XP'} until <t:${Math.floor(a.booster.endsAt / 1000)}:f>.`)
        : embed(COLORS.miss, `${a.booster.name} has ended`, 'XP is back to normal. Thanks for joining in!');
    await channel.send({ embeds: [e] }).catch(() => undefined);
  }
}

// ── Member commands ─────────────────────────────────────────────────

async function rank(bot: Bot, i: ChatInput): Promise<void> {
  const user = i.options.getUser('member') ?? i.user;
  const theme = i.options.getString('theme') as 'light' | 'dark' | null;
  if (theme) setMemberPrefs(bot.ctx, i.guildId, i.user.id, { theme });
  const s = getXpSettings(bot.ctx, i.guildId);
  const xp = totalXp(bot.ctx, i.guildId, user.id);
  const p = progressFor(s, xp);
  const member = i.guild.members.cache.get(user.id);
  const mult = multiplierFor(bot.ctx, i.guildId, user.id, 'message', i.channelId, rolesOf(member));
  const levelRoleId = desiredLevelRoles(bot.ctx, i.guildId, p.level).at(-1);
  const lifetimeRank = rankOf(bot.ctx, i.guildId, user.id, 'lifetime');
  const weeklyRank = rankOf(bot.ctx, i.guildId, user.id, 'weekly');
  const booster = mult.boosters[0];
  const name = member?.displayName ?? user.username;
  const summary = [
    `**${name}** · level **${p.level}** · ${n(p.into)} / ${n(p.needed)} XP to the next level · ${n(xp)} XP in total`,
    `Rank #${lifetimeRank ?? '-'} all time · #${weeklyRank ?? '-'} this week${mult.total !== 1 ? ` · ×${mult.total} XP right now` : ''}`,
  ];
  if (theme) summary.push(`Your cards now use the **${theme}** theme.`);
  try {
    // Loaded on first use, so the bot still runs if the image library isn't installed yet.
    const { renderRankCard } = await import('../rankCard.js');
    const png = await renderRankCard({
      name,
      avatarUrl: 'displayAvatarURL' in user ? user.displayAvatarURL({ extension: 'png', size: 256 }) : null,
      level: p.level,
      into: p.into,
      needed: p.needed,
      total: xp,
      lifetimeRank,
      weeklyRank,
      multiplier: mult.total,
      levelRole: levelRoleId ? (i.guild.roles.cache.get(levelRoleId)?.name ?? null) : null,
      badge: booster ? `${booster.name} x${booster.multiplier}` : lifetimeRank && lifetimeRank <= 3 ? `Top ${lifetimeRank}` : null,
      theme: memberPrefs(bot.ctx, i.guildId, i.user.id).theme,
      style: s.card,
      brand: 'emojitown',
    });
    await i.reply({ content: summary.join('\n'), files: [new AttachmentBuilder(png, { name: 'rank.png' })], allowedMentions: { parse: [] } });
  } catch (err) {
    console.warn('rank card failed', err);
    await i.reply({ content: summary.join('\n'), allowedMentions: { parse: [] } });
  }
}

const PAGE = 10;

export function leaderboardView(bot: Bot, guildId: string, userId: string, board: Board, page: number) {
  const all = standings(bot.ctx, guildId, board);
  const pg = paginate(all, page, PAGE);
  const lines = pg.items.map((s) => {
    const move = s.change === null ? ' 🆕' : s.change > 0 ? ` ▲${s.change}` : s.change < 0 ? ` ▼${-s.change}` : '';
    return `${rankLabel(s.rank)} ${memberName(bot, guildId, s.userId)} · ${n(s.xp)} XP${board === 'improved' ? ' more' : ''}${board === 'improved' ? '' : move}`;
  });
  const me = all.find((s) => s.userId === userId);
  const e = embed(COLORS.brand, `🏆 XP leaderboard · ${BOARD_LABEL[board]}`, lines.join('\n') || 'Nobody yet. Start chatting!').setFooter({
    text: `${me ? `You're #${me.rank} with ${n(me.xp)} XP` : "You're not on this board yet"} · ▲▼ = places moved since ${board === 'monthly' ? 'last month' : 'last week'} · /xp privacy hides you`,
  });
  const components =
    pg.pages > 1
      ? [
          row(
            button(cid('xplb', board, pg.page - 1, 'p'), 'Previous', ButtonStyle.Secondary, '◀️', pg.page <= 1),
            button(cid('noop', 'xplb'), `Page ${pg.page} of ${pg.pages}`, ButtonStyle.Secondary, undefined, true),
            button(cid('xplb', board, pg.page + 1, 'n'), 'Next', ButtonStyle.Secondary, '▶️', pg.page >= pg.pages),
          ),
        ]
      : [];
  return { embeds: [e], components };
}

function boostView(bot: Bot, guildId: string, userId: string, channelId: string, roles?: string[]): EmbedBuilder {
  const now = bot.ctx.now();
  const list = currentBoosters(bot.ctx, guildId);
  const mine = multiplierFor(bot.ctx, guildId, userId, 'message', channelId, roles);
  return embed(COLORS.brand, '🚀 XP boosters', list.map((b) => boosterText(b, now)).join('\n') || 'No boosters right now.').addFields(
    field('Your multiplier right now', `×${mine.total}${mine.role !== 1 ? ` (×${mine.role} from your roles)` : ''}`),
  );
}

// ── Staff menu: /xp-admin settings ───────────────────────────────────────────

function sourceText(src: EarnSource, s: XpSettings): string {
  const c = s.sources[src];
  if (!c.enabled) return 'off';
  const amount = c.max > c.min ? `${c.min}-${c.max}` : `${c.min}`;
  return src === 'voice' ? `${amount} per minute, ${s.voiceMinPeople} people` : `${amount} every ${c.cooldownS}s`;
}

/** Reads "15-25 every 60s", "5 every 30s", "10 per minute, 2 people" or "off". */
function parseSource(src: EarnSource, text: string, cur: XpSettings): { source: SourceSettings; people?: number } {
  const t = text.trim().toLowerCase();
  if (t === 'off' || t === '0') return { source: { ...cur.sources[src], enabled: false } };
  const m = /^(\d+)(?:\s*-\s*(\d+))?\s*(?:xp)?\s*(?:(?:every|\/|,)\s*(\d+)\s*s(?:ec(?:onds?)?)?|per\s*min(?:ute)?)?\s*(?:,\s*(\d+)\+?\s*(?:people|members|users)?)?$/.exec(t);
  if (!m) throw new UserError(`Couldn't read "${text}" for ${SOURCE_LABEL[src]}. Write it like ${src === 'voice' ? '`10 per minute, 2 people`' : '`15-25 every 60s`'}, or \`off\`.`);
  const min = Number(m[1]);
  const max = m[2] ? Number(m[2]) : min;
  if (max < min || max > 10_000) throw new UserError(`${SOURCE_LABEL[src]}: the range must go from low to high (max 10,000).`);
  return {
    source: { enabled: min > 0, min, max, cooldownS: m[3] ? Number(m[3]) : cur.sources[src].cooldownS },
    people: m[4] ? Math.max(1, Number(m[4])) : undefined,
  };
}

function num(text: string | null, label: string, min: number, max: number): number {
  const v = Number(String(text ?? '').replace(/[x×\s]/gi, ''));
  if (!Number.isFinite(v) || v < min || v > max) throw new UserError(`**${label}** must be a number from ${min} to ${max}.`);
  return v;
}

const GAMES = ['halloween', 'snowball', 'advent', 'townle'];

/** "server", a role/channel/member mention or ID, or a game name. */
function parseTarget(guild: Guild, text: string): { type: BoosterTarget; id: string | null } {
  const t = text.trim();
  if (!t || /^(server|everyone|all|guild)$/i.test(t)) return { type: 'guild', id: null };
  if (GAMES.includes(t.toLowerCase())) return { type: 'event', id: t.toLowerCase() };
  let m = /^(?:<@&(\d+)>|role:\s*(\d+))$/i.exec(t);
  if (m) return { type: 'role', id: m[1] ?? m[2]! };
  m = /^(?:<#(\d+)>|channel:\s*(\d+))$/i.exec(t);
  if (m) return { type: 'channel', id: m[1] ?? m[2]! };
  m = /^(?:<@!?(\d+)>|member:\s*(\d+))$/i.exec(t);
  if (m) return { type: 'member', id: m[1] ?? m[2]! };
  if (/^\d{15,22}$/.test(t)) {
    if (guild.roles.cache.has(t)) return { type: 'role', id: t };
    if (guild.channels.cache.has(t)) return { type: 'channel', id: t };
    return { type: 'member', id: t };
  }
  const role = [...guild.roles.cache.values()].find((r) => r.name.toLowerCase() === t.replace(/^@/, '').toLowerCase());
  if (role) return { type: 'role', id: role.id };
  throw new UserError(`Couldn't tell who "${text}" is. Use \`server\`, a role or channel mention, a member ID, or a game (${GAMES.join(', ')}).`);
}

/** "now for 2h", "2026-12-24 18:00 for 2d", "2026-12-24 18:00 to 2026-12-26 00:00" (server time). */
function parseWhen(text: string, zone: string, now: number): { start: number; end: number } {
  const t = text.trim().toLowerCase();
  const at = (s: string): number => {
    if (s === 'now') return now;
    const m = /^(\d{4}-\d{2}-\d{2})(?:[ t](\d{1,2}:\d{2}))?$/.exec(s.trim());
    if (!m) throw new UserError(`Couldn't read the time "${s}". Use \`now\` or \`2026-12-24 18:00\`.`);
    try {
      return localToMs(`${m[1]}T${(m[2] ?? '00:00').padStart(5, '0')}`, zone);
    } catch {
      throw new UserError(`"${s}" isn't a real date.`);
    }
  };
  let m = /^(.+?)\s+for\s+(.+)$/.exec(t);
  if (m) {
    const secs = parseDuration(m[2]!, 'h');
    if (!secs) throw new UserError(`Couldn't read the length "${m[2]}". Use e.g. \`2h\`, \`3d\` or \`1w\`.`);
    const start = at(m[1]!);
    return { start, end: start + secs * 1000 };
  }
  m = /^(.+?)\s+(?:to|until|-)\s+(.+)$/.exec(t);
  if (m) return { start: at(m[1]!), end: at(m[2]!) };
  const secs = parseDuration(t, 'h');
  if (secs) return { start: now, end: now + secs * 1000 };
  throw new UserError('Write when like `now for 2h`, `2026-12-24 18:00 for 2d`, or `2026-12-24 18:00 to 2026-12-26 00:00`.');
}

/** "all" or a list of sources, plus optional "priority 2" and "max 4". */
function parseRules(text: string): { sources: XpSource[]; priority: number; maxTotal: number | null } {
  let t = ` ${text.toLowerCase()} `;
  let priority = 0;
  let maxTotal: number | null = null;
  t = t.replace(/priority\s*(-?\d+)/, (_, p) => ((priority = Number(p)), ' '));
  t = t.replace(/max(?:imum)?\s*[x×]?\s*(\d+(?:\.\d+)?)/, (_, p) => ((maxTotal = Number(p)), ' '));
  const words = t.split(/[\s,;·]+/).filter(Boolean);
  const alias: Record<string, XpSource> = { messages: 'message', text: 'message', chat: 'message', reactions: 'reaction', super: 'super_reaction', superreaction: 'super_reaction', gifs: 'gif', games: 'game', wins: 'game' };
  const sources = new Set<XpSource>();
  for (const w of words) {
    if (w === 'all' || w === 'everything') continue;
    const s = (alias[w] ?? w) as XpSource;
    if (![...EARN_SOURCES, 'game'].includes(s)) throw new UserError(`"${w}" isn't an XP source. Use all, message, voice, reaction, super, gif or game.`);
    sources.add(s);
  }
  return { sources: [...sources], priority, maxTotal };
}

function xpIntro(bot: Bot, guild: Guild): EmbedBuilder {
  const s = getXpSettings(bot.ctx, guild.id);
  const levels = listXpRoles(bot.ctx, guild.id, 'level');
  const mults = listXpRoles(bot.ctx, guild.id, 'multiplier');
  const black = listXpRoles(bot.ctx, guild.id, 'blacklist');
  return embed(COLORS.staff, `${STAR} XP`).addFields(
    field('Earning', [...EARN_SOURCES.map((x) => `${SOURCE_LABEL[x]}: ${sourceText(x, s)}`), `Game wins: ${s.gameMultiplier ? `the game's reward ×${s.gameMultiplier}` : 'off'}`].join('\n')),
    field('Levels', `Level 1 at ${n(s.levelBase)} XP, each level ${s.levelStep ? `${n(s.levelStep)} XP more than the last` : 'the same'}. Level-ups announced in ${s.announceChannelId ? `<#${s.announceChannelId}>` : 'nowhere (off)'}.`),
    field('Level roles', levels.map((r) => `${r.level}: <@&${r.roleId}>`).join(' · ') || 'none', true),
    field('Multiplier roles', mults.map((r) => `<@&${r.roleId}> ×${r.multiplier}`).join(' · ') || 'none', true),
    field('No-XP roles', black.map((r) => `<@&${r.roleId}>`).join(' · ') || 'none', true),
    field('Boosters', currentBoosters(bot.ctx, guild.id).map((b) => boosterText(b, bot.ctx.now())).join('\n') || 'none'),
  );
}

const saved = async (bot: Bot, i: ChatInput, title = 'Saved') => reply(i, { embeds: [xpIntro(bot, i.guild).setTitle(`${STAR} ${title}`)] });

/** Matches imported names to members: username, display name or server nickname, ignoring case. */
function resolveMember(guild: Guild, name: string): string | null {
  const n = name.toLowerCase().replace(/#0$/, '');
  for (const m of guild.members.cache.values()) {
    const names = [m.user?.username, (m.user as { globalName?: string | null })?.globalName, m.displayName, (m as { nickname?: string | null }).nickname];
    if (names.some((x) => x && x.toLowerCase() === n)) return m.id;
  }
  return null;
}

const IMPORT_HELP = [
  '**From Arcane:** open your server\'s Arcane leaderboard (the link from `/leaderboard`, like arcane.bot/lb/<server>), scroll until everyone you want is loaded, select the list, copy it into a .txt file and upload it here.',
  'Also works: a CSV or text file with one member per line (`@name, level, xp` or `user ID, level, xp`), or JSON from a converter (`{ "levels": [{ "userId", "level", "xp" }] }`).',
].join('\n');

async function importXp(bot: Bot, i: ChatInput): Promise<void> {
  const file = i.options.getAttachment('file') as { url: string; name?: string } | null;
  const pasted = i.options.getString('text');
  if (!file && !pasted) throw new UserError(`Upload a file or paste the list.\n${IMPORT_HELP}`);
  const rows = parseImport(file ? await fetchAttachmentText(file.url) : pasted!);
  await i.guild.members.fetch().catch(() => undefined);
  const unknown: string[] = [];
  const known = rows.flatMap((r) => {
    const userId = r.userId ?? (r.name ? resolveMember(i.guild, r.name) : null);
    if (!userId) {
      unknown.push(r.name ?? '?');
      return [];
    }
    return [{ userId, level: r.level, xp: r.xp }];
  });
  const mode = (i.options.getString('mode') ?? 'level') as ImportMode;
  const plan = planImport(bot.ctx, i.guildId, known, mode);
  const changes = plan.filter((p) => p.target > p.current);
  if (!changes.length) {
    throw new UserError(`Read ${rows.length} member${rows.length === 1 ? '' : 's'}, but nobody would go up${unknown.length ? ` (${unknown.length} names didn't match a member)` : ''}. Everyone already has at least that much XP.`);
  }
  const rounded = rows.some((r) => r.rounded);
  const sample = changes
    .slice(0, 10)
    .map((p) => `${memberName(bot, i.guildId, p.userId)}: level ${p.levelFrom} → **${p.levelTo}** (${n(p.current)} → ${n(p.target)} XP)`)
    .join('\n');
  const e = embed(COLORS.staff, `Import XP for ${changes.length} member${changes.length === 1 ? '' : 's'}?`, sample + (changes.length > 10 ? `\n…and ${changes.length - 10} more` : '')).addFields(
    field('How', mode === 'level' ? 'Everyone keeps the **level** they had: they get the XP our levels need for it.' : `Everyone gets the **XP** from the file; levels follow our level settings.${rounded ? ' Some XP was shortened (like 232.7K), so it is rounded.' : ''}`),
    field('Safe to repeat', 'Nobody loses XP: members who already have more stay as they are. Level roles follow automatically.'),
  );
  if (unknown.length) e.addFields(field(`Not matched (${unknown.length})`, truncate(`${unknown.slice(0, 40).join(', ')}\nThese names aren't members here (or have changed). Use user IDs for them.`, 1024)));
  await askConfirm(bot, i, 'xp.import', { plan: changes, label: file?.name ? `Import: ${file.name}` : 'Import' }, e);
}

const ACTIONS: Action[] = [
  {
    id: 'import',
    label: 'Import XP (e.g. from Arcane)',
    description: 'Bring over levels or XP from another bot. Shows a preview first',
    emoji: '📥',
    level: 'admin',
    fields: () => [
      { kind: 'file', id: 'file', label: 'File (.txt, .csv or .json)', description: 'Arcane: copy your leaderboard page into a .txt file' },
      { kind: 'text', id: 'text', label: 'Or paste the list here', description: 'For short lists. One member per line, or the copied leaderboard', long: true, max: 4000 },
      {
        kind: 'select',
        id: 'mode',
        label: 'What to keep',
        required: true,
        options: [
          { label: 'Their level (recommended)', value: 'level', description: 'Same level as before, with our XP for it', default: true },
          { label: 'Their XP', value: 'xp', description: 'Same XP; the level follows our level settings' },
        ] as never,
      },
    ],
    run: importXp,
  },
  {
    id: 'activity',
    label: 'XP per activity',
    description: 'How much XP messages, voice, reactions and GIFs give, and how often',
    emoji: '💬',
    level: 'admin',
    fields: (bot, guild) => {
      const s = getXpSettings(bot.ctx, guild.id);
      const f = (id: EarnSource, hint: string) => ({ kind: 'text' as const, id, label: SOURCE_LABEL[id], description: hint, value: sourceText(id, s), required: true, max: 60 });
      return [
        f('message', 'XP per message (random in a range) and the wait between, e.g. 15-25 every 60s, or off'),
        f('voice', 'XP per minute in voice, and how many people must be there, e.g. 10 per minute, 2 people'),
        f('reaction', 'XP for adding a reaction, e.g. 2 every 30s'),
        f('super_reaction', 'XP for a Super Reaction, e.g. 5 every 30s'),
        f('gif', 'Extra XP for posting a GIF, e.g. 5 every 60s'),
      ];
    },
    run: async (bot, i) => {
      const cur = getXpSettings(bot.ctx, i.guildId);
      const sources = { ...cur.sources };
      let people = cur.voiceMinPeople;
      for (const src of EARN_SOURCES) {
        const r = parseSource(src, i.options.getString(src, true)!, cur);
        sources[src] = r.source;
        if (src === 'voice' && r.people) people = r.people;
      }
      updateXpSettings(bot.ctx, i.guildId, { sources, voiceMinPeople: people }, i.user.id);
      await saved(bot, i);
    },
  },
  {
    id: 'levels',
    label: 'Levels and game XP',
    description: 'XP per level, how it grows, game win XP, level-up messages',
    emoji: '📈',
    level: 'admin',
    fields: (bot, guild) => {
      const s = getXpSettings(bot.ctx, guild.id);
      return [
        { kind: 'number', id: 'base', label: 'XP for level 1', value: s.levelBase, min: 1, max: 1_000_000, required: true },
        { kind: 'number', id: 'step', label: 'Extra XP each level needs', description: '0 = every level costs the same', value: s.levelStep, min: 0, max: 1_000_000, required: true },
        { kind: 'text', id: 'game', label: 'Game wins: XP = game reward ×', description: "Each game's own reward (set in its menu) times this. 0 = off", value: String(s.gameMultiplier), required: true, max: 6 },
        {
          kind: 'select',
          id: 'mode',
          label: 'Level roles',
          required: true,
          options: [
            { label: 'Only the highest reached', value: 'highest', default: s.roleMode === 'highest' },
            { label: 'Keep every role reached', value: 'stack', default: s.roleMode === 'stack' },
          ] as never,
        },
        { kind: 'channel', id: 'announce', label: 'Announce level-ups and boosters in', description: 'Empty: no announcements', types: [ChannelType.GuildText], value: s.announceChannelId ? [s.announceChannelId] : [] },
      ];
    },
    run: async (bot, i) => {
      const ch = i.options.getChannel('announce') as { id: string } | null;
      updateXpSettings(
        bot.ctx,
        i.guildId,
        {
          levelBase: i.options.getInteger('base', true)!,
          levelStep: i.options.getInteger('step', true)!,
          gameMultiplier: num(i.options.getString('game', true), 'Game wins', 0, 100),
          roleMode: i.options.getString('mode', true) === 'stack' ? 'stack' : 'highest',
          announceChannelId: ch?.id ?? null,
        },
        i.user.id,
      );
      await saved(bot, i);
    },
  },
  {
    id: 'level-role',
    label: 'Level roles',
    description: 'Give a role when members reach a level, or remove one',
    emoji: '🏅',
    level: 'admin',
    fields: () => [
      { kind: 'role', id: 'role', label: 'Role', required: true },
      { kind: 'number', id: 'level', label: 'At level', min: 1, max: 10_000, required: true },
      { kind: 'select', id: 'do', label: 'Add or remove', required: true, options: [{ label: 'Add', value: 'add', default: true }, { label: 'Remove', value: 'remove' }] as never },
      {
        kind: 'text',
        id: 'message',
        label: 'Level-up message (optional)',
        description: 'Use {user}, {level} and {role}. Empty: a themed message (built in for the emojitown roles)',
        long: true,
        max: 500,
      },
    ],
    run: async (bot, i) => {
      const role = i.options.getRole('role', true) as { id: string; managed?: boolean; position?: number };
      if (i.options.getString('do', true) === 'remove') setXpRole(bot.ctx, i.guildId, 'level', role.id, null, i.user.id);
      else {
        if (role.id === i.guildId || role.managed) throw new UserError('Pick a normal role (not @everyone or a bot/integration role).');
        const top = i.guild.members.me?.roles.highest.position;
        if (top !== undefined && role.position !== undefined && role.position >= top) throw new UserError("That role is above the bot's own role, so the bot can't give it. Drag the bot's role higher.");
        setXpRole(bot.ctx, i.guildId, 'level', role.id, { level: i.options.getInteger('level', true)!, message: i.options.getString('message') }, i.user.id);
      }
      await saved(bot, i, 'Level roles saved. Members are updated over the next minute');
    },
  },
  {
    id: 'blacklist',
    label: 'No-XP roles',
    description: 'Members with these roles earn no XP at all',
    emoji: '🚫',
    level: 'admin',
    fields: (bot, guild) => [{ kind: 'role', id: 'roles', label: 'Roles that earn no XP', multi: true, value: listXpRoles(bot.ctx, guild.id, 'blacklist').map((r) => r.roleId) }],
    run: async (bot, i) => {
      setXpRoleList(bot.ctx, i.guildId, 'blacklist', (i.options as unknown as { getIds(n: string): string[] | null }).getIds('roles') ?? [], i.user.id);
      await saved(bot, i);
    },
  },
  {
    id: 'multiplier-role',
    label: 'Multiplier roles',
    description: 'A role earns more (or less) XP, e.g. ×2 for boosters',
    emoji: '✖️',
    level: 'admin',
    fields: () => [
      { kind: 'role', id: 'role', label: 'Role', required: true },
      { kind: 'text', id: 'multiplier', label: 'Multiplier', description: 'e.g. 2 or 1.5. Write remove to take it off', required: true, max: 10 },
    ],
    run: async (bot, i) => {
      const role = i.options.getRole('role', true) as { id: string };
      const text = i.options.getString('multiplier', true)!.trim().toLowerCase();
      setXpRole(bot.ctx, i.guildId, 'multiplier', role.id, text === 'remove' || text === '1' ? null : { multiplier: num(text, 'Multiplier', 0.1, 100) }, i.user.id);
      await saved(bot, i);
    },
  },
  {
    id: 'multiplier-rules',
    label: 'Multiplier rules',
    description: 'Whether multiplier roles stack, and the highest multiplier allowed',
    emoji: '⚖️',
    level: 'admin',
    fields: (bot, guild) => {
      const s = getXpSettings(bot.ctx, guild.id);
      return [
        {
          kind: 'select',
          id: 'stack',
          label: 'Members with several multiplier roles',
          required: true,
          options: [
            { label: 'The highest one applies', value: 'no', default: !s.multiplierStack },
            { label: 'They multiply together', value: 'yes', default: s.multiplierStack },
          ] as never,
        },
        { kind: 'text', id: 'max', label: 'Highest total multiplier', description: 'Roles and boosters together never go above this', value: String(s.maxMultiplier), required: true, max: 6 },
      ];
    },
    run: async (bot, i) => {
      updateXpSettings(bot.ctx, i.guildId, { multiplierStack: !!i.options.getBoolean('stack', true), maxMultiplier: num(i.options.getString('max', true), 'Highest total multiplier', 1, 100) }, i.user.id);
      await saved(bot, i);
    },
  },
  {
    id: 'booster-create',
    label: 'Start a booster',
    description: 'Extra XP for everyone, a role, a channel, a member or during a game',
    emoji: '🚀',
    level: 'moderator',
    fields: () => [
      { kind: 'text', id: 'name', label: 'Name (also the reason in the log)', required: true, max: 50, placeholder: 'Double XP weekend' },
      { kind: 'text', id: 'multiplier', label: 'Multiplier', value: '2', required: true, max: 6 },
      { kind: 'text', id: 'when', label: 'When (server time)', description: 'now for 2h · 2026-12-24 18:00 for 2d · 2026-12-24 18:00 to 2026-12-26 00:00', value: 'now for 24h', required: true, max: 60 },
      { kind: 'text', id: 'target', label: 'For', description: 'server, a @role / #channel / member ID, or a game: halloween, snowball, advent, townle', value: 'server', required: true, max: 100 },
      { kind: 'text', id: 'rules', label: 'Sources and rules', description: 'all, or e.g. message voice game. Optional: priority 1, max 4', value: 'all', required: true, max: 100 },
    ],
    run: async (bot, i) => {
      const { start, end } = parseWhen(i.options.getString('when', true)!, getConfig(bot.ctx, i.guildId).timezone, bot.ctx.now());
      const target = parseTarget(i.guild, i.options.getString('target', true)!);
      const rules = parseRules(i.options.getString('rules', true)!);
      const name = i.options.getString('name', true)!;
      const b = createBooster(
        bot.ctx,
        i.guildId,
        { name, multiplier: num(i.options.getString('multiplier', true), 'Multiplier', 0.1, 100), startsAt: start, endsAt: end, targetType: target.type, targetId: target.id, ...rules, reason: name },
        i.user.id,
      );
      await reply(i, `🚀 Booster saved: ${boosterText(b, bot.ctx.now())}${b.targetType === 'guild' ? '\nIt is announced when it starts and ends (if an announcement channel is set).' : ''}`);
    },
  },
  {
    id: 'booster-end',
    label: 'End a booster',
    description: 'Stop a running booster early, or cancel one that has not started',
    emoji: '🛑',
    level: 'moderator',
    fields: (bot, guild) => {
      const list = currentBoosters(bot.ctx, guild.id);
      if (!list.length) throw new UserError('There are no boosters running or planned.');
      return [{ kind: 'select', id: 'booster', label: 'Booster', required: true, options: list.slice(0, 25).map((b) => ({ label: truncate(`${b.name} ×${b.multiplier}`, 100), value: String(b.id), description: b.targetType })) }];
    },
    run: async (bot, i) => {
      const b = endBooster(bot.ctx, i.guildId, Number(i.options.getString('booster', true)), i.user.id);
      await reply(i, `🛑 **${b.name}** has ended.`);
    },
  },
  {
    id: 'leaderboards',
    label: 'Leaderboard settings',
    description: 'Roles left off leaderboards, and the day weeks start',
    emoji: '🏆',
    level: 'admin',
    fields: (bot, guild) => {
      const s = getXpSettings(bot.ctx, guild.id);
      const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
      return [
        { kind: 'role', id: 'hidden', label: 'Roles left off leaderboards', multi: true, value: listXpRoles(bot.ctx, guild.id, 'hidden').map((r) => r.roleId) },
        { kind: 'select', id: 'week', label: `Weeks start on (${getConfig(bot.ctx, guild.id).timezone})`, required: true, options: days.map((d, k) => ({ label: d, value: String(k + 1), default: s.weekStart === k + 1 })) as never },
      ];
    },
    run: async (bot, i) => {
      setXpRoleList(bot.ctx, i.guildId, 'hidden', (i.options as unknown as { getIds(n: string): string[] | null }).getIds('hidden') ?? [], i.user.id);
      updateXpSettings(bot.ctx, i.guildId, { weekStart: Number(i.options.getString('week', true)) }, i.user.id);
      await saved(bot, i);
    },
  },
  {
    id: 'reset',
    label: 'Reset a leaderboard',
    description: 'Start this week or month over now. Lifetime XP is never reset',
    emoji: '🔄',
    level: 'admin',
    fields: () => [
      { kind: 'select', id: 'which', label: 'Which leaderboard', required: true, options: [{ label: 'Weekly', value: 'week' }, { label: 'Monthly', value: 'month' }] },
      { kind: 'text', id: 'reason', label: 'Reason', description: 'Saved in the staff log', required: true, max: 300 },
    ],
    run: async (bot, i) => {
      const kind = i.options.getString('which', true) as 'week' | 'month';
      await askConfirm(bot, i, 'xp.reset', { kind, reason: i.options.getString('reason', true) }, embed(COLORS.warn, `Reset the ${kind}ly leaderboard?`, `A new ${kind} starts now. The old standings are kept (they show as "last ${kind}"), and lifetime XP is not touched.`));
    },
  },
  {
    id: 'card',
    label: 'Rank card style',
    description: 'Background, colour, logo and font of /xp rank cards',
    emoji: '🎨',
    level: 'admin',
    fields: (bot, guild) => {
      const c = getXpSettings(bot.ctx, guild.id).card;
      return [
        { kind: 'text', id: 'accent', label: 'Accent colour', description: 'e.g. #ffb347', value: c.accent, required: true, max: 7 },
        { kind: 'text', id: 'background', label: 'Background colour (optional)', description: 'Empty: dark or light, as each member picks', value: c.background, max: 7 },
        { kind: 'text', id: 'background_url', label: 'Background picture link (optional)', description: 'A https link to a PNG or JPG, about 934 × 282', value: c.backgroundUrl, max: 300 },
        { kind: 'text', id: 'logo_url', label: 'Logo link (optional)', description: 'Shown bottom right instead of the emojitown name', value: c.logoUrl, max: 300 },
        {
          kind: 'select',
          id: 'font',
          label: 'Font',
          required: true,
          options: (['sans', 'serif', 'mono'] as const).map((f) => ({ label: { sans: 'Sans serif', serif: 'Serif', mono: 'Monospace' }[f], value: f, default: c.font === f })) as never,
        },
      ];
    },
    run: async (bot, i) => {
      const colour = (v: string | null, label: string) => {
        if (!v) return null;
        if (!/^#?[0-9a-f]{6}$/i.test(v.trim())) throw new UserError(`**${label}** must look like #ffb347.`);
        return `#${v.trim().replace(/^#/, '').toLowerCase()}`;
      };
      const link = (v: string | null, label: string) => {
        if (!v) return null;
        if (!/^https:\/\/\S+$/i.test(v.trim())) throw new UserError(`**${label}** must be a https:// link.`);
        return v.trim();
      };
      updateXpSettings(
        bot.ctx,
        i.guildId,
        {
          card: {
            accent: colour(i.options.getString('accent', true), 'Accent colour')!,
            background: colour(i.options.getString('background'), 'Background colour'),
            backgroundUrl: link(i.options.getString('background_url'), 'Background picture'),
            logoUrl: link(i.options.getString('logo_url'), 'Logo'),
            font: (i.options.getString('font', true) as 'sans' | 'serif' | 'mono') ?? 'sans',
          },
        },
        i.user.id,
      );
      await reply(i, '🎨 Saved. Try it with `/xp rank`.');
    },
  },
];

export const xpPanel: Panel = { name: 'xp', intro: (bot, guild) => xpIntro(bot, guild), actions: ACTIONS };

export function xpHelp(bot: Bot, guildId: string): EmbedBuilder {
  const s = getXpSettings(bot.ctx, guildId);
  const on = EARN_SOURCES.filter((x) => s.sources[x].enabled).map((x) => `${SOURCE_LABEL[x]} (${sourceText(x, s)})`);
  return embed(COLORS.brand, `${STAR} XP and levels`).addFields(
    field('Earning', `${on.join(' · ') || 'Chat XP is off'}${s.gameMultiplier ? ' · Winning games (Halloween, Advent, Townle)' : ''}.`),
    field('Levels', `Level 1 is ${n(s.levelBase)} XP${s.levelStep ? `, and each level after needs ${n(s.levelStep)} XP more than the last` : ', and every level after needs the same'}. Some levels give a role.`),
    field('Commands', '`/xp rank` your card (add `theme:` for light or dark) · `/xp leaderboard` · `/xp boost` running boosters · `/xp privacy` hide yourself from leaderboards · `/xp ping off` no pings from level-ups'),
  );
}

export const xpHandlers: HandlerSet = {
  chat: {
    'xp rank': rank,
    'xp leaderboard': async (bot, i) => {
      const board = (i.options.getString('type') as Board | null) ?? 'lifetime';
      await reply(i, leaderboardView(bot, i.guildId, i.user.id, board, i.options.getInteger('page') ?? 1));
    },
    'xp boost': async (bot, i) => reply(i, { embeds: [boostView(bot, i.guildId, i.user.id, i.channelId, rolesOf(i.member))] }),
    'xp ping': async (bot, i) => {
      const on = i.options.getString('state', true) === 'on';
      setMemberPrefs(bot.ctx, i.guildId, i.user.id, { pings: on });
      await reply(i, on ? '🔔 XP messages will ping you again.' : "🔕 XP messages won't ping you anymore. They'll show your name instead.");
    },
    'xp privacy': async (bot, i) => {
      const hide = i.options.getString('leaderboard', true) === 'hide';
      setMemberPrefs(bot.ctx, i.guildId, i.user.id, { hidden: hide });
      await reply(i, hide ? "🙈 You're hidden from XP leaderboards. You still earn XP and can see your own rank." : "👀 You're back on XP leaderboards.");
    },
    'xp-admin give': async (bot, i) => {
      const user = i.options.getUser('member', true);
      const r = adjustXp(bot.ctx, i.guildId, user.id, i.options.getInteger('amount', true), i.user.id, i.options.getString('reason', true));
      await reply(i, `${r.amount > 0 ? 'Gave' : 'Took'} **${n(Math.abs(r.amount))} XP** ${r.amount > 0 ? 'to' : 'from'} ${memberName(bot, i.guildId, user.id)}. They're now level **${r.levelAfter}** with ${n(totalXp(bot.ctx, i.guildId, user.id))} XP.`);
    },
  },
  components: {
    xplb: async (bot, i, [board, page]) => {
      if (!i.isButton() || !BOARDS.includes(board as Board)) return;
      await i.update(leaderboardView(bot, i.guildId, i.user.id, board as Board, Number(page)));
    },
  },
  confirms: {
    'xp.import': {
      level: 'admin',
      run: async (bot, i, p: { plan: PlannedImport[]; label: string }) => {
        const changed = applyImport(bot.ctx, i.guildId, p.plan, i.user.id, p.label);
        return `📥 Imported: ${changed} member${changed === 1 ? '' : 's'} went up. Level roles are updated over the next minute.`;
      },
    },
    'xp.adjust': {
      level: 'admin',
      run: async (bot, i, p: { userId: string; amount: number; reason: string }) => {
        const before = totalXp(bot.ctx, i.guildId, p.userId);
        const r = adjustXp(bot.ctx, i.guildId, p.userId, p.amount, i.user.id, p.reason);
        return `**What changed**\n**<@${p.userId}>'s XP:** ${before} → ${before + r.amount} (level ${r.levelAfter})`;
      },
    },
    'xp.reset': {
      level: 'admin',
      run: async (bot, i, p: { kind: 'week' | 'month'; reason: string }) => {
        resetPeriod(bot.ctx, i.guildId, p.kind, i.user.id, p.reason);
        return `🔄 The ${p.kind}ly leaderboard starts over from now.`;
      },
    },
  },
};

