import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { audit } from '../audit.js';
import { tx, type Ctx } from '../context.js';
import { UserError } from '../errors.js';
import { emojiKey, graphemes, isEmoji, normalizeAnswer } from './normalize.js';
import { ATTEMPTS, CATEGORIES, getSettings, isCategory, type Category } from './settings.js';

// Puzzle content: JSON files in content/townle/ (or an uploaded file) are
// checked and copied into the database, which is what the game reads.

export type PuzzleStatus = 'ready' | 'scheduled' | 'used' | 'void';

export interface Puzzle {
  id: string;
  category: Category;
  answer: string;
  aliases: string[];
  clues: string[];
  creditUserId: string | null;
  status: PuzzleStatus;
  scheduledDate: string | null;
}

/** A puzzle as written in a content file. */
export interface PuzzleInput {
  id?: unknown;
  category?: unknown;
  answer?: unknown;
  aliases?: unknown;
  clues?: unknown;
  credit_user_id?: unknown;
  status?: unknown;
}

export interface Blocklist {
  emoji?: string[];
  pairs?: string[][];
}

export interface ContentBundle {
  puzzles: PuzzleInput[];
  /** Category → possible answers. Categories listed here replace what the database has. */
  dictionaries: Record<string, string[]>;
  /** When present, replaces the stored blocklist. */
  blocklist?: Blocklist;
}

export function puzzleFromRow(r: Record<string, any>): Puzzle {
  return {
    id: r.id,
    category: r.category,
    answer: r.answer,
    aliases: JSON.parse(r.aliases_json),
    clues: JSON.parse(r.clues_json),
    creditUserId: r.credit_user_id,
    status: r.status,
    scheduledDate: r.scheduled_date,
  };
}

export function getPuzzle(ctx: Ctx, guildId: string, id: string): Puzzle | null {
  const r = ctx.db.prepare('SELECT * FROM townle_puzzles WHERE guild_id = ? AND id = ?').get(guildId, id);
  return r ? puzzleFromRow(r as Record<string, any>) : null;
}

export function getDictionary(ctx: Ctx, guildId: string, category: string): string[] {
  return (ctx.db.prepare('SELECT entry FROM townle_dictionary WHERE guild_id = ? AND category = ? ORDER BY entry COLLATE NOCASE').all(guildId, category) as { entry: string }[]).map(
    (r) => r.entry,
  );
}

export function dictionarySizes(ctx: Ctx, guildId: string): Record<Category, number> {
  const rows = ctx.db.prepare('SELECT category, COUNT(*) n FROM townle_dictionary WHERE guild_id = ? GROUP BY category').all(guildId) as { category: string; n: number }[];
  return Object.fromEntries(CATEGORIES.map((c) => [c, rows.find((r) => r.category === c)?.n ?? 0])) as Record<Category, number>;
}

export function getBlocklist(ctx: Ctx, guildId: string): { emoji: Set<string>; pairs: Set<string> } {
  const rows = (ctx.db.prepare('SELECT entry FROM townle_blocklist WHERE guild_id = ?').all(guildId) as { entry: string }[]).map((r) => r.entry);
  return { emoji: new Set(rows.filter((e) => !e.includes('+'))), pairs: new Set(rows.filter((e) => e.includes('+'))) };
}

const pairKey = (a: string, b: string) => [emojiKey(a), emojiKey(b)].sort().join('+');

function blocklistEntries(b: Blocklist): string[] {
  const out = new Set<string>();
  for (const e of b.emoji ?? []) {
    const g = graphemes(String(e));
    if (g.length === 1 && isEmoji(g[0]!)) out.add(emojiKey(g[0]!));
  }
  for (const p of b.pairs ?? []) {
    if (Array.isArray(p) && p.length === 2) out.add(pairKey(String(p[0]), String(p[1])));
  }
  return [...out];
}

/** Checks a clue: 1 to 3 Unicode emoji. Returns the emojis, or an error. */
export function checkClue(clue: unknown): { emojis: string[] } | { error: string } {
  if (typeof clue !== 'string' || !clue.trim()) return { error: 'is empty' };
  const g = graphemes(clue);
  const bad = g.find((x) => !isEmoji(x));
  if (bad) return { error: `"${clue}" isn't only Unicode emoji (found "${bad}")` };
  if (g.length > 3) return { error: `"${clue}" has ${g.length} emojis (max 3)` };
  return { emojis: g };
}

interface Checked {
  puzzle: Omit<Puzzle, 'status' | 'scheduledDate'>;
  errors: string[];
}

function check(p: PuzzleInput, dicts: Map<string, Set<string>>, blocked: { emoji: Set<string>; pairs: Set<string> }): Checked {
  const errors: string[] = [];
  const id = typeof p.id === 'string' ? p.id.trim() : '';
  if (!id) errors.push('has no id');
  const category = String(p.category ?? '');
  if (category === 'fan') errors.push('category "fan" isn\'t a puzzle category: use its real category and set credit_user_id');
  else if (!isCategory(category)) errors.push(`unknown category "${category}" (use ${CATEGORIES.join(', ')})`);
  const answer = typeof p.answer === 'string' ? p.answer.trim() : '';
  if (!normalizeAnswer(answer)) errors.push('has no answer');
  const aliases = Array.isArray(p.aliases) ? p.aliases.filter((a): a is string => typeof a === 'string' && !!a.trim()).map((a) => a.trim()) : [];
  if (p.aliases !== undefined && !Array.isArray(p.aliases)) errors.push('aliases must be a list');
  const clues = Array.isArray(p.clues) ? p.clues : [];
  if (clues.length !== ATTEMPTS) errors.push(`has ${clues.length} clues (needs exactly ${ATTEMPTS})`);
  const all: string[] = [];
  clues.forEach((c, n) => {
    const r = checkClue(c);
    if ('error' in r) errors.push(`clue ${n + 1} ${r.error}`);
    else all.push(...r.emojis);
  });
  const keys = [...new Set(all.map(emojiKey))];
  for (const k of keys) if (blocked.emoji.has(k)) errors.push(`uses the blocklisted emoji ${k}`);
  for (let a = 0; a < keys.length; a++) {
    for (let b = a + 1; b < keys.length; b++) {
      if (blocked.pairs.has(pairKey(keys[a]!, keys[b]!))) errors.push(`uses the blocklisted pair ${keys[a]} + ${keys[b]}`);
    }
  }
  if (isCategory(category) && answer) {
    const dict = dicts.get(category);
    if (!dict?.has(normalizeAnswer(answer))) errors.push(`answer "${answer}" isn't in the ${category} dictionary`);
  }
  const credit = p.credit_user_id === null || p.credit_user_id === undefined ? null : String(p.credit_user_id);
  if (credit !== null && !/^\d{15,22}$/.test(credit)) errors.push('credit_user_id must be a Discord user ID');
  return { puzzle: { id, category: category as Category, answer, aliases, clues: clues.map(String), creditUserId: credit }, errors };
}

export interface ImportReport {
  added: string[];
  updated: string[];
  /** Already used or voided, so left as they are. */
  locked: string[];
  /** Not ready for the game yet (pending_review, rejected). */
  ignored: string[];
  rejected: { id: string; errors: string[] }[];
  dictionaries: Record<string, number>;
  blocklist: number | null;
  /** Problems that don't stop the import, like small dictionaries. */
  warnings: string[];
}

/**
 * Validates and imports content. Valid puzzles are added (or updated, if not
 * used yet); every rejected puzzle is reported with its ID and reasons.
 */
export function importContent(ctx: Ctx, guildId: string, bundle: ContentBundle, actorId: string): ImportReport {
  return tx(ctx, () => {
    const report: ImportReport = { added: [], updated: [], locked: [], ignored: [], rejected: [], dictionaries: {}, blocklist: null, warnings: [] };
    // Dictionaries and the blocklist first: puzzles are checked against them.
    for (const [category, entries] of Object.entries(bundle.dictionaries ?? {})) {
      if (!isCategory(category)) {
        report.warnings.push(`Dictionary "${category}" was skipped: unknown category.`);
        continue;
      }
      const clean = [...new Map((Array.isArray(entries) ? entries : []).filter((e) => typeof e === 'string' && normalizeAnswer(e)).map((e) => [normalizeAnswer(e), e.trim()])).values()];
      ctx.db.prepare('DELETE FROM townle_dictionary WHERE guild_id = ? AND category = ?').run(guildId, category);
      for (const e of clean) ctx.db.prepare('INSERT INTO townle_dictionary (guild_id, category, entry) VALUES (?, ?, ?)').run(guildId, category, e);
      report.dictionaries[category] = clean.length;
    }
    if (bundle.blocklist) {
      const entries = blocklistEntries(bundle.blocklist);
      ctx.db.prepare('DELETE FROM townle_blocklist WHERE guild_id = ?').run(guildId);
      for (const e of entries) ctx.db.prepare('INSERT INTO townle_blocklist (guild_id, entry) VALUES (?, ?)').run(guildId, e);
      report.blocklist = entries.length;
    }
    const dicts = new Map<string, Set<string>>(CATEGORIES.map((c) => [c, new Set(getDictionary(ctx, guildId, c).map(normalizeAnswer))]));
    const blocked = getBlocklist(ctx, guildId);
    const seen = new Map<string, string>(); // category|answer → id, within this import
    let seq = (ctx.db.prepare('SELECT COALESCE(MAX(seq), 0) m FROM townle_puzzles WHERE guild_id = ?').get(guildId) as { m: number }).m;

    for (const raw of bundle.puzzles ?? []) {
      const status = String(raw.status ?? 'ready');
      const rawId = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : '(no id)';
      if (status === 'pending_review' || status === 'rejected') {
        report.ignored.push(rawId);
        continue;
      }
      const { puzzle, errors } = check(raw, dicts, blocked);
      if (status !== 'ready' && status !== 'scheduled' && status !== 'used' && status !== 'void') errors.push(`unknown status "${status}"`);
      const key = `${puzzle.category}|${normalizeAnswer(puzzle.answer)}`;
      const dupInFile = seen.get(key);
      if (dupInFile && dupInFile !== puzzle.id) errors.push(`has the same answer as ${dupInFile}`);
      const dupInDb = (
        ctx.db.prepare('SELECT id, answer FROM townle_puzzles WHERE guild_id = ? AND category = ? AND id != ?').all(guildId, puzzle.category, puzzle.id) as { id: string; answer: string }[]
      ).find((r) => normalizeAnswer(r.answer) === normalizeAnswer(puzzle.answer));
      if (dupInDb) errors.push(`has the same answer as ${dupInDb.id}, which is already imported`);
      if (errors.length) {
        report.rejected.push({ id: rawId, errors });
        continue;
      }
      seen.set(key, puzzle.id);
      const existing = getPuzzle(ctx, guildId, puzzle.id);
      if (existing && (existing.status === 'used' || existing.status === 'void')) {
        report.locked.push(puzzle.id);
        continue;
      }
      const values = [puzzle.category, puzzle.answer, JSON.stringify(puzzle.aliases), JSON.stringify(puzzle.clues), puzzle.creditUserId];
      if (existing) {
        ctx.db
          .prepare('UPDATE townle_puzzles SET category = ?, answer = ?, aliases_json = ?, clues_json = ?, credit_user_id = ? WHERE guild_id = ? AND id = ?')
          .run(...values, guildId, puzzle.id);
        // A scheduled puzzle that moved category goes back to the pool so its day is refilled from the right one.
        if (existing.status === 'scheduled' && existing.category !== puzzle.category) {
          ctx.db.prepare("UPDATE townle_puzzles SET status = 'ready', scheduled_date = NULL WHERE guild_id = ? AND id = ?").run(guildId, puzzle.id);
        }
        report.updated.push(puzzle.id);
      } else {
        ctx.db
          .prepare(
            `INSERT INTO townle_puzzles (guild_id, id, category, answer, aliases_json, clues_json, credit_user_id, status, seq)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'ready', ?)`,
          )
          .run(guildId, puzzle.id, ...values, ++seq);
        report.added.push(puzzle.id);
      }
    }
    const min = getSettings(ctx, guildId).minDictionary;
    const sizes = dictionarySizes(ctx, guildId);
    for (const c of CATEGORIES) {
      if (sizes[c] < min) report.warnings.push(`The ${c} dictionary has ${sizes[c]} entries (at least ${min} needed, so guessing from the list isn't too easy).`);
    }
    audit(ctx, {
      guildId,
      actorId,
      action: 'townle.import',
      after: { added: report.added.length, updated: report.updated.length, rejected: report.rejected.length, dictionaries: report.dictionaries, blocklist: report.blocklist },
    });
    return report;
  });
}

/** Where content files live: content/townle in the bot's folder, or TOWNLE_CONTENT_DIR. */
export function contentDir(): string {
  return resolve(process.env.TOWNLE_CONTENT_DIR ?? join(process.cwd(), 'content', 'townle'));
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new UserError(`Couldn't read ${basename(path)}: ${(err as Error).message}`);
  }
}

/**
 * Reads content/townle: puzzles/*.json (each a list of puzzles),
 * dictionaries/<category>.json (each a list of answers) and blocklist.json.
 */
export function loadContentDir(dir = contentDir()): ContentBundle {
  if (!existsSync(dir)) throw new UserError(`The content folder \`${dir}\` doesn't exist. Add content/townle to the bot's files, or upload a content file instead.`);
  const bundle: ContentBundle = { puzzles: [], dictionaries: {} };
  const json = (sub: string) => (existsSync(join(dir, sub)) ? readdirSync(join(dir, sub)).filter((f) => f.endsWith('.json')).sort() : []);
  for (const f of json('puzzles')) {
    const data = readJson(join(dir, 'puzzles', f));
    if (!Array.isArray(data)) throw new UserError(`puzzles/${f} should be a list of puzzles.`);
    bundle.puzzles.push(...(data as PuzzleInput[]));
  }
  for (const f of json('dictionaries')) {
    const data = readJson(join(dir, 'dictionaries', f));
    if (!Array.isArray(data)) throw new UserError(`dictionaries/${f} should be a list of answers.`);
    bundle.dictionaries[f.replace(/\.json$/, '')] = data as string[];
  }
  if (existsSync(join(dir, 'blocklist.json'))) bundle.blocklist = readJson(join(dir, 'blocklist.json')) as Blocklist;
  return bundle;
}

/** Reads an uploaded content file: { puzzles, dictionaries, blocklist }, or just a list of puzzles. */
export function parseContentFile(text: string): ContentBundle {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new UserError(`That file isn't valid JSON: ${(err as Error).message}`);
  }
  if (Array.isArray(data)) return { puzzles: data as PuzzleInput[], dictionaries: {} };
  if (!data || typeof data !== 'object') throw new UserError('The file should contain { "puzzles": [...], "dictionaries": {...} }.');
  const d = data as Record<string, unknown>;
  return {
    puzzles: Array.isArray(d.puzzles) ? (d.puzzles as PuzzleInput[]) : [],
    dictionaries: d.dictionaries && typeof d.dictionaries === 'object' ? (d.dictionaries as Record<string, string[]>) : {},
    blocklist: d.blocklist && typeof d.blocklist === 'object' ? (d.blocklist as Blocklist) : undefined,
  };
}
