import { audit } from '../audit.js';
import { applyCandy } from '../candy.js';
import { tx, type Ctx } from '../context.js';
import { UserError } from '../errors.js';
import { getPuzzle, getDictionary, type Puzzle } from './content.js';
import { isCorrect, normalizeAnswer } from './normalize.js';
import { ensureToday, getDay, todayNumber, type Day } from './schedule.js';
import { ATTEMPTS, getSettings, type TownleSettings } from './settings.js';

export interface Attempt {
  kind: 'guess' | 'skip';
  text?: string;
  correct?: boolean;
}

export type RunStatus = 'playing' | 'solved' | 'failed';

export interface Run {
  number: number;
  userId: string;
  puzzleId: string;
  attempts: Attempt[];
  status: RunStatus;
  startedAt: number;
  finishedAt: number | null;
  sharedAt: number | null;
}

function runFromRow(r: Record<string, any>): Run {
  return {
    number: r.number,
    userId: r.user_id,
    puzzleId: r.puzzle_id,
    attempts: JSON.parse(r.attempts_json),
    status: r.status,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
    sharedAt: r.shared_at,
  };
}

export function getRun(ctx: Ctx, guildId: string, number: number, userId: string): Run | null {
  const r = ctx.db.prepare('SELECT * FROM townle_runs WHERE guild_id = ? AND number = ? AND user_id = ?').get(guildId, number, userId);
  return r ? runFromRow(r as Record<string, any>) : null;
}

/** Score: attempts used when solved, null when failed or unfinished. */
export function score(run: Run): number | null {
  return run.status === 'solved' ? run.attempts.length : null;
}

/** How many clues a player can see. */
export function cluesShown(run: Run): number {
  return run.status === 'playing' ? Math.min(ATTEMPTS, run.attempts.length + 1) : ATTEMPTS;
}

function bumpMetric(ctx: Ctx, guildId: string, number: number, column: 'players' | 'new_players' | 'finished' | 'shares'): void {
  ctx.db
    .prepare(`INSERT INTO townle_metrics (guild_id, number, ${column}) VALUES (?, ?, 1) ON CONFLICT (guild_id, number) DO UPDATE SET ${column} = ${column} + 1`)
    .run(guildId, number);
}

export interface Session {
  settings: TownleSettings;
  day: Day;
  puzzle: Puzzle;
  run: Run;
}

/** Today's puzzle for a player, starting their run the first time. */
export function play(ctx: Ctx, guildId: string, userId: string): Session {
  return tx(ctx, () => {
    const settings = getSettings(ctx, guildId);
    if (!settings.enabled) throw new UserError(`${settings.name} isn't running right now.`);
    const r = ensureToday(ctx, guildId);
    if (!r.day) throw new UserError(r.reason === 'off' ? `${settings.name} hasn't launched yet. Check back soon!` : `Today's ${settings.name} puzzle isn't ready yet. The staff have been told.`);
    const day = r.day;
    let run = getRun(ctx, guildId, day.number, userId);
    if (!run) {
      const first = !ctx.db.prepare('SELECT 1 FROM townle_runs WHERE guild_id = ? AND user_id = ? LIMIT 1').get(guildId, userId);
      ctx.db
        .prepare('INSERT INTO townle_runs (guild_id, number, user_id, puzzle_id, started_at) VALUES (?, ?, ?, ?, ?)')
        .run(guildId, day.number, userId, day.puzzleId, ctx.now());
      bumpMetric(ctx, guildId, day.number, 'players');
      if (first) bumpMetric(ctx, guildId, day.number, 'new_players');
      run = getRun(ctx, guildId, day.number, userId)!;
    }
    return { settings, day, puzzle: getPuzzle(ctx, guildId, run.puzzleId)!, run };
  });
}

export interface MoveResult extends Session {
  /** The run just ended with this move. */
  finished: boolean;
  /** Candy credited for solving (0 when none). */
  candy: number;
}

function saveAttempt(ctx: Ctx, guildId: string, s: Session, attempt: Attempt): MoveResult {
  const attempts = [...s.run.attempts, attempt];
  const status: RunStatus = attempt.correct ? 'solved' : attempts.length >= ATTEMPTS ? 'failed' : 'playing';
  const finished = status !== 'playing';
  ctx.db
    .prepare('UPDATE townle_runs SET attempts_json = ?, status = ?, finished_at = ? WHERE guild_id = ? AND number = ? AND user_id = ?')
    .run(JSON.stringify(attempts), status, finished ? ctx.now() : null, guildId, s.day.number, s.run.userId);
  const run = getRun(ctx, guildId, s.day.number, s.run.userId)!;
  let candy = 0;
  if (finished) {
    bumpMetric(ctx, guildId, s.day.number, 'finished');
    saveStreak(ctx, guildId, run.userId, s.day.number);
    if (status === 'solved' && s.settings.candyReward) {
      const { txn, duplicate } = applyCandy(ctx, {
        guildId,
        userId: run.userId,
        amount: ATTEMPTS + 1 - attempts.length,
        source: 'townle',
        reason: `${s.settings.name} #${s.day.number}`,
        idemKey: `townle:${s.day.number}:${run.userId}`,
      });
      if (!duplicate) candy = txn.amount;
    }
  }
  return { ...s, run, finished, candy };
}

function current(ctx: Ctx, guildId: string, userId: string, number?: number): Session {
  const s = play(ctx, guildId, userId);
  if (number !== undefined && number !== s.day.number) throw new UserError(`That was an earlier puzzle. Today's is #${s.day.number}: run \`/townle play\`.`);
  if (s.run.status !== 'playing') throw new UserError(`You've already finished today's puzzle. A new one starts at ${s.settings.resetTime} UTC.`);
  return s;
}

/** A guess. Wrong guesses use an attempt and reveal the next clue. Repeating a wrong guess is refused without using one. */
export function guess(ctx: Ctx, guildId: string, userId: string, text: string, number?: number): MoveResult {
  return tx(ctx, () => {
    const s = current(ctx, guildId, userId, number);
    const clean = text.trim().slice(0, 100);
    if (!normalizeAnswer(clean)) throw new UserError('Type a guess (letters or numbers).');
    if (s.run.attempts.some((a) => a.kind === 'guess' && normalizeAnswer(a.text ?? '') === normalizeAnswer(clean))) {
      throw new UserError(`You already guessed **${clean}**. Try something else; that didn't use a try.`);
    }
    return saveAttempt(ctx, guildId, s, { kind: 'guess', text: clean, correct: isCorrect(clean, s.puzzle.answer, s.puzzle.aliases) });
  });
}

export function skip(ctx: Ctx, guildId: string, userId: string, number?: number): MoveResult {
  return tx(ctx, () => saveAttempt(ctx, guildId, current(ctx, guildId, userId, number), { kind: 'skip' }));
}

/** Records that a player posted their result. Returns false if they already had. */
export function markShared(ctx: Ctx, guildId: string, number: number, userId: string): boolean {
  return tx(ctx, () => {
    const changed = ctx.db
      .prepare("UPDATE townle_runs SET shared_at = ? WHERE guild_id = ? AND number = ? AND user_id = ? AND shared_at IS NULL AND status != 'playing'")
      .run(ctx.now(), guildId, number, userId).changes;
    if (changed) bumpMetric(ctx, guildId, number, 'shares');
    return changed > 0;
  });
}

// ── Streaks ──────────────────────────────────────────────────────────

export interface Streak {
  current: number;
  best: number;
}

/**
 * A player's streak from their history: consecutive puzzle days solved. A fail
 * or a missed day resets it. Runs on a voided puzzle, and not playing a day
 * whose puzzle was voided, leave it unchanged. Today counts once finished.
 */
export function computeStreak(ctx: Ctx, guildId: string, userId: string, today: number | null = todayNumber(ctx, guildId)): Streak {
  if (today === null) return { current: 0, best: 0 };
  const days = ctx.db.prepare('SELECT number, puzzle_id, voided_json FROM townle_days WHERE guild_id = ? AND number <= ? ORDER BY number').all(guildId, today) as {
    number: number;
    puzzle_id: string;
    voided_json: string;
  }[];
  const runs = new Map(
    (ctx.db.prepare('SELECT number, puzzle_id, status FROM townle_runs WHERE guild_id = ? AND user_id = ?').all(guildId, userId) as { number: number; puzzle_id: string; status: RunStatus }[]).map((r) => [
      r.number,
      r,
    ]),
  );
  let cur = 0;
  let best = 0;
  for (const d of days) {
    const run = runs.get(d.number);
    const voided = (JSON.parse(d.voided_json) as string[]).length > 0;
    if (run && run.puzzle_id !== d.puzzle_id) continue; // played the voided puzzle: no change
    if (!run || run.status === 'playing') {
      if (d.number === today || voided) continue;
      cur = 0;
    } else if (run.status === 'solved') {
      cur++;
      best = Math.max(best, cur);
    } else {
      cur = 0;
    }
  }
  return { current: cur, best };
}

function saveStreak(ctx: Ctx, guildId: string, userId: string, today: number): Streak {
  const s = computeStreak(ctx, guildId, userId, today);
  ctx.db
    .prepare(
      `INSERT INTO townle_streaks (guild_id, user_id, current, best) VALUES (?, ?, ?, ?)
       ON CONFLICT (guild_id, user_id) DO UPDATE SET current = excluded.current, best = MAX(townle_streaks.best, excluded.best)`,
    )
    .run(guildId, userId, s.current, s.best);
  return s;
}

/** Current and best streak as of now (a missed yesterday shows as 0). */
export function streakFor(ctx: Ctx, guildId: string, userId: string): Streak {
  const s = computeStreak(ctx, guildId, userId);
  const stored = ctx.db.prepare('SELECT best FROM townle_streaks WHERE guild_id = ? AND user_id = ?').get(guildId, userId) as { best: number } | undefined;
  return { current: s.current, best: Math.max(s.best, stored?.best ?? 0) };
}

// ── Share text ───────────────────────────────────────────────────────

/** One square per try: 🟥 wrong guess, ⬜ skip, 🟩 the solving guess, ⬛ unused. */
export function grid(run: Run): string {
  const squares: string[] = run.attempts.map((a) => (a.correct ? '🟩' : a.kind === 'skip' ? '⬜' : '🟥'));
  while (squares.length < ATTEMPTS) squares.push('⬛');
  return squares.join('');
}

export function scoreText(run: Run): string {
  return `${score(run) ?? 'X'}/${ATTEMPTS}`;
}

/** The spoiler-free result to paste anywhere. Unicode only; never the answer. */
export function shareText(s: TownleSettings, run: Run, streak: number, withInvite = true): string {
  const lines = [`${s.name} #${run.number} ${s.emoji}`, grid(run), streak > 0 ? `${scoreText(run)} · 🔥 ${streak}` : scoreText(run)];
  if (withInvite && s.inviteUrl) lines.push(s.inviteUrl);
  return lines.join('\n');
}

// ── Stats ────────────────────────────────────────────────────────────

export interface DaySummary {
  number: number;
  puzzle: Puzzle;
  players: number;
  solved: number;
  failed: number;
  /** Average tries for solvers, or null. */
  average: number | null;
  /** Solves in 1..6 tries, then fails. */
  distribution: number[];
}

/** How a day went, counting runs on its final puzzle only. */
export function daySummary(ctx: Ctx, guildId: string, number: number): DaySummary | null {
  const day = getDay(ctx, guildId, number);
  if (!day) return null;
  const runs = (ctx.db.prepare('SELECT * FROM townle_runs WHERE guild_id = ? AND number = ? AND puzzle_id = ?').all(guildId, number, day.puzzleId) as Record<string, any>[]).map(runFromRow);
  return summarize(number, getPuzzle(ctx, guildId, day.puzzleId)!, runs);
}

function summarize(number: number, puzzle: Puzzle, runs: Run[]): DaySummary {
  const distribution = Array<number>(ATTEMPTS + 1).fill(0);
  let total = 0;
  for (const r of runs) {
    if (r.status === 'solved') {
      distribution[r.attempts.length - 1]!++;
      total += r.attempts.length;
    } else if (r.status === 'failed') distribution[ATTEMPTS]!++;
  }
  const solved = distribution.slice(0, ATTEMPTS).reduce((a, b) => a + b, 0);
  return { number, puzzle, players: runs.length, solved, failed: distribution[ATTEMPTS]!, average: solved ? total / solved : null, distribution };
}

export interface PlayerStats extends Streak {
  played: number;
  solved: number;
  distribution: number[];
}

/** A player's totals: finished runs on each day's final puzzle (or a voided one they finished). */
export function playerStats(ctx: Ctx, guildId: string, userId: string): PlayerStats {
  const runs = (ctx.db.prepare("SELECT * FROM townle_runs WHERE guild_id = ? AND user_id = ? AND status != 'playing'").all(guildId, userId) as Record<string, any>[]).map(runFromRow);
  const distribution = Array<number>(ATTEMPTS + 1).fill(0);
  for (const r of runs) distribution[r.status === 'solved' ? r.attempts.length - 1 : ATTEMPTS]!++;
  return { played: runs.length, solved: runs.filter((r) => r.status === 'solved').length, distribution, ...streakFor(ctx, guildId, userId) };
}

/** A text bar chart: one line per score, bars scaled to the biggest. */
export function distributionChart(distribution: number[], highlight?: number): string {
  const max = Math.max(1, ...distribution);
  return distribution
    .map((n, i) => {
      const label = i < ATTEMPTS ? String(i + 1) : 'X';
      const bar = n ? '█'.repeat(Math.max(1, Math.round((n / max) * 12))) : '';
      return `${label} ${bar}${bar ? ' ' : ''}${n}${highlight === i ? ' ◀' : ''}`;
    })
    .join('\n');
}

export interface DayMetrics {
  number: number;
  players: number;
  newPlayers: number;
  finished: number;
  shares: number;
  inviteUses: number | null;
}

export function recentMetrics(ctx: Ctx, guildId: string, limit = 14): DayMetrics[] {
  return (ctx.db.prepare('SELECT * FROM townle_metrics WHERE guild_id = ? ORDER BY number DESC LIMIT ?').all(guildId, limit) as Record<string, any>[]).map((r) => ({
    number: r.number,
    players: r.players,
    newPlayers: r.new_players,
    finished: r.finished,
    shares: r.shares,
    inviteUses: r.invite_uses,
  }));
}

export function recordInviteUses(ctx: Ctx, guildId: string, number: number, uses: number): void {
  ctx.db
    .prepare('INSERT INTO townle_metrics (guild_id, number, invite_uses) VALUES (?, ?, ?) ON CONFLICT (guild_id, number) DO UPDATE SET invite_uses = excluded.invite_uses')
    .run(guildId, number, uses);
}

// ── Autocomplete ─────────────────────────────────────────────────────

/**
 * Suggestions for a guess: today's category dictionary, filtered by plain
 * substring match and sorted alphabetically. The answer plays no part, so the
 * list can't give it away.
 */
export function suggestions(ctx: Ctx, guildId: string, typed: string): string[] {
  const n = todayNumber(ctx, guildId);
  const day = n !== null ? getDay(ctx, guildId, n) : null;
  if (!day) return [];
  const category = getPuzzle(ctx, guildId, day.puzzleId)?.category;
  if (!category) return [];
  const q = normalizeAnswer(typed);
  return getDictionary(ctx, guildId, category)
    .filter((e) => !q || normalizeAnswer(e).includes(q))
    .sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }))
    .slice(0, 25);
}

// ── Support tools ────────────────────────────────────────────────────

/** Clears a player's run for today so they can start over. */
export function resetPlayer(ctx: Ctx, guildId: string, userId: string, actorId: string, reason: string): boolean {
  if (!reason.trim()) throw new UserError('A reason is required.');
  return tx(ctx, () => {
    const n = todayNumber(ctx, guildId);
    const run = n !== null ? getRun(ctx, guildId, n, userId) : null;
    if (!run) return false;
    ctx.db.prepare('DELETE FROM townle_runs WHERE guild_id = ? AND number = ? AND user_id = ?').run(guildId, n, userId);
    saveStreak(ctx, guildId, userId, n!);
    audit(ctx, { guildId, actorId, action: 'townle.reset-player', targetId: userId, before: { number: n, status: run.status, tries: run.attempts.length }, reason });
    return true;
  });
}

/** Deletes everything Townle stores about a player (privacy requests). Returns how many records went. */
export function forgetPlayer(ctx: Ctx, guildId: string, userId: string, actorId: string, reason: string): number {
  if (!reason.trim()) throw new UserError('A reason is required.');
  return tx(ctx, () => {
    let n = 0;
    n += ctx.db.prepare('DELETE FROM townle_runs WHERE guild_id = ? AND user_id = ?').run(guildId, userId).changes;
    n += ctx.db.prepare('DELETE FROM townle_streaks WHERE guild_id = ? AND user_id = ?').run(guildId, userId).changes;
    n += ctx.db.prepare('UPDATE townle_puzzles SET credit_user_id = NULL WHERE guild_id = ? AND credit_user_id = ?').run(guildId, userId).changes;
    audit(ctx, { guildId, actorId, action: 'townle.forget-player', targetId: userId, after: { recordsDeleted: n }, reason });
    return n;
  });
}

/** Every Townle record that mentions a player (used to check forget-player). */
export function playerRecordCount(ctx: Ctx, guildId: string, userId: string): number {
  const q = (sql: string) => (ctx.db.prepare(sql).get(guildId, userId) as { n: number }).n;
  return (
    q('SELECT COUNT(*) n FROM townle_runs WHERE guild_id = ? AND user_id = ?') +
    q('SELECT COUNT(*) n FROM townle_streaks WHERE guild_id = ? AND user_id = ?') +
    q('SELECT COUNT(*) n FROM townle_puzzles WHERE guild_id = ? AND credit_user_id = ?')
  );
}
