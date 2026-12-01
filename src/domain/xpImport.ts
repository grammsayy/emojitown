import { audit } from './audit.js';
import { tx, type Ctx } from './context.js';
import { UserError } from './errors.js';
import { awardXp, getXpSettings, progressFor, totalXp, xpForLevel } from './xp.js';

// Importing XP from another bot (made for Arcane, which has no export).
// Staff upload or paste whatever they can copy: Arcane's leaderboard page,
// a CSV, or JSON from a converter. Each member is raised to their imported
// level (or XP); nobody is lowered, so importing twice changes nothing.

export interface ImportRow {
  /** Discord user ID when known. */
  userId: string | null;
  /** Username or display name, when there is no ID. */
  name: string | null;
  level: number | null;
  xp: number | null;
  /** True when the XP was shortened (232.7K), so it isn't exact. */
  rounded: boolean;
}

/** "232.7K" → 232700, "1.2M" → 1200000, "12,345" → 12345. */
export function parseAmount(text: string): { value: number; rounded: boolean } | null {
  const m = /^(\d+(?:[.,]\d+)*)\s*([kKmM])?$/.exec(text.trim());
  if (!m) return null;
  const suffix = m[2]?.toLowerCase();
  const raw = suffix ? m[1]!.replace(',', '.') : m[1]!.replace(/[.,](?=\d{3}(\D|$))/g, '');
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  return { value: Math.round(n * (suffix === 'k' ? 1_000 : suffix === 'm' ? 1_000_000 : 1)), rounded: !!suffix };
}

const ID = /^(?:<@!?)?(\d{17,20})>?$/;

function fromJson(data: unknown): ImportRow[] {
  const list = Array.isArray(data) ? data : ((data as Record<string, unknown>)?.levels ?? (data as Record<string, unknown>)?.users ?? (data as Record<string, unknown>)?.members);
  if (!Array.isArray(list)) throw new UserError('The JSON should be a list of members, or { "levels": [...] }.');
  return list.map((r: Record<string, any>) => {
    const user = r.user ?? {};
    const id = String(r.userId ?? r.user_id ?? r.id ?? user.id ?? '');
    const xpRaw = r.xp ?? r.exp ?? r.experience ?? r.totalXp;
    const xp = xpRaw === undefined || xpRaw === null ? null : typeof xpRaw === 'number' ? { value: Math.round(xpRaw), rounded: false } : parseAmount(String(xpRaw));
    const level = r.level ?? r.lvl;
    return {
      userId: /^\d{17,20}$/.test(id) ? id : null,
      name: (r.tag ?? r.username ?? r.name ?? user.username ?? user.name ?? null)?.toString().replace(/^@/, '') ?? null,
      level: level === undefined || level === null || Number.isNaN(Number(level)) ? null : Math.floor(Number(level)),
      xp: xp?.value ?? null,
      rounded: xp?.rounded ?? false,
    };
  });
}

/**
 * Text: one member per line ("@name, 12, 4500" or "123456789012345678 12 4.5K"),
 * or Arcane's leaderboard copied from the browser, where each member spans
 * several lines: rank, @name, level, XP, messages.
 */
function fromText(text: string): ImportRow[] {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const rows: ImportRow[] = [];
  let open: (ImportRow & { numbers: number }) | null = null;
  const close = () => {
    if (open) rows.push({ userId: open.userId, name: open.name, level: open.level, xp: open.xp, rounded: open.rounded });
    open = null;
  };
  for (const line of lines) {
    const parts = line.split(/[,;\t]|\s{2,}|\s+(?=\d)/).map((p) => p.trim()).filter(Boolean);
    const who = parts.findIndex((p) => ID.test(p) || p.startsWith('@'));
    if (who >= 0 && parts.length > 1 && parts.slice(who + 1).some((p) => parseAmount(p))) {
      // A whole member on one line: who, then level, then XP.
      close();
      const nums = parts.slice(who + 1).map(parseAmount).filter((x) => x !== null);
      const p = parts[who]!;
      rows.push({
        userId: ID.exec(p)?.[1] ?? null,
        name: ID.test(p) ? null : p.replace(/^@/, ''),
        level: nums[0] ? nums[0].value : null,
        xp: nums[1]?.value ?? null,
        rounded: nums[1]?.rounded ?? false,
      });
      continue;
    }
    if (who >= 0 && parts.length === 1) {
      // Arcane's copied page: a new member starts at their @name (or ID).
      close();
      const p = parts[0]!;
      open = { userId: ID.exec(p)?.[1] ?? null, name: ID.test(p) ? null : p.replace(/^@/, ''), level: null, xp: null, rounded: false, numbers: 0 };
      continue;
    }
    const amount = parseAmount(line.replace(/\s*(level|lvl|xp|messages?|msgs?)\s*:?\s*/gi, ''));
    const current = open as (ImportRow & { numbers: number }) | null;
    if (current && amount) {
      if (current.numbers === 0) current.level = amount.value;
      else if (current.numbers === 1) {
        current.xp = amount.value;
        current.rounded = amount.rounded;
      }
      current.numbers++;
    }
  }
  close();
  return rows;
}

export function parseImport(text: string): ImportRow[] {
  const t = text.trim().replace(/^﻿/, '');
  if (!t) throw new UserError('The file is empty.');
  let rows: ImportRow[];
  if (t.startsWith('{') || t.startsWith('[')) {
    try {
      rows = fromJson(JSON.parse(t));
    } catch (err) {
      if (err instanceof UserError) throw err;
      throw new UserError(`That looks like JSON but couldn't be read: ${(err as Error).message}`);
    }
  } else rows = fromText(t);
  rows = rows.filter((r) => (r.userId || r.name) && (r.level !== null || r.xp !== null));
  if (!rows.length) throw new UserError("Couldn't find any members with a level or XP. See the import help for the formats that work.");
  return rows;
}

export type ImportMode = 'level' | 'xp';

export interface PlannedImport {
  userId: string;
  /** XP they will have afterwards (never lower than now). */
  target: number;
  current: number;
  levelFrom: number;
  levelTo: number;
}

/**
 * What an import would do. 'level' keeps each member's imported level: their
 * XP is moved into that level's range on our curve. 'xp' uses the
 * imported XP as it is (levels follow our curve). Rows without what the mode
 * needs fall back to the other value.
 */
export function planImport(ctx: Ctx, guildId: string, rows: { userId: string; level: number | null; xp: number | null }[], mode: ImportMode): PlannedImport[] {
  const s = getXpSettings(ctx, guildId);
  const best = new Map<string, number>();
  for (const r of rows) {
    // Keeping the level: their XP, moved into that level's range on our curve (so progress inside the level is kept where it fits).
    const inLevel = (level: number) => Math.min(Math.max(r.xp ?? 0, xpForLevel(s, level)), xpForLevel(s, level + 1) - 1);
    const target = mode === 'level' ? (r.level !== null ? inLevel(r.level) : r.xp) : (r.xp ?? (r.level !== null ? xpForLevel(s, r.level) : null));
    if (target === null || target < 0) continue;
    best.set(r.userId, Math.max(best.get(r.userId) ?? 0, Math.round(target)));
  }
  return [...best].map(([userId, target]) => {
    const current = totalXp(ctx, guildId, userId);
    return { userId, current, target: Math.max(current, target), levelFrom: progressFor(s, current).level, levelTo: progressFor(s, Math.max(current, target)).level };
  });
}

/** Raises each member to their planned XP. Returns how many members changed. */
export function applyImport(ctx: Ctx, guildId: string, plan: PlannedImport[], actorId: string, label: string): number {
  return tx(ctx, () => {
    let changed = 0;
    for (const p of plan) {
      const gap = p.target - totalXp(ctx, guildId, p.userId);
      if (gap <= 0) continue;
      awardXp(ctx, { guildId, userId: p.userId, source: 'import', base: gap, actorId, reason: label });
      changed++;
    }
    audit(ctx, { guildId, actorId, action: 'xp.import', after: { members: plan.length, changed }, reason: label });
    return changed;
  });
}
