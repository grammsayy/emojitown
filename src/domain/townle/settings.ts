import { DateTime } from 'luxon';
import { audit } from '../audit.js';
import { tx, type Ctx } from '../context.js';
import { UserError } from '../errors.js';

export const CATEGORIES = ['character', 'phrase', 'place_object', 'everyday', 'episode', 'latest'] as const;
export type Category = (typeof CATEGORIES)[number];
/** What a weekday draws from: a category, or 'fan' (any approved fan puzzle). */
export type PoolKey = Category | 'fan';
export const POOL_KEYS: PoolKey[] = [...CATEGORIES, 'fan'];

/** How each category is shown to players ("Today: …"). */
export const CATEGORY_LABEL: Record<PoolKey, string> = {
  character: 'an emojitown character',
  phrase: 'a saying or idiom',
  place_object: 'a place or object from the show',
  everyday: 'everyday things: food, animals, jobs, objects',
  episode: 'an emojitown episode title',
  latest: 'something from the latest episode',
  fan: 'a fan-made puzzle',
};

export const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
export const DEFAULT_ROTATION: PoolKey[] = ['character', 'phrase', 'place_object', 'everyday', 'episode', 'fan', 'latest'];
export const DEFAULT_FALLBACK: Category[] = ['phrase', 'everyday'];
export const ATTEMPTS = 6;

export interface TownleSettings {
  enabled: boolean;
  name: string;
  emoji: string;
  inviteUrl: string | null;
  channelId: string | null;
  /** HH:mm in UTC. */
  resetTime: string;
  /** YYYY-MM-DD of puzzle #1. */
  launchDate: string | null;
  /** Monday to Sunday. */
  rotation: PoolKey[];
  fallback: Category[];
  scheduleAhead: number;
  minDictionary: number;
  candyReward: boolean;
  stockAlertDate: string | null;
}

export function getSettings(ctx: Ctx, guildId: string): TownleSettings {
  const r = ctx.db.prepare('SELECT * FROM townle_settings WHERE guild_id = ?').get(guildId) as Record<string, any> | undefined;
  return {
    enabled: !!r?.enabled,
    name: r?.name ?? 'Townle',
    emoji: r?.emoji ?? '🏙️',
    inviteUrl: r?.invite_url ?? null,
    channelId: r?.channel_id ?? null,
    resetTime: r?.reset_time ?? '00:00',
    launchDate: r?.launch_date ?? null,
    rotation: r?.rotation_json ? JSON.parse(r.rotation_json) : DEFAULT_ROTATION,
    fallback: r?.fallback_json ? JSON.parse(r.fallback_json) : DEFAULT_FALLBACK,
    scheduleAhead: r?.schedule_ahead ?? 14,
    minDictionary: r?.min_dictionary ?? 40,
    candyReward: r ? !!r.candy_reward : true,
    stockAlertDate: r?.stock_alert_date ?? null,
  };
}

const COLUMN: Record<keyof TownleSettings, string> = {
  enabled: 'enabled',
  name: 'name',
  emoji: 'emoji',
  inviteUrl: 'invite_url',
  channelId: 'channel_id',
  resetTime: 'reset_time',
  launchDate: 'launch_date',
  rotation: 'rotation_json',
  fallback: 'fallback_json',
  scheduleAhead: 'schedule_ahead',
  minDictionary: 'min_dictionary',
  candyReward: 'candy_reward',
  stockAlertDate: 'stock_alert_date',
};

function toDb(key: keyof TownleSettings, v: unknown): unknown {
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (Array.isArray(v)) return JSON.stringify(v);
  return v;
}

/** Saves settings. Pass `actorId` to record it in the staff log. */
export function updateSettings(ctx: Ctx, guildId: string, patch: Partial<TownleSettings>, actorId?: string): TownleSettings {
  return tx(ctx, () => {
    const before = getSettings(ctx, guildId);
    ctx.db.prepare('INSERT INTO townle_settings (guild_id) VALUES (?) ON CONFLICT (guild_id) DO NOTHING').run(guildId);
    for (const [k, v] of Object.entries(patch) as [keyof TownleSettings, unknown][]) {
      if (v === undefined) continue;
      ctx.db.prepare(`UPDATE townle_settings SET ${COLUMN[k]} = ? WHERE guild_id = ?`).run(toDb(k, v), guildId);
    }
    const after = getSettings(ctx, guildId);
    if (actorId) {
      const changed = (Object.keys(patch) as (keyof TownleSettings)[]).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]));
      if (changed.length) {
        audit(ctx, {
          guildId,
          actorId,
          action: 'townle.settings',
          before: Object.fromEntries(changed.map((k) => [k, before[k]])),
          after: Object.fromEntries(changed.map((k) => [k, after[k]])),
        });
      }
    }
    return after;
  });
}

function resetOffsetMs(s: TownleSettings): number {
  const [h, m] = s.resetTime.split(':').map(Number);
  return ((h ?? 0) * 60 + (m ?? 0)) * 60_000;
}

/** The puzzle date (YYYY-MM-DD) at a moment: a new puzzle starts at the reset time, in UTC. */
export function puzzleDate(s: TownleSettings, ms: number): string {
  return DateTime.fromMillis(ms - resetOffsetMs(s), { zone: 'utc' }).toISODate()!;
}

/** When a puzzle date starts. */
export function dayStartMs(s: TownleSettings, date: string): number {
  return DateTime.fromISO(date, { zone: 'utc' }).toMillis() + resetOffsetMs(s);
}

/** Puzzle number for a date: days since launch + 1. Null before launch or without a launch date. */
export function puzzleNumber(s: TownleSettings, date: string): number | null {
  if (!s.launchDate) return null;
  const n = Math.round(DateTime.fromISO(date, { zone: 'utc' }).diff(DateTime.fromISO(s.launchDate, { zone: 'utc' }), 'days').days) + 1;
  return n >= 1 ? n : null;
}

/** The date of a puzzle number. */
export function dateOfNumber(s: TownleSettings, n: number): string {
  return DateTime.fromISO(s.launchDate!, { zone: 'utc' }).plus({ days: n - 1 }).toISODate()!;
}

/** Which pool a date draws from (weekday rotation, Monday first). */
export function poolForDate(s: TownleSettings, date: string): PoolKey {
  return s.rotation[DateTime.fromISO(date, { zone: 'utc' }).weekday - 1] ?? 'everyday';
}

export function isCategory(v: string): v is Category {
  return (CATEGORIES as readonly string[]).includes(v);
}

/** Parses "mon=character, tue=phrase, …". Days left out keep their current category. */
export function parseRotation(text: string, current: PoolKey[]): PoolKey[] {
  const out = [...current];
  for (const part of text.split(/[,;\n]+/).map((p) => p.trim()).filter(Boolean)) {
    const m = /^([a-z]{3})[a-z]*\s*[=:]\s*([a-z_]+)$/i.exec(part);
    const day = m ? WEEKDAYS.indexOf(m[1]!.toLowerCase() as (typeof WEEKDAYS)[number]) : -1;
    const key = m?.[2]!.toLowerCase();
    if (!m || day < 0) throw new UserError(`Couldn't read "${part}". Write it like \`mon=character, tue=phrase\`.`);
    if (!(POOL_KEYS as string[]).includes(key!)) throw new UserError(`"${key}" isn't a category. Use one of: ${POOL_KEYS.join(', ')}.`);
    out[day] = key as PoolKey;
  }
  return out;
}

export function rotationText(rotation: PoolKey[]): string {
  return WEEKDAYS.map((d, i) => `${d}=${rotation[i]}`).join(', ');
}

/** Parses "phrase, everyday". */
export function parseFallback(text: string): Category[] {
  const list = text.split(/[,;\s]+/).map((p) => p.trim().toLowerCase()).filter(Boolean);
  if (!list.length) throw new UserError('List at least one fallback category, like `phrase, everyday`.');
  for (const c of list) if (!isCategory(c)) throw new UserError(`"${c}" isn't a category. Use one of: ${CATEGORIES.join(', ')}.`);
  return list as Category[];
}

/** Accepts discord.gg/x, https://discord.gg/x or discord.com/invite/x. Returns the link as given (without https://) and the code. */
export function parseInvite(text: string): { url: string; code: string } {
  const t = text.trim().replace(/^<|>$/g, '');
  const m = /^(?:https?:\/\/)?((?:www\.)?(?:discord\.gg|discord(?:app)?\.com\/invite)\/([A-Za-z0-9-]+))\/?$/i.exec(t);
  if (!m) throw new UserError('The invite link should look like `discord.gg/emojitown`.');
  return { url: m[1]!, code: m[2]! };
}
