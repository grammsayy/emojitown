import { DateTime } from 'luxon';
import { audit } from './audit.js';
import { getConfig } from './config.js';
import { tx, type Ctx } from './context.js';
import { UserError } from './errors.js';
import { getCurrentEvent, type Feature } from './events.js';
import { getSettings as townleSettings } from './townle/settings.js';

// XP: members earn it by chatting, talking in voice, reacting, posting GIFs
// and winning games. Every award is stored as an event, with running totals
// per period (lifetime, day, week, month) and source for leaderboards.

export const EARN_SOURCES = ['message', 'voice', 'reaction', 'super_reaction', 'gif'] as const;
export type EarnSource = (typeof EARN_SOURCES)[number];
export type XpSource = EarnSource | 'game' | 'manual' | 'migration' | 'import';
export const SOURCE_LABEL: Record<XpSource, string> = {
  message: 'Messages',
  voice: 'Voice',
  reaction: 'Reactions',
  super_reaction: 'Super Reactions',
  gif: 'GIFs',
  game: 'Game wins',
  manual: 'Given by staff',
  migration: 'Carried over from candy',
  import: 'Imported from another bot',
};

export interface SourceSettings {
  enabled: boolean;
  /** XP per award: a random amount from min to max. Voice: per minute. */
  min: number;
  max: number;
  /** Seconds before the same member can earn from this source again (not used for voice). */
  cooldownS: number;
}

export interface CardStyle {
  /** Card background colour per theme, as #rrggbb. */
  background: string | null;
  accent: string;
  logoUrl: string | null;
  backgroundUrl: string | null;
  font: 'sans' | 'serif' | 'mono';
}

export interface XpSettings {
  sources: Record<EarnSource, SourceSettings>;
  /** Voice XP only counts with at least this many people (not bots) in the channel. */
  voiceMinPeople: number;
  /** Game XP = the game's own reward × this. 0 turns game XP off. */
  gameMultiplier: number;
  /** XP for level 1. */
  levelBase: number;
  /** Each level needs this much more than the one before (0 = every level costs the same). */
  levelStep: number;
  /** 'highest': only the highest level role reached. 'stack': every level role reached. */
  roleMode: 'highest' | 'stack';
  /** Multiplier roles: false = the highest applies, true = they multiply together. */
  multiplierStack: boolean;
  /** No member's total multiplier goes above this. */
  maxMultiplier: number;
  /** Weekly leaderboards start on this weekday (1 = Monday … 7 = Sunday), in the server's timezone. */
  weekStart: number;
  /** Where level-ups and server-wide boosters are announced (null: not announced). */
  announceChannelId: string | null;
  card: CardStyle;
}

export const DEFAULT_XP_SETTINGS: XpSettings = {
  sources: {
    message: { enabled: true, min: 15, max: 25, cooldownS: 60 },
    voice: { enabled: true, min: 10, max: 10, cooldownS: 60 },
    reaction: { enabled: true, min: 2, max: 2, cooldownS: 30 },
    super_reaction: { enabled: true, min: 5, max: 5, cooldownS: 30 },
    gif: { enabled: true, min: 5, max: 5, cooldownS: 60 },
  },
  voiceMinPeople: 2,
  gameMultiplier: 1,
  levelBase: 100,
  levelStep: 50,
  roleMode: 'highest',
  multiplierStack: false,
  maxMultiplier: 5,
  weekStart: 1,
  announceChannelId: null,
  card: { background: null, accent: '#ffb347', logoUrl: null, backgroundUrl: null, font: 'sans' },
};

export function getXpSettings(ctx: Ctx, guildId: string): XpSettings {
  const r = ctx.db.prepare('SELECT settings_json FROM xp_settings WHERE guild_id = ?').get(guildId) as { settings_json: string } | undefined;
  if (!r) return structuredClone(DEFAULT_XP_SETTINGS);
  const saved = JSON.parse(r.settings_json) as Partial<XpSettings>;
  return {
    ...DEFAULT_XP_SETTINGS,
    ...saved,
    sources: { ...DEFAULT_XP_SETTINGS.sources, ...saved.sources },
    card: { ...DEFAULT_XP_SETTINGS.card, ...saved.card },
  };
}

export function updateXpSettings(ctx: Ctx, guildId: string, patch: Partial<XpSettings>, actorId: string): XpSettings {
  return tx(ctx, () => {
    const before = getXpSettings(ctx, guildId);
    const after: XpSettings = { ...before, ...patch, sources: { ...before.sources, ...patch.sources }, card: { ...before.card, ...patch.card } };
    ctx.db
      .prepare('INSERT INTO xp_settings (guild_id, settings_json) VALUES (?, ?) ON CONFLICT (guild_id) DO UPDATE SET settings_json = excluded.settings_json')
      .run(guildId, JSON.stringify(after));
    const changed = (Object.keys(patch) as (keyof XpSettings)[]).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]));
    if (changed.length) {
      audit(ctx, { guildId, actorId, action: 'xp.settings', before: Object.fromEntries(changed.map((k) => [k, before[k]])), after: Object.fromEntries(changed.map((k) => [k, after[k]])) });
    }
    return after;
  });
}

// ── Levels ───────────────────────────────────────────────────────────

/** Total XP needed to reach a level. */
export function xpForLevel(s: Pick<XpSettings, 'levelBase' | 'levelStep'>, level: number): number {
  return level * s.levelBase + (s.levelStep * level * (level - 1)) / 2;
}

export interface Progress {
  level: number;
  /** XP earned inside the current level. */
  into: number;
  /** XP the current level takes in total. */
  needed: number;
}

export function progressFor(s: Pick<XpSettings, 'levelBase' | 'levelStep'>, xp: number): Progress {
  let level = 0;
  while (level < 10_000 && xpForLevel(s, level + 1) <= xp) level++;
  return { level, into: xp - xpForLevel(s, level), needed: s.levelBase + s.levelStep * level };
}

// ── Roles ────────────────────────────────────────────────────────────

export type XpRoleKind = 'level' | 'blacklist' | 'multiplier' | 'hidden';

export interface XpRole {
  kind: XpRoleKind;
  roleId: string;
  level: number | null;
  multiplier: number | null;
  /** Level roles: the message posted when someone reaches it ({user}, {level}, {role}). */
  message: string | null;
}

export function listXpRoles(ctx: Ctx, guildId: string, kind: XpRoleKind): XpRole[] {
  return (
    ctx.db.prepare('SELECT * FROM xp_roles WHERE guild_id = ? AND kind = ? ORDER BY level, multiplier DESC').all(guildId, kind) as Record<string, any>[]
  ).map((r) => ({ kind: r.kind, roleId: r.role_id, level: r.level, multiplier: r.multiplier, message: r.message ?? null }));
}

export function setXpRole(ctx: Ctx, guildId: string, kind: XpRoleKind, roleId: string, value: { level?: number; multiplier?: number; message?: string | null } | null, actorId: string): void {
  tx(ctx, () => {
    const before = ctx.db.prepare('SELECT level, multiplier FROM xp_roles WHERE guild_id = ? AND kind = ? AND role_id = ?').get(guildId, kind, roleId) ?? null;
    if (!value) ctx.db.prepare('DELETE FROM xp_roles WHERE guild_id = ? AND kind = ? AND role_id = ?').run(guildId, kind, roleId);
    else
      ctx.db
        .prepare(
          `INSERT INTO xp_roles (guild_id, kind, role_id, level, multiplier, message) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (guild_id, kind, role_id) DO UPDATE SET level = excluded.level, multiplier = excluded.multiplier, message = excluded.message`,
        )
        .run(guildId, kind, roleId, value.level ?? null, value.multiplier ?? null, value.message?.trim() || null);
    audit(ctx, { guildId, actorId, action: `xp.role.${kind}`, targetId: null, before: before ?? { roleId }, after: value ? { roleId, ...value } : { roleId, removed: true } });
    if (kind === 'level') markAllForRoleSync(ctx, guildId);
  });
}

/** Replaces the whole list of roles of one kind (blacklist, hidden). */
export function setXpRoleList(ctx: Ctx, guildId: string, kind: 'blacklist' | 'hidden', roleIds: string[], actorId: string): void {
  tx(ctx, () => {
    const before = listXpRoles(ctx, guildId, kind).map((r) => r.roleId);
    ctx.db.prepare('DELETE FROM xp_roles WHERE guild_id = ? AND kind = ?').run(guildId, kind);
    for (const id of new Set(roleIds)) ctx.db.prepare('INSERT INTO xp_roles (guild_id, kind, role_id) VALUES (?, ?, ?)').run(guildId, kind, id);
    audit(ctx, { guildId, actorId, action: `xp.role.${kind}`, before, after: [...new Set(roleIds)] });
  });
}

/** Remembers a member's roles, so multipliers and blacklists apply to XP earned outside a Discord event (game wins). */
export function setMemberRoles(ctx: Ctx, guildId: string, userId: string, roleIds: string[]): void {
  ctx.db
    .prepare('INSERT INTO xp_member_roles (guild_id, user_id, roles_json) VALUES (?, ?, ?) ON CONFLICT (guild_id, user_id) DO UPDATE SET roles_json = excluded.roles_json')
    .run(guildId, userId, JSON.stringify(roleIds));
}

export function memberRoles(ctx: Ctx, guildId: string, userId: string): string[] {
  const r = ctx.db.prepare('SELECT roles_json FROM xp_member_roles WHERE guild_id = ? AND user_id = ?').get(guildId, userId) as { roles_json: string } | undefined;
  return r ? JSON.parse(r.roles_json) : [];
}

/** Level roles a member at `level` should have. */
export function desiredLevelRoles(ctx: Ctx, guildId: string, level: number): string[] {
  const reached = listXpRoles(ctx, guildId, 'level').filter((r) => (r.level ?? 0) <= level);
  if (getXpSettings(ctx, guildId).roleMode === 'stack') return reached.map((r) => r.roleId);
  const top = reached.at(-1);
  return top ? reached.filter((r) => r.level === top.level).map((r) => r.roleId) : [];
}

export function levelRoleGrants(ctx: Ctx, guildId: string, userId: string): { roleId: string; preexisting: boolean }[] {
  return (ctx.db.prepare('SELECT role_id, preexisting FROM xp_role_grants WHERE guild_id = ? AND user_id = ?').all(guildId, userId) as { role_id: string; preexisting: number }[]).map((r) => ({
    roleId: r.role_id,
    preexisting: !!r.preexisting,
  }));
}

export function recordLevelRole(ctx: Ctx, guildId: string, userId: string, roleId: string, granted: boolean, preexisting = false): void {
  if (granted) {
    ctx.db.prepare('INSERT OR IGNORE INTO xp_role_grants (guild_id, user_id, role_id, preexisting) VALUES (?, ?, ?, ?)').run(guildId, userId, roleId, preexisting ? 1 : 0);
    if (!preexisting) audit(ctx, { guildId, actorId: 'system', action: 'xp.level-role.add', targetId: userId, after: { roleId } });
  } else {
    ctx.db.prepare('DELETE FROM xp_role_grants WHERE guild_id = ? AND user_id = ? AND role_id = ?').run(guildId, userId, roleId);
    if (!preexisting) audit(ctx, { guildId, actorId: 'system', action: 'xp.level-role.remove', targetId: userId, before: { roleId } });
  }
}

function markPending(ctx: Ctx, guildId: string, userId: string, announceLevel: number | null): void {
  ctx.db
    .prepare(
      `INSERT INTO xp_pending (guild_id, user_id, announce_level) VALUES (?, ?, ?)
       ON CONFLICT (guild_id, user_id) DO UPDATE SET announce_level = COALESCE(excluded.announce_level, xp_pending.announce_level)`,
    )
    .run(guildId, userId, announceLevel);
}

/** After level roles change, every member with XP is checked again. */
function markAllForRoleSync(ctx: Ctx, guildId: string): void {
  ctx.db
    .prepare(
      `INSERT OR IGNORE INTO xp_pending (guild_id, user_id) SELECT guild_id, user_id FROM xp_totals WHERE guild_id = ? AND period = 'life' AND source = 'all'
       UNION SELECT guild_id, user_id FROM xp_role_grants WHERE guild_id = ?`,
    )
    .run(guildId, guildId);
}

export function takePending(ctx: Ctx, guildId: string, limit = 25): { userId: string; announceLevel: number | null }[] {
  return tx(ctx, () => {
    const rows = ctx.db.prepare('SELECT user_id, announce_level FROM xp_pending WHERE guild_id = ? LIMIT ?').all(guildId, limit) as { user_id: string; announce_level: number | null }[];
    for (const r of rows) ctx.db.prepare('DELETE FROM xp_pending WHERE guild_id = ? AND user_id = ?').run(guildId, r.user_id);
    return rows.map((r) => ({ userId: r.user_id, announceLevel: r.announce_level }));
  });
}

// ── Periods ──────────────────────────────────────────────────────────

export type PeriodKind = 'week' | 'month';

function zone(ctx: Ctx, guildId: string): string {
  return getConfig(ctx, guildId).timezone;
}

/** When the period containing `ms` began: its natural start, or a staff reset after that. */
export function periodStart(ctx: Ctx, guildId: string, kind: PeriodKind, ms = ctx.now()): number {
  const dt = DateTime.fromMillis(ms, { zone: zone(ctx, guildId) }).startOf('day');
  const natural =
    kind === 'month' ? dt.startOf('month').toMillis() : dt.minus({ days: (dt.weekday - getXpSettings(ctx, guildId).weekStart + 7) % 7 }).toMillis();
  const reset = ctx.db.prepare('SELECT MAX(reset_at) r FROM xp_period_resets WHERE guild_id = ? AND kind = ? AND reset_at >= ? AND reset_at <= ?').get(guildId, kind, natural, ms) as {
    r: number | null;
  };
  return Math.max(natural, reset.r ?? 0);
}

export const periodKey = (kind: PeriodKind, start: number) => `${kind === 'week' ? 'w' : 'm'}:${start}`;

export function currentPeriod(ctx: Ctx, guildId: string, kind: PeriodKind): string {
  return periodKey(kind, periodStart(ctx, guildId, kind));
}

export function previousPeriod(ctx: Ctx, guildId: string, kind: PeriodKind): string {
  return periodKey(kind, periodStart(ctx, guildId, kind, periodStart(ctx, guildId, kind) - 1));
}

/** Starts a new weekly or monthly leaderboard now. Earlier periods are kept. */
export function resetPeriod(ctx: Ctx, guildId: string, kind: PeriodKind, actorId: string, reason: string): void {
  if (!reason.trim()) throw new UserError('A reason is required.');
  tx(ctx, () => {
    ctx.db.prepare('INSERT INTO xp_period_resets (guild_id, kind, reset_at) VALUES (?, ?, ?)').run(guildId, kind, ctx.now());
    audit(ctx, { guildId, actorId, action: `xp.reset.${kind}`, reason });
  });
}

// ── Boosters ─────────────────────────────────────────────────────────

export type BoosterTarget = 'guild' | 'member' | 'role' | 'channel' | 'event';

export interface Booster {
  id: number;
  name: string;
  multiplier: number;
  startsAt: number;
  endsAt: number;
  targetType: BoosterTarget;
  targetId: string | null;
  /** Empty: every earning source. */
  sources: XpSource[];
  priority: number;
  /** While this booster applies, the total multiplier is capped at this. */
  maxTotal: number | null;
  createdBy: string;
  reason: string | null;
  announcedStart: boolean;
  announcedEnd: boolean;
}

function boosterFromRow(r: Record<string, any>): Booster {
  return {
    id: r.id,
    name: r.name,
    multiplier: r.multiplier,
    startsAt: r.starts_at,
    endsAt: r.ends_at,
    targetType: r.target_type,
    targetId: r.target_id,
    sources: JSON.parse(r.sources_json),
    priority: r.priority,
    maxTotal: r.max_total,
    createdBy: r.created_by,
    reason: r.reason,
    announcedStart: !!r.announced_start,
    announcedEnd: !!r.announced_end,
  };
}

export type BoosterInput = Omit<Booster, 'id' | 'announcedStart' | 'announcedEnd' | 'createdBy'>;

export function createBooster(ctx: Ctx, guildId: string, b: BoosterInput, actorId: string): Booster {
  if (!b.name.trim()) throw new UserError('Give the booster a name.');
  if (!(b.multiplier > 0) || b.multiplier > 100) throw new UserError('The multiplier must be more than 0 and at most 100 (e.g. 2 for double XP).');
  if (b.endsAt <= b.startsAt) throw new UserError('A booster has to end after it starts.');
  if (b.endsAt <= ctx.now()) throw new UserError('That booster would already be over.');
  if (b.targetType !== 'guild' && !b.targetId) throw new UserError('Say who or what the booster applies to.');
  return tx(ctx, () => {
    const info = ctx.db
      .prepare(
        `INSERT INTO xp_boosters (guild_id, name, multiplier, starts_at, ends_at, target_type, target_id, sources_json, priority, max_total, created_by, reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(guildId, b.name.trim(), b.multiplier, b.startsAt, b.endsAt, b.targetType, b.targetId, JSON.stringify(b.sources), b.priority, b.maxTotal, actorId, b.reason);
    const booster = getBooster(ctx, guildId, info.lastInsertRowid)!;
    audit(ctx, { guildId, actorId, action: 'xp.booster.create', after: booster, reason: b.reason });
    return booster;
  });
}

export function getBooster(ctx: Ctx, guildId: string, id: number): Booster | null {
  const r = ctx.db.prepare('SELECT * FROM xp_boosters WHERE guild_id = ? AND id = ?').get(guildId, id);
  return r ? boosterFromRow(r as Record<string, any>) : null;
}

/** Boosters running now or starting later. */
export function currentBoosters(ctx: Ctx, guildId: string): Booster[] {
  return (ctx.db.prepare('SELECT * FROM xp_boosters WHERE guild_id = ? AND ends_at > ? ORDER BY starts_at, id').all(guildId, ctx.now()) as Record<string, any>[]).map(boosterFromRow);
}

export function endBooster(ctx: Ctx, guildId: string, id: number, actorId: string): Booster {
  return tx(ctx, () => {
    const b = getBooster(ctx, guildId, id);
    if (!b || b.endsAt <= ctx.now()) throw new UserError('That booster has already ended.');
    const at = Math.max(b.startsAt, ctx.now());
    ctx.db.prepare('UPDATE xp_boosters SET ends_at = ? WHERE id = ?').run(at, id);
    // One that never started is simply cancelled: nothing to announce.
    if (b.startsAt > ctx.now()) ctx.db.prepare('UPDATE xp_boosters SET announced_start = 1, announced_end = 1 WHERE id = ?').run(id);
    audit(ctx, { guildId, actorId, action: 'xp.booster.end', before: b });
    return getBooster(ctx, guildId, id)!;
  });
}

/** Server-wide boosters whose start or end hasn't been announced yet. */
export function boosterAnnouncements(ctx: Ctx, guildId: string): { booster: Booster; kind: 'start' | 'end' }[] {
  const rows = (
    ctx.db
      .prepare("SELECT * FROM xp_boosters WHERE guild_id = ? AND target_type = 'guild' AND ((announced_start = 0 AND starts_at <= ?) OR (announced_end = 0 AND ends_at <= ?))")
      .all(guildId, ctx.now(), ctx.now()) as Record<string, any>[]
  ).map(boosterFromRow);
  const out: { booster: Booster; kind: 'start' | 'end' }[] = [];
  for (const b of rows) {
    if (!b.announcedStart && b.endsAt > ctx.now()) out.push({ booster: b, kind: 'start' });
    else if (!b.announcedEnd && b.endsAt <= ctx.now()) out.push({ booster: b, kind: 'end' });
  }
  return out;
}

export function markBoosterAnnounced(ctx: Ctx, id: number, kind: 'start' | 'end'): void {
  // An end announcement also covers a start that was never announced.
  ctx.db.prepare(kind === 'start' ? 'UPDATE xp_boosters SET announced_start = 1 WHERE id = ?' : 'UPDATE xp_boosters SET announced_start = 1, announced_end = 1 WHERE id = ?').run(id);
}

function gameLive(ctx: Ctx, guildId: string, game: string): boolean {
  if (game === 'townle') return townleSettings(ctx, guildId).enabled;
  return getCurrentEvent(ctx, guildId, game as Feature)?.state === 'active';
}

export interface Multiplier {
  total: number;
  /** From multiplier roles. */
  role: number;
  boosters: Booster[];
}

/**
 * A member's XP multiplier for one source: their multiplier roles (the highest,
 * or all multiplied when stacking is on) times the boosters that apply.
 * Boosters with different priorities multiply; among boosters with the same
 * priority only the biggest counts. The result is capped by the server's
 * maximum and by any booster's own maximum.
 */
export function multiplierFor(ctx: Ctx, guildId: string, userId: string, source: XpSource, channelId: string | null = null, roles = memberRoles(ctx, guildId, userId)): Multiplier {
  const s = getXpSettings(ctx, guildId);
  const roleMults = listXpRoles(ctx, guildId, 'multiplier')
    .filter((r) => roles.includes(r.roleId) && r.multiplier)
    .map((r) => r.multiplier!);
  const role = roleMults.length ? (s.multiplierStack ? roleMults.reduce((a, b) => a * b, 1) : Math.max(...roleMults)) : 1;
  const now = ctx.now();
  const applicable = currentBoosters(ctx, guildId).filter(
    (b) =>
      b.startsAt <= now &&
      (!b.sources.length || b.sources.includes(source)) &&
      (b.targetType === 'guild' ||
        (b.targetType === 'member' && b.targetId === userId) ||
        (b.targetType === 'role' && roles.includes(b.targetId!)) ||
        (b.targetType === 'channel' && b.targetId === channelId) ||
        (b.targetType === 'event' && gameLive(ctx, guildId, b.targetId!))),
  );
  const byPriority = new Map<number, Booster>();
  for (const b of applicable) {
    const cur = byPriority.get(b.priority);
    if (!cur || b.multiplier > cur.multiplier) byPriority.set(b.priority, b);
  }
  const boosters = [...byPriority.values()].sort((a, b) => b.priority - a.priority);
  let total = role * boosters.reduce((a, b) => a * b.multiplier, 1);
  for (const b of boosters) if (b.maxTotal) total = Math.min(total, b.maxTotal);
  total = Math.min(total, s.maxMultiplier);
  return { total: Math.round(total * 100) / 100, role, boosters };
}

// ── Earning ──────────────────────────────────────────────────────────

export function isBlacklisted(ctx: Ctx, guildId: string, roles: string[]): boolean {
  const bl = listXpRoles(ctx, guildId, 'blacklist').map((r) => r.roleId);
  return roles.some((r) => bl.includes(r));
}

/** True when the member earned from this source less than `cooldownS` seconds ago. */
export function onCooldown(ctx: Ctx, guildId: string, userId: string, source: XpSource, cooldownS: number): boolean {
  if (cooldownS <= 0) return false;
  const r = ctx.db.prepare('SELECT MAX(created_at) t FROM xp_events WHERE guild_id = ? AND user_id = ? AND source = ?').get(guildId, userId, source) as { t: number | null };
  return r.t !== null && ctx.now() - r.t < cooldownS * 1000;
}

export function totalXp(ctx: Ctx, guildId: string, userId: string, period = 'life', source = 'all'): number {
  const r = ctx.db.prepare('SELECT amount FROM xp_totals WHERE guild_id = ? AND period = ? AND source = ? AND user_id = ?').get(guildId, period, source, userId) as { amount: number } | undefined;
  return r?.amount ?? 0;
}

export interface AwardInput {
  guildId: string;
  userId: string;
  source: XpSource;
  /** XP before multipliers. */
  base: number;
  channelId?: string | null;
  /** Unique per award; repeating a ref does nothing. */
  ref?: string | null;
  actorId?: string | null;
  reason?: string | null;
  /** Roles as Discord shows them right now (also saved for later). */
  roles?: string[];
}

export interface AwardResult {
  amount: number;
  multiplier: number;
  /** Earned nothing because of a blacklisted role. */
  blocked: boolean;
  levelBefore: number;
  levelAfter: number;
}

/**
 * Gives XP once. Earned XP is scaled by the member's multiplier; staff
 * changes are exact. A blacklisted role blocks every kind of XP, including
 * staff rewards. Lifetime XP never goes below zero.
 */
export function awardXp(ctx: Ctx, input: AwardInput): AwardResult {
  return tx(ctx, () => {
    const { guildId, userId } = input;
    const s = getXpSettings(ctx, guildId);
    if (input.roles) setMemberRoles(ctx, guildId, userId, input.roles);
    const roles = input.roles ?? memberRoles(ctx, guildId, userId);
    const before = totalXp(ctx, guildId, userId);
    const level = progressFor(s, before).level;
    const none = (blocked: boolean): AwardResult => ({ amount: 0, multiplier: 1, blocked, levelBefore: level, levelAfter: level });
    if (input.ref && ctx.db.prepare('SELECT 1 FROM xp_events WHERE guild_id = ? AND ref = ?').get(guildId, input.ref)) return none(false);
    const carried = input.source === 'migration' || input.source === 'import';
    if (isBlacklisted(ctx, guildId, roles) && !carried) return none(true);
    const exact = input.source === 'manual' || carried;
    let base = input.base;
    if (input.source === 'game') base = Math.round(base * s.gameMultiplier);
    const mult = exact ? 1 : multiplierFor(ctx, guildId, userId, input.source, input.channelId ?? null, roles).total;
    let amount = Math.round(base * mult);
    if (amount < 0) amount = Math.max(amount, -before);
    if (amount === 0) return none(false);
    ctx.db
      .prepare('INSERT INTO xp_events (guild_id, user_id, source, base, multiplier, amount, channel_id, ref, actor_id, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(guildId, userId, input.source, input.base, mult, amount, input.channelId ?? null, input.ref ?? null, input.actorId ?? null, input.reason ?? null, ctx.now());
    const periods = ['life', `d:${DateTime.fromMillis(ctx.now(), { zone: zone(ctx, guildId) }).toISODate()}`, currentPeriod(ctx, guildId, 'week'), currentPeriod(ctx, guildId, 'month')];
    for (const period of periods) {
      for (const source of [input.source, 'all']) {
        ctx.db
          .prepare(
            `INSERT INTO xp_totals (guild_id, user_id, period, source, amount) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT (guild_id, period, source, user_id) DO UPDATE SET amount = amount + excluded.amount`,
          )
          .run(guildId, userId, period, source, amount);
      }
    }
    const after = progressFor(s, before + amount).level;
    // Imported and carried-over XP updates roles quietly: no flood of level-up posts.
    if (after !== level) markPending(ctx, guildId, userId, after > level && !carried ? after : null);
    return { amount, multiplier: mult, blocked: false, levelBefore: level, levelAfter: after };
  });
}

/** Staff give (positive) or take (negative) XP. */
export function adjustXp(ctx: Ctx, guildId: string, userId: string, amount: number, actorId: string, reason: string): AwardResult {
  if (!Number.isInteger(amount) || amount === 0) throw new UserError('The amount must be a whole number other than 0.');
  if (!reason.trim()) throw new UserError('A reason is required.');
  return tx(ctx, () => {
    const r = awardXp(ctx, { guildId, userId, source: 'manual', base: amount, actorId, reason });
    if (r.blocked) throw new UserError('That member has an XP blacklist role, so they get no XP, including from staff.');
    audit(ctx, { guildId, actorId, action: 'xp.adjust', targetId: userId, after: { amount: r.amount, level: r.levelAfter }, reason });
    return r;
  });
}

// ── Leaderboards ─────────────────────────────────────────────────────

export const BOARDS = ['lifetime', 'weekly', 'monthly', 'voice', 'game', 'reaction', 'gif', 'improved'] as const;
export type Board = (typeof BOARDS)[number];
export const BOARD_LABEL: Record<Board, string> = {
  lifetime: 'All time',
  weekly: 'This week',
  monthly: 'This month',
  voice: 'Voice (all time)',
  game: 'Game wins (all time)',
  reaction: 'Reactions (all time)',
  gif: 'GIFs (all time)',
  improved: 'Most improved (this week vs last)',
};

const BOARD_SOURCES: Partial<Record<Board, string[]>> = { voice: ['voice'], game: ['game'], reaction: ['reaction', 'super_reaction'], gif: ['gif'] };

export interface Standing {
  userId: string;
  xp: number;
  rank: number;
  /** Places moved since the previous period (positive = up), or null when they weren't ranked then. */
  change: number | null;
}

function sums(ctx: Ctx, guildId: string, period: string, sources: string[]): Map<string, number> {
  const rows = ctx.db
    .prepare(`SELECT user_id, SUM(amount) a FROM xp_totals WHERE guild_id = ? AND period = ? AND source IN (${sources.map(() => '?').join(',')}) GROUP BY user_id`)
    .all(guildId, period, ...sources) as { user_id: string; a: number }[];
  return new Map(rows.map((r) => [r.user_id, r.a]));
}

function visible(ctx: Ctx, guildId: string): (userId: string) => boolean {
  const hiddenUsers = new Set((ctx.db.prepare('SELECT user_id FROM xp_members WHERE guild_id = ? AND hide_leaderboard = 1').all(guildId) as { user_id: string }[]).map((r) => r.user_id));
  const departed = new Set((ctx.db.prepare('SELECT user_id FROM departed_members WHERE guild_id = ?').all(guildId) as { user_id: string }[]).map((r) => r.user_id));
  const hiddenRoles = listXpRoles(ctx, guildId, 'hidden').map((r) => r.roleId);
  return (u) => !hiddenUsers.has(u) && !departed.has(u) && !memberRoles(ctx, guildId, u).some((r) => hiddenRoles.includes(r));
}

function rankMap(values: Map<string, number>, keep: (u: string) => boolean): Map<string, number> {
  const sorted = [...values].filter(([u, v]) => v > 0 && keep(u)).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return new Map(sorted.map(([u], i) => [u, i + 1]));
}

/** Everyone on a leaderboard, best first, with how many places they moved since the previous period. */
export function standings(ctx: Ctx, guildId: string, board: Board): Standing[] {
  const keep = visible(ctx, guildId);
  const week = currentPeriod(ctx, guildId, 'week');
  const lastWeek = previousPeriod(ctx, guildId, 'week');
  let now: Map<string, number>;
  let then: Map<string, number>;
  if (board === 'weekly' || board === 'monthly') {
    const kind = board === 'weekly' ? 'week' : 'month';
    now = sums(ctx, guildId, currentPeriod(ctx, guildId, kind), ['all']);
    then = sums(ctx, guildId, previousPeriod(ctx, guildId, kind), ['all']);
  } else if (board === 'improved') {
    const cur = sums(ctx, guildId, week, ['all']);
    const prev = sums(ctx, guildId, lastWeek, ['all']);
    now = new Map([...cur].map(([u, v]) => [u, v - (prev.get(u) ?? 0)]));
    then = new Map();
  } else {
    // All-time boards: the change is against where everyone stood when this week began.
    const sources = BOARD_SOURCES[board] ?? ['all'];
    now = sums(ctx, guildId, 'life', sources);
    const thisWeek = sums(ctx, guildId, week, sources);
    then = new Map([...now].map(([u, v]) => [u, v - (thisWeek.get(u) ?? 0)]));
  }
  const ranks = rankMap(now, keep);
  const before = rankMap(then, keep);
  return [...ranks].map(([userId, rank]) => ({ userId, rank, xp: now.get(userId)!, change: before.has(userId) ? before.get(userId)! - rank : null }));
}

export function rankOf(ctx: Ctx, guildId: string, userId: string, board: Board): number | null {
  return standings(ctx, guildId, board).find((s) => s.userId === userId)?.rank ?? null;
}

// ── Member preferences ──────────────────────────────────────────────

export function memberPrefs(ctx: Ctx, guildId: string, userId: string): { hidden: boolean; theme: 'light' | 'dark'; pings: boolean } {
  const r = ctx.db.prepare('SELECT hide_leaderboard, theme, pings FROM xp_members WHERE guild_id = ? AND user_id = ?').get(guildId, userId) as
    | { hide_leaderboard: number; theme: string | null; pings: number }
    | undefined;
  return { hidden: !!r?.hide_leaderboard, theme: r?.theme === 'light' ? 'light' : 'dark', pings: r ? !!r.pings : true };
}

export function setMemberPrefs(ctx: Ctx, guildId: string, userId: string, patch: { hidden?: boolean; theme?: 'light' | 'dark'; pings?: boolean }): void {
  const cur = memberPrefs(ctx, guildId, userId);
  ctx.db
    .prepare(
      `INSERT INTO xp_members (guild_id, user_id, hide_leaderboard, theme, pings) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (guild_id, user_id) DO UPDATE SET hide_leaderboard = excluded.hide_leaderboard, theme = excluded.theme, pings = excluded.pings`,
    )
    .run(guildId, userId, (patch.hidden ?? cur.hidden) ? 1 : 0, patch.theme ?? cur.theme, (patch.pings ?? cur.pings) ? 1 : 0);
}

/** XP per source for one member (all time). */
export function sourceBreakdown(ctx: Ctx, guildId: string, userId: string): { source: XpSource; amount: number }[] {
  return (
    ctx.db.prepare("SELECT source, amount FROM xp_totals WHERE guild_id = ? AND period = 'life' AND user_id = ? AND source != 'all' AND amount != 0 ORDER BY amount DESC").all(guildId, userId) as {
      source: XpSource;
      amount: number;
    }[]
  ).map((r) => ({ source: r.source, amount: r.amount }));
}
