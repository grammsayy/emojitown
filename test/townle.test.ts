import { describe, expect, it } from 'vitest';
import { getBalance } from '../src/domain/candy.js';
import { addChannel } from '../src/domain/config.js';
import { getPuzzle, importContent, loadContentDir, type ContentBundle, type PuzzleInput } from '../src/domain/townle/content.js';
import { isCorrect, normalizeAnswer } from '../src/domain/townle/normalize.js';
import { computeStreak, getRun, guess, play, playerRecordCount, shareText, skip, streakFor, suggestions } from '../src/domain/townle/play.js';
import { getDay, todayNumber, voidToday } from '../src/domain/townle/schedule.js';
import { getSettings, updateSettings } from '../src/domain/townle/settings.js';
import { findCustomId, text, World } from './fake-discord.js';
import { GUILD } from './helpers.js';

const DAY = 24 * 60 * 60_000;

/** A server with the seed content imported, Townle set up in #townle and started on Tuesday 1 December. */
async function setup(iso = '2026-12-01T09:00:00Z', opts: { invite?: string } = {}) {
  const w = new World(iso);
  w.channel('townle');
  addChannel(w.ctx, GUILD, 'logs', 'logs');
  importContent(w.ctx, GUILD, loadContentDir(), 'owner');
  updateSettings(w.ctx, GUILD, { channelId: 'townle', inviteUrl: opts.invite ?? 'discord.gg/emojitown' });
  await w.action('owner', 'townle', 'start');
  return w;
}

const today = (w: World) => todayNumber(w.ctx, GUILD)!;
const answerOf = (w: World, n = today(w)) => getPuzzle(w.ctx, GUILD, getDay(w.ctx, GUILD, n)!.puzzleId)!;
const postsIn = (w: World, channel: string) => w.sent.filter((s) => s.channelId === channel);
/** Moves to just after the next reset and runs the scheduler. */
async function nextDay(w: World) {
  w.ctx.set(new Date(Math.floor(w.ctx.now() / DAY) * DAY + DAY + 30_000).toISOString());
  await w.tick();
}
const solve = (w: World, user: string) => guess(w.ctx, GUILD, user, answerOf(w).answer);
const fail = (w: World, user: string) => {
  for (let k = 0; k < 6; k++) skip(w.ctx, GUILD, user);
};

describe('Townle: daily post', () => {
  it('posts exactly one puzzle and spoiler thread per day, with the previous summary', async () => {
    const w = await setup();
    expect(w.registered).toContain('townle');
    await w.tick();
    await w.tick();
    expect(postsIn(w, 'townle')).toHaveLength(1);
    expect(w.threads).toHaveLength(1);
    expect(w.threads[0]!.name).toBe('#1 spoilers');
    const post = text([postsIn(w, 'townle')[0]!]);
    expect(post).toContain('Townle #1');
    expect(post).not.toContain(answerOf(w).answer);
    expect(findCustomId(postsIn(w, 'townle')[0]!.payload, 'tw|play')).toBeTruthy();

    solve(w, 'alice');
    fail(w, 'bob');
    const yesterday = answerOf(w);
    await nextDay(w);
    await w.tick();
    const posts = postsIn(w, 'townle');
    expect(posts).toHaveLength(3); // day 1, then day 1's summary and day 2
    const summary = text([posts[1]!]);
    expect(summary).toContain('Townle #1: how it went');
    expect(summary).toContain('**2** played');
    expect(summary).toContain('**50%** solved');
    expect(summary).toContain(`||${yesterday.answer}||`);
    expect(text([posts[2]!])).toContain('Townle #2');
    expect(w.threads.map((t) => t.name)).toEqual(['#1 spoilers', '#2 spoilers']);
  });

  it("doesn't post twice or lose state after a restart mid-day", async () => {
    const w = await setup();
    await w.command('alice', 'townle guess', { answer: 'definitely wrong' });
    const w2 = new World('2026-12-01T15:00:00Z');
    w2.ctx = w.ctx;
    w2.bot.ctx = w.ctx;
    w.ctx.set('2026-12-01T15:00:00Z');
    w2.channel('townle');
    await w2.tick();
    await w2.tick();
    expect(postsIn(w2, 'townle')).toHaveLength(0);
    expect(w2.threads).toHaveLength(0);
    const calls = await w2.command('alice', 'townle play');
    expect(text(calls)).toContain('definitely wrong');
    expect(getRun(w.ctx, GUILD, 1, 'alice')!.attempts).toHaveLength(1);
  });

  it('falls back to phrase/everyday when the day has no puzzles, and alerts staff', async () => {
    const w = await setup('2026-12-02T09:00:00Z'); // Wednesday: place_object, which has no content
    const day = getDay(w.ctx, GUILD, 1)!;
    expect(day.fallback).toBe(true);
    expect(answerOf(w).category).toBe('phrase');
    expect(text(postsIn(w, 'logs'))).toContain('fallback');
  });

  it('warns staff once a day about low stock and small dictionaries', async () => {
    const w = await setup();
    await w.tick();
    const alerts = postsIn(w, 'logs').filter((s) => text([s]).includes('running low'));
    expect(alerts).toHaveLength(1);
    expect(text(alerts)).toContain('character');
    expect(text(alerts)).toContain('dictionary');
  });

  it('hides /townle while paused', async () => {
    const w = await setup();
    await w.action('owner', 'townle', 'pause');
    expect(w.registered).not.toContain('townle');
  });
});

describe('Townle: playing', () => {
  it('gives two players the same puzzle with separate state', async () => {
    const w = await setup();
    const a = play(w.ctx, GUILD, 'alice');
    const b = play(w.ctx, GUILD, 'bob');
    expect(a.puzzle.id).toBe(b.puzzle.id);
    await w.command('alice', 'townle guess', { answer: 'cheese' });
    const bob = await w.command('bob', 'townle play');
    expect(text(bob)).not.toContain('cheese');
    expect(text(bob)).toContain('No tries yet');
  });

  it('reveals the next clue on a wrong guess or a skip, and fails after six', async () => {
    const w = await setup();
    const p = answerOf(w);
    let calls = await w.command('alice', 'townle play');
    expect(text(calls)).toContain(p.clues[0]!);
    expect(text(calls)).not.toContain(p.clues[1]!);
    expect(text(calls)).not.toContain(p.answer);
    calls = await w.command('alice', 'townle guess', { answer: 'nope' });
    expect(text(calls)).toContain(p.clues[1]!);
    expect(text(calls)).not.toContain(p.clues[2]!);
    calls = await w.button('alice', findCustomId(calls[0]!.payload, 'tw|skip')!);
    expect(text(calls)).toContain(p.clues[2]!);
    expect(getRun(w.ctx, GUILD, 1, 'alice')!.attempts).toHaveLength(2);
    for (let k = 0; k < 3; k++) skip(w.ctx, GUILD, 'alice');
    calls = await w.command('alice', 'townle guess', { answer: 'still nope' });
    expect(getRun(w.ctx, GUILD, 1, 'alice')!.status).toBe('failed');
    expect(text(calls)).toContain('X/6');
    expect(text(calls)).toContain(p.answer); // revealed to that player only, once finished
  });

  it('scores a solve on try n with the right grid', async () => {
    const w = await setup();
    await w.command('alice', 'townle guess', { answer: 'nope' });
    skip(w.ctx, GUILD, 'alice');
    const calls = await w.command('alice', 'townle guess', { answer: answerOf(w).answer });
    const out = text(calls);
    expect(out).toContain('Townle #1 🏙️\\n🟥⬜🟩⬛⬛⬛\\n3/6 · 🔥 1\\ndiscord.gg/emojitown');
    expect(out).toContain('You got it in **3/6**');
  });

  it('lets a player close Discord and resume with /townle play', async () => {
    const w = await setup();
    await w.command('alice', 'townle guess', { answer: 'first try' });
    skip(w.ctx, GUILD, 'alice');
    w.ctx.advance(3 * 60 * 60_000);
    const calls = await w.command('alice', 'townle play');
    expect(text(calls)).toContain('first try');
    expect(text(calls)).toContain('Try 3 of 6');
  });

  it("won't let a finished player play again that day", async () => {
    const w = await setup();
    solve(w, 'alice');
    const again = await w.command('alice', 'townle guess', { answer: 'anything' });
    expect(text(again)).toContain("already finished today's puzzle");
    const panel = await w.command('alice', 'townle play');
    expect(text(panel)).toContain('Next puzzle');
    expect(getRun(w.ctx, GUILD, 1, 'alice')!.attempts).toHaveLength(1);
  });

  it("refuses a repeated wrong guess without using a try", async () => {
    const w = await setup();
    await w.command('alice', 'townle guess', { answer: 'Cheese' });
    const calls = await w.command('alice', 'townle guess', { answer: 'cheese!' });
    expect(text(calls)).toContain('already guessed');
    expect(getRun(w.ctx, GUILD, 1, 'alice')!.attempts).toHaveLength(1);
  });

  it('guesses through the Guess button form too', async () => {
    const w = await setup();
    const panel = await w.command('alice', 'townle play');
    const modal = await w.button('alice', findCustomId(panel[0]!.payload, 'tw|guess')!);
    expect(modal[0]!.type).toBe('modal');
    const calls = await w.modal('alice', modal[0]!.payload.custom_id, { answer: answerOf(w).answer });
    expect(calls[0]!.type).toBe('update');
    expect(getRun(w.ctx, GUILD, 1, 'alice')!.status).toBe('solved');
  });

  it('gives candy for solving: 6 for one try down to 1 for six', async () => {
    const w = await setup();
    solve(w, 'alice');
    fail(w, 'bob');
    expect(getBalance(w.ctx, GUILD, 'alice')).toBe(6);
    expect(getBalance(w.ctx, GUILD, 'bob')).toBe(0);
  });

  it('posts "Post my result" in the spoiler thread under the player\'s name, without the answer', async () => {
    const w = await setup();
    const calls = await w.command('alice', 'townle guess', { answer: answerOf(w).answer });
    const share = findCustomId(calls[0]!.payload, 'tw|share')!;
    await w.button('alice', share);
    const thread = w.threads[0]!.id;
    const posted = postsIn(w, thread);
    expect(posted).toHaveLength(1);
    expect(posted[0]!.payload.content).toContain('**Alice**');
    expect(posted[0]!.payload.content).toContain('🟩⬛⬛⬛⬛⬛');
    expect(posted[0]!.payload.content).not.toContain(answerOf(w).answer);
    const again = await w.button('alice', share);
    expect(text(again)).toContain('already posted');
    expect(postsIn(w, thread)).toHaveLength(1);
  });
});

describe('Townle: answers and autocomplete', () => {
  it('normalizes answers', () => {
    expect(isCorrect('the piece of cake', 'Piece of cake')).toBe(true);
    expect(isCorrect('Piece Of Cake!', 'Piece of cake')).toBe(true);
    expect(isCorrect('  PIÈCE   of   cáke ', 'Piece of cake')).toBe(true);
    expect(isCorrect('bike', 'Bicycle', ['bike'])).toBe(true);
    expect(isCorrect('icecream', 'Ice cream')).toBe(true);
    expect(isCorrect('cake', 'Piece of cake')).toBe(false);
    expect(normalizeAnswer("An Apple's Day!")).toBe('apples day');
  });

  it('accepts an alias in play', async () => {
    const w = await setup();
    const p = answerOf(w);
    expect(p.id).toBe('phr-0001');
    guess(w.ctx, GUILD, 'alice', 'A piece of cake');
    guess(w.ctx, GUILD, 'bob', 'the piece of cake');
    expect(getRun(w.ctx, GUILD, 1, 'alice')!.status).toBe('solved');
    expect(getRun(w.ctx, GUILD, 1, 'bob')!.status).toBe('solved');
  });

  it("suggests the same answers whatever today's answer is", async () => {
    const w = await setup();
    const before = await w.autocomplete('alice', 'townle', { name: 'answer', value: 'the' });
    const plain = suggestions(w.ctx, GUILD, '');
    // Swap today's puzzle for another one in the same category.
    w.ctx.db.prepare("UPDATE townle_days SET puzzle_id = 'phr-0010' WHERE guild_id = ? AND number = 1").run(GUILD);
    expect(await w.autocomplete('alice', 'townle', { name: 'answer', value: 'the' })).toEqual(before);
    expect(suggestions(w.ctx, GUILD, '')).toEqual(plain);
    expect(before.length).toBeGreaterThan(1);
    expect(plain).toHaveLength(25);
    expect([...plain].sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }))).toEqual(plain);
  });
});

describe('Townle: streaks', () => {
  it('counts solves, and resets on a fail or a missed day', async () => {
    const w = await setup();
    solve(w, 'alice');
    expect(streakFor(w.ctx, GUILD, 'alice').current).toBe(1);
    await nextDay(w);
    solve(w, 'alice');
    expect(streakFor(w.ctx, GUILD, 'alice')).toEqual({ current: 2, best: 2 });
    await nextDay(w);
    // Today isn't over: no break yet.
    expect(streakFor(w.ctx, GUILD, 'alice').current).toBe(2);
    fail(w, 'alice');
    expect(streakFor(w.ctx, GUILD, 'alice')).toEqual({ current: 0, best: 2 });
    await nextDay(w);
    solve(w, 'alice');
    expect(streakFor(w.ctx, GUILD, 'alice').current).toBe(1);
    await nextDay(w); // missed
    await nextDay(w);
    expect(streakFor(w.ctx, GUILD, 'alice').current).toBe(0);
    solve(w, 'alice');
    expect(streakFor(w.ctx, GUILD, 'alice')).toEqual({ current: 1, best: 2 });
  });

  it("isn't changed by a voided puzzle", async () => {
    const w = await setup();
    for (const u of ['alice', 'bob', 'carol']) solve(w, u);
    await nextDay(w);
    // Day 2: bob solves the puzzle before it's voided; carol is mid-run; alice hasn't played.
    solve(w, 'bob');
    skip(w.ctx, GUILD, 'carol');
    voidToday(w.ctx, GUILD, 'mod', 'typo in clue 3');
    expect(streakFor(w.ctx, GUILD, 'bob').current).toBe(1); // their solve on the voided puzzle doesn't extend it
    await nextDay(w);
    for (const u of ['alice', 'bob', 'carol']) {
      solve(w, u);
      expect(computeStreak(w.ctx, GUILD, u).current).toBe(2);
    }
  });
});

describe('Townle: content import', () => {
  const dicts = { phrase: Array.from({ length: 40 }, (_, k) => `Saying ${k}`).concat(['Good one']) };
  const puzzle = (patch: Partial<PuzzleInput>): PuzzleInput => ({ id: 't-1', category: 'phrase', answer: 'Good one', clues: ['👍', '1️⃣', '😀', '🎯', '✅', '👍🏽'], ...patch });
  const run = (w: World, ...puzzles: PuzzleInput[]) => importContent(w.ctx, GUILD, { puzzles, dictionaries: dicts } as ContentBundle, 'owner');

  it('imports a valid puzzle', () => {
    const w = new World('2026-12-01T09:00:00Z');
    expect(run(w, puzzle({})).added).toEqual(['t-1']);
  });

  it('rejects 5 clues, a non-emoji clue, an answer missing from the dictionary, and blocklisted emoji', () => {
    const w = new World('2026-12-01T09:00:00Z');
    importContent(w.ctx, GUILD, { puzzles: [], dictionaries: {}, blocklist: { emoji: ['🍆'], pairs: [['🍑', '💦']] } }, 'owner');
    const r = run(
      w,
      puzzle({ id: 'five', clues: ['👍', '😀', '🎯', '✅', '👍'] }),
      puzzle({ id: 'text', answer: 'Saying 1', clues: ['👍', 'abc', '😀', '🎯', '✅', '👍'] }),
      puzzle({ id: 'custom', answer: 'Saying 2', clues: ['👍', '<:pog:123456789012345678>', '😀', '🎯', '✅', '👍'] }),
      puzzle({ id: 'many', answer: 'Saying 3', clues: ['👍👍👍👍', '😀', '🎯', '✅', '👍', '👍'] }),
      puzzle({ id: 'missing', answer: 'Not in the list' }),
      puzzle({ id: 'blocked', answer: 'Saying 4', clues: ['👍', '🍆', '😀', '🎯', '✅', '👍'] }),
      puzzle({ id: 'pair', answer: 'Saying 5', clues: ['🍑', '😀', '💦', '🎯', '✅', '👍'] }),
    );
    const why = Object.fromEntries(r.rejected.map((x) => [x.id, x.errors.join('; ')]));
    expect(r.added).toEqual([]);
    expect(why.five).toContain('has 5 clues');
    expect(why.text).toContain("isn't only Unicode emoji");
    expect(why.custom).toContain("isn't only Unicode emoji");
    expect(why.many).toContain('max 3');
    expect(why.missing).toContain("isn't in the phrase dictionary");
    expect(why.blocked).toContain('blocklisted emoji 🍆');
    expect(why.pair).toContain('blocklisted pair');
  });

  it('rejects duplicate answers in a category and never changes a used puzzle', async () => {
    const w = await setup();
    const used = answerOf(w);
    const r = importContent(
      w.ctx,
      GUILD,
      {
        puzzles: [
          { id: 'dup', category: 'phrase', answer: used.answer, clues: ['👍', '😀', '🎯', '✅', '👍', '👍'] },
          { id: used.id, category: 'phrase', answer: used.answer, clues: ['👍', '😀', '🎯', '✅', '👍', '👍'] },
        ],
        dictionaries: {},
      },
      'owner',
    );
    expect(r.rejected.map((x) => x.id)).toEqual(['dup']);
    expect(r.locked).toEqual([used.id]);
    expect(getPuzzle(w.ctx, GUILD, used.id)!.clues).toEqual(used.clues);
  });

  it('imports the repo content through the staff menu and reports small dictionaries', async () => {
    const w = new World('2026-12-01T09:00:00Z');
    const calls = await w.action('owner', 'townle', 'import', {});
    const out = text(calls);
    expect(out).toContain('**127** added');
    expect(out).toContain('**0** rejected');
    expect(out).toContain('The character dictionary has 0 entries');
  });
});

describe('Townle: staff tools', () => {
  it("voids today's puzzle: swaps it, keeps the number, keeps finished results, posts a notice", async () => {
    const w = await setup();
    solve(w, 'alice');
    skip(w.ctx, GUILD, 'bob');
    const old = answerOf(w);
    const calls = await w.action('owner', 'townle', 'void', { reason: 'broken clue' });
    expect(calls.length).toBeGreaterThan(0);
    await w.button('owner', findCustomId(calls.at(-1)!.payload, 'cf|')!);
    const day = getDay(w.ctx, GUILD, 1)!;
    expect(day.number).toBe(1);
    expect(day.voided).toEqual([old.id]);
    expect(day.puzzleId).not.toBe(old.id);
    expect(getPuzzle(w.ctx, GUILD, old.id)!.status).toBe('void');
    expect(getRun(w.ctx, GUILD, 1, 'alice')!.status).toBe('solved'); // finished: result stands
    expect(getRun(w.ctx, GUILD, 1, 'bob')).toBeNull(); // unfinished: plays the new one
    expect(play(w.ctx, GUILD, 'bob').puzzle.id).toBe(day.puzzleId);
    expect(text(postsIn(w, 'townle'))).toContain('was replaced');
  });

  it('share text has no answer, no custom emoji, and the configured invite', async () => {
    const w = await setup('2026-12-01T09:00:00Z', { invite: 'discord.gg/townle-test' });
    const m = guess(w.ctx, GUILD, 'alice', answerOf(w).answer);
    const t = shareText(getSettings(w.ctx, GUILD), m.run, 1);
    expect(t).not.toContain(answerOf(w).answer);
    expect(t).not.toMatch(/<a?:\w+:\d+>/);
    expect(t.split('\n').at(-1)).toBe('discord.gg/townle-test');
  });

  it("resets one player's run for today", async () => {
    const w = await setup();
    solve(w, 'alice');
    await w.action('owner', 'townle', 'reset-player', { member: 'alice', reason: 'stuck panel' });
    expect(getRun(w.ctx, GUILD, 1, 'alice')).toBeNull();
    expect(play(w.ctx, GUILD, 'alice').run.attempts).toEqual([]);
  });

  it('forget-player removes every record for that user', async () => {
    const w = await setup();
    solve(w, 'alice');
    await nextDay(w);
    skip(w.ctx, GUILD, 'alice');
    w.ctx.db.prepare("UPDATE townle_puzzles SET credit_user_id = 'alice' WHERE guild_id = ? AND id = 'evd-0012'").run(GUILD);
    expect(playerRecordCount(w.ctx, GUILD, 'alice')).toBeGreaterThan(0);
    const calls = await w.action('owner', 'townle', 'forget-player', { member: 'alice', reason: 'privacy request' });
    await w.button('owner', findCustomId(calls.at(-1)!.payload, 'cf|')!);
    expect(playerRecordCount(w.ctx, GUILD, 'alice')).toBe(0);
  });

  it('shows the schedule with answers in spoilers, and growth stats', async () => {
    const w = await setup();
    w.invites.set('emojitown', 7);
    solve(w, 'alice');
    await w.button('alice', 'tw|share|1').catch(() => undefined);
    const sched = text(await w.action('owner', 'townle', 'schedule'));
    expect(sched).toContain('||Piece of cake||');
    expect(sched).toContain('nothing yet');
    await nextDay(w);
    const stats = text(await w.action('owner', 'townle', 'stats'));
    expect(stats).toContain('**#1** · 1 played · 1 new · 1 finished · 1 posted');
    expect(stats).toContain('invite 7 total');
  });

  it("won't let members use the staff menu", async () => {
    const w = await setup();
    const calls = await w.command('alice', 'admin game', { game: 'townle' });
    expect(text(calls)).toContain('Only event staff');
  });
});
