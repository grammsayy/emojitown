import { addDays } from '../../util/time.js';
import { audit } from '../audit.js';
import { tx, type Ctx } from '../context.js';
import { UserError } from '../errors.js';
import { dictionarySizes, getPuzzle, puzzleFromRow, type Puzzle } from './content.js';
import { CATEGORIES, getSettings, poolForDate, puzzleDate, puzzleNumber, type Category, type PoolKey, type TownleSettings } from './settings.js';

// Which puzzle runs on which day. Future days are filled from their weekday's
// pool; a day whose pool is empty falls back only when it starts, so content
// added later still gets used.

export interface Day {
  number: number;
  date: string;
  puzzleId: string;
  /** Its weekday's pool was empty, so a fallback category was used. */
  fallback: boolean;
  /** Puzzles that were voided on this day, oldest first. */
  voided: string[];
  channelId: string | null;
  messageId: string | null;
  /** '' when the thread could not be created. */
  threadId: string | null;
  summaryPosted: boolean;
}

function dayFromRow(r: Record<string, any>): Day {
  return {
    number: r.number,
    date: r.date,
    puzzleId: r.puzzle_id,
    fallback: !!r.fallback,
    voided: JSON.parse(r.voided_json),
    channelId: r.channel_id,
    messageId: r.message_id,
    threadId: r.thread_id,
    summaryPosted: !!r.summary_posted,
  };
}

export function getDay(ctx: Ctx, guildId: string, number: number): Day | null {
  const r = ctx.db.prepare('SELECT * FROM townle_days WHERE guild_id = ? AND number = ?').get(guildId, number);
  return r ? dayFromRow(r as Record<string, any>) : null;
}

/** Today's puzzle number, or null before launch / without a launch date. */
export function todayNumber(ctx: Ctx, guildId: string, s = getSettings(ctx, guildId)): number | null {
  return puzzleNumber(s, puzzleDate(s, ctx.now()));
}

const SQL_POOL: Record<'fan' | 'category', string> = {
  fan: "SELECT * FROM townle_puzzles WHERE guild_id = ? AND status = 'ready' AND credit_user_id IS NOT NULL ORDER BY seq LIMIT 1",
  category: "SELECT * FROM townle_puzzles WHERE guild_id = ? AND status = 'ready' AND category = ? AND credit_user_id IS NULL ORDER BY seq LIMIT 1",
};

/** The next unscheduled puzzle in a pool. Fan puzzles only run on the fan day. */
function nextFromPool(ctx: Ctx, guildId: string, key: PoolKey): Puzzle | null {
  const r = key === 'fan' ? ctx.db.prepare(SQL_POOL.fan).get(guildId) : ctx.db.prepare(SQL_POOL.category).get(guildId, key);
  return r ? puzzleFromRow(r as Record<string, any>) : null;
}

/** The next unscheduled puzzle from the fallback categories (fan puzzles included). */
function nextFallback(ctx: Ctx, guildId: string, s: TownleSettings): Puzzle | null {
  for (const c of s.fallback) {
    const r = ctx.db.prepare("SELECT * FROM townle_puzzles WHERE guild_id = ? AND status = 'ready' AND category = ? ORDER BY seq LIMIT 1").get(guildId, c);
    if (r) return puzzleFromRow(r as Record<string, any>);
  }
  return null;
}

function scheduledFor(ctx: Ctx, guildId: string, date: string): Puzzle | null {
  const r = ctx.db.prepare("SELECT * FROM townle_puzzles WHERE guild_id = ? AND status = 'scheduled' AND scheduled_date = ?").get(guildId, date);
  return r ? puzzleFromRow(r as Record<string, any>) : null;
}

/**
 * Keeps the next `scheduleAhead` days filled from each weekday's pool.
 * Puzzles scheduled for days that passed without running go back to the pool.
 */
export function fillSchedule(ctx: Ctx, guildId: string): number {
  const s = getSettings(ctx, guildId);
  const today = puzzleDate(s, ctx.now());
  return tx(ctx, () => {
    ctx.db
      .prepare("UPDATE townle_puzzles SET status = 'ready', scheduled_date = NULL WHERE guild_id = ? AND status = 'scheduled' AND scheduled_date < ?")
      .run(guildId, today);
    let assigned = 0;
    for (let i = 0; i < s.scheduleAhead; i++) {
      const date = addDays(today, i);
      const n = puzzleNumber(s, date);
      if (n !== null && getDay(ctx, guildId, n)) continue;
      if (scheduledFor(ctx, guildId, date)) continue;
      const p = nextFromPool(ctx, guildId, poolForDate(s, date));
      if (!p) continue;
      ctx.db.prepare("UPDATE townle_puzzles SET status = 'scheduled', scheduled_date = ? WHERE guild_id = ? AND id = ?").run(date, guildId, p.id);
      assigned++;
    }
    return assigned;
  });
}

export type EnsureResult = { day: Day; created: boolean } | { day: null; reason: 'off' | 'no-puzzle' };

/**
 * Starts today's puzzle if it hasn't started yet: takes the scheduled puzzle
 * (or a fallback) and fixes it to today's number. Safe to call repeatedly.
 */
export function ensureToday(ctx: Ctx, guildId: string): EnsureResult {
  const s = getSettings(ctx, guildId);
  const date = puzzleDate(s, ctx.now());
  const n = puzzleNumber(s, date);
  if (!s.enabled || n === null) return { day: null, reason: 'off' };
  return tx(ctx, () => {
    const existing = getDay(ctx, guildId, n);
    if (existing) return { day: existing, created: false };
    fillSchedule(ctx, guildId);
    let puzzle = scheduledFor(ctx, guildId, date);
    let fallback = false;
    if (!puzzle) {
      puzzle = nextFallback(ctx, guildId, s);
      fallback = true;
    }
    if (!puzzle) return { day: null, reason: 'no-puzzle' };
    ctx.db.prepare("UPDATE townle_puzzles SET status = 'used', scheduled_date = ? WHERE guild_id = ? AND id = ?").run(date, guildId, puzzle.id);
    ctx.db
      .prepare('INSERT INTO townle_days (guild_id, number, date, puzzle_id, fallback, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(guildId, n, date, puzzle.id, fallback ? 1 : 0, ctx.now());
    return { day: getDay(ctx, guildId, n)!, created: true };
  });
}

export function setDayMessage(ctx: Ctx, guildId: string, number: number, channelId: string, messageId: string): void {
  ctx.db.prepare('UPDATE townle_days SET channel_id = ?, message_id = ? WHERE guild_id = ? AND number = ?').run(channelId, messageId, guildId, number);
}

export function setDayThread(ctx: Ctx, guildId: string, number: number, threadId: string): void {
  ctx.db.prepare('UPDATE townle_days SET thread_id = ? WHERE guild_id = ? AND number = ?').run(threadId, guildId, number);
}

export function markSummaryPosted(ctx: Ctx, guildId: string, number: number): void {
  ctx.db.prepare('UPDATE townle_days SET summary_posted = 1 WHERE guild_id = ? AND number = ?').run(guildId, number);
}

export interface Upcoming {
  date: string;
  number: number | null;
  pool: PoolKey;
  puzzle: Puzzle | null;
  started: boolean;
}

/** The next days: what each draws from and which puzzle is lined up. */
export function upcoming(ctx: Ctx, guildId: string, days?: number): Upcoming[] {
  const s = getSettings(ctx, guildId);
  const today = puzzleDate(s, ctx.now());
  fillSchedule(ctx, guildId);
  return Array.from({ length: days ?? s.scheduleAhead }, (_, i) => {
    const date = addDays(today, i);
    const number = puzzleNumber(s, date);
    const day = number !== null ? getDay(ctx, guildId, number) : null;
    const puzzle = day ? getPuzzle(ctx, guildId, day.puzzleId) : scheduledFor(ctx, guildId, date);
    return { date, number, pool: poolForDate(s, date), puzzle, started: !!day };
  });
}

export interface Stock {
  /** Unscheduled puzzles per pool. */
  ready: Record<PoolKey, number>;
  dictionaries: Record<Category, number>;
  /** Pools in the rotation with fewer unscheduled puzzles than the days scheduled ahead. */
  low: PoolKey[];
  /** Categories whose dictionary is too small. */
  smallDictionaries: Category[];
}

export function stock(ctx: Ctx, guildId: string): Stock {
  const s = getSettings(ctx, guildId);
  const rows = ctx.db
    .prepare("SELECT category, credit_user_id IS NOT NULL fan, COUNT(*) n FROM townle_puzzles WHERE guild_id = ? AND status = 'ready' GROUP BY category, fan")
    .all(guildId) as { category: Category; fan: number; n: number }[];
  const ready = Object.fromEntries([...CATEGORIES, 'fan'].map((k) => [k, 0])) as Record<PoolKey, number>;
  for (const r of rows) ready[r.fan ? 'fan' : r.category] += r.n;
  const dictionaries = dictionarySizes(ctx, guildId);
  const inRotation = [...new Set(s.rotation)];
  const used = new Set<Category>([...inRotation.filter((k): k is Category => k !== 'fan'), ...s.fallback]);
  return {
    ready,
    dictionaries,
    low: inRotation.filter((k) => ready[k] < s.scheduleAhead),
    smallDictionaries: [...used].filter((c) => dictionaries[c] < s.minDictionary),
  };
}

/**
 * Voids today's puzzle and swaps in the next ready puzzle from the fallback
 * categories, keeping the puzzle number. Finished runs keep their result;
 * unfinished runs are cleared so those players get the new puzzle. Nobody's
 * streak changes because of the swap.
 */
export function voidToday(ctx: Ctx, guildId: string, actorId: string, reason: string): { day: Day; old: Puzzle; replacement: Puzzle; cleared: number } {
  if (!reason.trim()) throw new UserError('A reason is required.');
  return tx(ctx, () => {
    const s = getSettings(ctx, guildId);
    const n = todayNumber(ctx, guildId, s);
    const day = n !== null ? getDay(ctx, guildId, n) : null;
    if (!day) throw new UserError("Today's puzzle hasn't started, so there is nothing to void.");
    const old = getPuzzle(ctx, guildId, day.puzzleId)!;
    const replacement = nextFallback(ctx, guildId, s);
    if (!replacement) throw new UserError(`There is no ready puzzle in the fallback categories (${s.fallback.join(', ')}). Import more content first.`);
    ctx.db.prepare("UPDATE townle_puzzles SET status = 'void' WHERE guild_id = ? AND id = ?").run(guildId, old.id);
    ctx.db.prepare("UPDATE townle_puzzles SET status = 'used', scheduled_date = ? WHERE guild_id = ? AND id = ?").run(day.date, guildId, replacement.id);
    ctx.db
      .prepare('UPDATE townle_days SET puzzle_id = ?, voided_json = ? WHERE guild_id = ? AND number = ?')
      .run(replacement.id, JSON.stringify([...day.voided, old.id]), guildId, day.number);
    const cleared = ctx.db.prepare("DELETE FROM townle_runs WHERE guild_id = ? AND number = ? AND puzzle_id = ? AND status = 'playing'").run(guildId, day.number, old.id).changes;
    audit(ctx, { guildId, actorId, action: 'townle.void', before: { number: day.number, puzzle: old.id }, after: { puzzle: replacement.id, clearedRuns: cleared }, reason });
    return { day: getDay(ctx, guildId, day.number)!, old, replacement, cleared };
  });
}
