import { describe, expect, it } from 'vitest';
import { bestPostingHours, channelStats, contentReport, growth, heatmap, memberActivity, overview, postKind, totals, period } from '../src/domain/insights/analyze.js';
import {
  DAY,
  dailyMaintenance,
  FLAG,
  forgetGuild,
  getInsightsSettings,
  memberDataSummary,
  optOut,
  recordJoin,
  recordLeave,
  recordMessage,
  recordReaction,
  recordVoice,
  updateInsightsSettings,
  type MessageIn,
} from '../src/domain/insights/store.js';
import { messageFlags, onInsightsMessage } from '../src/discord/handlers/insights.js';
import { text, World } from './fake-discord.js';
import { addChannel } from '../src/domain/config.js';
import { GUILD } from './helpers.js';

let seq = 0;
function msg(w: World, patch: Partial<MessageIn> = {}): string {
  const id = patch.messageId ?? `m${++seq}`;
  recordMessage(w.ctx, { guildId: GUILD, messageId: id, channelId: 'general', inThread: false, authorId: 'alice', isStaff: false, createdAt: w.ctx.now(), flags: 0, length: 20, replyTo: null, threadStarter: null, ...patch });
  return id;
}
const row = (w: World, id: string) => w.ctx.db.prepare('SELECT * FROM ins_messages WHERE message_id = ?').get(id) as Record<string, any>;

describe('Insights: recording', () => {
  it('counts replies (not to yourself), thread messages as replies, and the first reply time', () => {
    const w = new World('2026-12-07T10:00:00Z');
    const post = msg(w);
    w.ctx.advance(5 * 60_000);
    msg(w, { authorId: 'alice', replyTo: post }); // self-reply: not counted
    msg(w, { authorId: 'bob', replyTo: post });
    w.ctx.advance(60_000);
    msg(w, { authorId: 'carol', inThread: true, threadStarter: post });
    const r = row(w, post);
    expect(r.replies).toBe(2);
    expect(r.first_reply_at - r.created_at).toBe(5 * 60_000);
    expect(r.flags & FLAG.THREAD).toBeTruthy();
    msg(w, { messageId: post }); // a duplicate event changes nothing
    expect(row(w, post).replies).toBe(2);
  });

  it('counts reactions both ways, not your own, and reactions given per member', () => {
    const w = new World('2026-12-07T10:00:00Z');
    const post = msg(w);
    recordReaction(w.ctx, GUILD, post, 'bob', 1);
    recordReaction(w.ctx, GUILD, post, 'carol', 1);
    recordReaction(w.ctx, GUILD, post, 'alice', 1); // own message
    recordReaction(w.ctx, GUILD, post, 'carol', -1);
    expect(row(w, post).reactions).toBe(1);
    expect(memberActivity(w.ctx, GUILD, 7, 'reactions-given').map((m) => [m.userId, m.reactionsGiven])).toEqual([['alice', 1], ['bob', 1], ['carol', 1]]);
  });

  it('records the kind of post from the Discord message', () => {
    const file = (contentType: string) => ['1', { contentType, name: 'x' }];
    const base = { content: '', attachments: new Map(), embeds: [], stickers: new Map(), poll: null, mentions: { users: new Map(), roles: new Map(), everyone: false } };
    expect(messageFlags({ ...base, attachments: new Map([file('image/png')] as never) } as never) & FLAG.IMAGE).toBeTruthy();
    expect(messageFlags({ ...base, attachments: new Map([file('video/mp4')] as never) } as never) & FLAG.VIDEO).toBeTruthy();
    expect(messageFlags({ ...base, content: 'see https://example.com' } as never) & FLAG.LINK).toBeTruthy();
    expect(messageFlags({ ...base, content: 'https://tenor.com/view/x' } as never) & FLAG.GIF).toBeTruthy();
    expect(messageFlags({ ...base, content: 'who is coming?' } as never) & FLAG.QUESTION).toBeTruthy();
    expect(messageFlags({ ...base, poll: {} } as never) & FLAG.POLL).toBeTruthy();
    expect(messageFlags({ ...base, mentions: { ...base.mentions, everyone: true } } as never) & FLAG.EVERYONE).toBeTruthy();
    expect(postKind(FLAG.IMAGE | FLAG.LINK)).toBe('🖼️ Images');
  });

  it('records public channels only, skips excluded ones, and never stores message text', () => {
    const w = new World('2026-12-07T10:00:00Z');
    const fake = (id: string, channelId: string, content: string) =>
      ({ id, guild: w.guild, guildId: GUILD, channel: w.channels.get(channelId), channelId, author: { id: 'alice' }, member: w.members.get('alice'), createdTimestamp: w.ctx.now(), content, attachments: new Map(), embeds: [], stickers: new Map(), poll: null, mentions: { users: new Map(), roles: new Map(), everyone: false }, reference: null }) as never;
    onInsightsMessage(w.bot, fake('a', 'general', 'secret plans?'));
    updateInsightsSettings(w.ctx, GUILD, { excludedChannels: ['snow'] });
    onInsightsMessage(w.bot, fake('b', 'snow', 'hi'));
    w.channels.get('spooky').permissionsFor = () => ({ has: () => false }); // private channel
    onInsightsMessage(w.bot, fake('c', 'spooky', 'hi'));
    const all = w.ctx.db.prepare('SELECT * FROM ins_messages').all() as Record<string, unknown>[];
    expect(all.map((r) => r.message_id)).toEqual(['a']);
    expect(JSON.stringify(all)).not.toContain('secret');
    expect(all[0]!.length).toBe(13);
  });
});

describe('Insights: privacy', () => {
  it('opting out removes the name from past and future records but keeps totals', () => {
    const w = new World('2026-12-07T10:00:00Z');
    msg(w);
    recordVoice(w.ctx, GUILD, 'alice', 'vc', w.ctx.now(), 5);
    optOut(w.ctx, GUILD, 'alice');
    msg(w);
    recordVoice(w.ctx, GUILD, 'alice', 'vc', w.ctx.now(), 5);
    const t = totals(w.ctx, GUILD, period(w.ctx, 7));
    expect(t.messages).toBe(2);
    expect(t.voiceMinutes).toBe(10);
    expect(memberActivity(w.ctx, GUILD, 7, 'messages')).toEqual([]);
    expect(w.ctx.db.prepare("SELECT COUNT(*) n FROM ins_messages WHERE author_id = 'alice'").get()).toEqual({ n: 0 });
  });

  it('deleting data removes every record about the member', async () => {
    const w = new World('2026-12-07T10:00:00Z');
    const p = msg(w, { authorId: 'bob' });
    msg(w);
    recordReaction(w.ctx, GUILD, p, 'alice', 1);
    recordVoice(w.ctx, GUILD, 'alice', 'vc', w.ctx.now(), 5);
    recordJoin(w.ctx, GUILD, 'alice', w.ctx.now(), 'abc');
    expect(memberDataSummary(w.ctx, GUILD, 'alice').messages).toBe(1);
    const calls = await w.command('alice', 'mydata delete');
    const { findCustomId } = await import('./fake-discord.js');
    await w.button('alice', findCustomId(calls.at(-1)!.payload, 'cf|')!);
    const left = ['ins_messages', 'ins_voice', 'ins_reactions_given', 'ins_members'].map(
      (t) => (w.ctx.db.prepare(`SELECT COUNT(*) n FROM ${t} WHERE ${t === 'ins_messages' ? 'author_id' : 'user_id'} = 'alice'`).get() as { n: number }).n,
    );
    expect(left).toEqual([0, 0, 0, 0]);
    expect(memberDataSummary(w.ctx, GUILD, 'alice').optedOut).toBe(true);
  });

  it('forgets a server the bot left, and keeps only daily totals after the retention period', () => {
    const w = new World('2026-12-01T10:00:00Z');
    updateInsightsSettings(w.ctx, GUILD, { retentionDays: 7 });
    msg(w);
    msg(w, { authorId: 'bob' });
    w.ctx.advance(10 * DAY);
    dailyMaintenance(w.ctx, GUILD);
    expect(w.ctx.db.prepare('SELECT COUNT(*) n FROM ins_messages').get()).toEqual({ n: 0 });
    const daily = w.ctx.db.prepare("SELECT messages, posters FROM ins_daily WHERE day = '2026-12-01'").get();
    expect(daily).toEqual({ messages: 2, posters: 2 });
    expect(dailyMaintenance(w.ctx, GUILD)).toBe(false); // once a day
    forgetGuild(w.ctx, GUILD);
    expect(w.ctx.db.prepare('SELECT COUNT(*) n FROM ins_daily').get()).toEqual({ n: 0 });
    expect(getInsightsSettings(w.ctx, GUILD).trackingSince).toBeNull();
  });
});

describe('Insights: reports', () => {
  it('finds peak hours in server time, averaged per occurrence', () => {
    const w = new World('2026-12-14T23:00:00Z'); // Monday night (Copenhagen: Tue 00:00)
    // Mondays 10:00 Copenhagen = 09:00 UTC, two weeks running: 3 messages, then 1.
    for (const [at, k] of [['2026-12-07T09:10:00Z', 3], ['2026-12-14T09:20:00Z', 1]] as const) {
      w.ctx.set(at);
      for (let j = 0; j < k; j++) msg(w);
    }
    w.ctx.set('2026-12-14T23:00:00Z');
    const h = heatmap(w.ctx, GUILD, 14, 'messages');
    expect(h.cells[0]![10]).toBeCloseTo(2); // (3 + 1) / 2 Mondays
    expect(h.cells[0]![9]).toBe(0);
  });

  it('compares kinds of posts fairly: only settled posts, small groups flagged', () => {
    const w = new World('2026-12-01T12:00:00Z');
    for (let k = 0; k < 12; k++) {
      const p = msg(w, { flags: FLAG.IMAGE, authorId: `u${k}` });
      recordReaction(w.ctx, GUILD, p, 'z1', 1);
      recordReaction(w.ctx, GUILD, p, 'z2', 1);
      msg(w, { flags: 0, authorId: `t${k}` });
    }
    for (let k = 0; k < 3; k++) msg(w, { flags: FLAG.POLL, authorId: `p${k}` });
    w.ctx.advance(2 * DAY);
    const fresh = msg(w, { flags: FLAG.VIDEO }); // too new to judge
    const c = contentReport(w.ctx, GUILD, 30);
    expect(c.byKind[0]).toMatchObject({ label: '🖼️ Images', posts: 12, avgReactions: 2, responseRate: 1, small: false });
    expect(c.byKind.find((g) => g.label.includes('Text'))).toMatchObject({ posts: 12, responseRate: 0 });
    expect(c.byKind.find((g) => g.label.includes('Polls'))).toMatchObject({ posts: 3, small: true });
    expect(c.byKind.some((g) => g.label.includes('Videos'))).toBe(false);
    expect(fresh).toBeTruthy();
  });

  it('ranks the best hours to post with enough posts', () => {
    const w = new World('2026-12-01T09:00:00Z'); // 10:00 Copenhagen
    for (let k = 0; k < 10; k++) recordReaction(w.ctx, GUILD, msg(w, { authorId: `a${k}` }), 'x', 1);
    w.ctx.set('2026-12-01T19:00:00Z'); // 20:00
    for (let k = 0; k < 10; k++) msg(w, { authorId: `b${k}` });
    w.ctx.set('2026-12-03T12:00:00Z');
    const best = bestPostingHours(w.ctx, GUILD, 7);
    expect(best.map((b) => [b.hour, b.avgEngagement])).toEqual([
      [10, 1],
      [20, 0],
    ]);
  });

  it('ranks members by each measure and leaves out opted-out members', () => {
    const w = new World('2026-12-07T10:00:00Z');
    msg(w, { authorId: 'bob' });
    msg(w, { authorId: 'bob' });
    const p = msg(w, { authorId: 'carol' });
    recordReaction(w.ctx, GUILD, p, 'bob', 1);
    recordVoice(w.ctx, GUILD, 'alice', 'vc', w.ctx.now(), 30);
    expect(memberActivity(w.ctx, GUILD, 7, 'messages').map((m) => m.userId)).toEqual(['bob', 'carol']);
    expect(memberActivity(w.ctx, GUILD, 7, 'voice').map((m) => m.userId)).toEqual(['alice']);
    expect(memberActivity(w.ctx, GUILD, 7, 'reactions-received').map((m) => m.userId)).toEqual(['carol']);
    optOut(w.ctx, GUILD, 'bob');
    expect(memberActivity(w.ctx, GUILD, 7, 'messages').map((m) => m.userId)).toEqual(['carol']);
  });

  it('measures growth: joins by invite, first-week activity and 30-day retention', () => {
    const w = new World('2026-11-01T10:00:00Z');
    recordJoin(w.ctx, GUILD, 'n1', w.ctx.now(), 'town');
    recordJoin(w.ctx, GUILD, 'n2', w.ctx.now(), 'town');
    recordJoin(w.ctx, GUILD, 'n3', w.ctx.now(), null);
    w.ctx.advance(2 * DAY);
    msg(w, { authorId: 'n1' });
    w.ctx.advance(10 * DAY);
    recordLeave(w.ctx, GUILD, 'n3', w.ctx.now());
    w.ctx.set('2026-12-07T10:00:00Z');
    const g = growth(w.ctx, GUILD, 60);
    expect(g.joins).toBe(3);
    expect(g.activation).toEqual({ eligible: 3, rate: 1 / 3 });
    expect(g.retention30).toEqual({ eligible: 3, rate: 2 / 3 });
    expect(g.invites[0]).toEqual({ code: 'town', joins: 2, stayed: 2 });
  });

  it('compares channels and periods, and gives an overview', () => {
    const w = new World('2026-11-25T10:00:00Z');
    msg(w, { channelId: 'snow' });
    w.ctx.set('2026-12-05T10:00:00Z');
    msg(w);
    msg(w, { authorId: 'bob' });
    w.ctx.set('2026-12-07T10:00:00Z');
    const ch = channelStats(w.ctx, GUILD, 7);
    expect(ch.map((c) => [c.channelId, c.messages, c.previousMessages])).toEqual([
      ['general', 2, 0],
      ['snow', 0, 1],
    ]);
    const o = overview(w.ctx, GUILD, 7);
    expect(o.now.messages).toBe(2);
    expect(o.before.messages).toBe(1);
    expect(o.topChannel?.channelId).toBe('general');
  });

  it('answers /insights for staff only, and /mydata for everyone', async () => {
    const w = new World('2026-12-07T10:00:00Z');
    msg(w, { authorId: 'bob' });
    expect(text(await w.command('alice', 'insights overview'))).toContain('Only event staff');
    const out = text(await w.command('owner', 'insights overview', { days: 7 }));
    expect(out).toContain('**1** messages');
    expect(text(await w.command('owner', 'insights members', { days: 7 }))).toContain('**Bob**');
    expect(text(await w.command('owner', 'insights content'))).toContain('What sparks engagement');
    expect(text(await w.command('owner', 'insights growth'))).toContain('Growth');
    expect(text(await w.command('owner', 'insights games'))).toContain('Townle');
    expect(text(await w.command('owner', 'insights channels'))).toContain('<#general>');
    expect(text(await w.command('bob', 'mydata view'))).toContain('1 message records');
    expect(text(await w.command('bob', 'mydata opt-out'))).toContain('no longer show you by name');
    expect(text(await w.command('owner', 'insights members', { days: 7 }))).not.toContain('**Bob**');
  });
});

describe('Insights: importing the last 30 days', () => {
  /** A channel with a message history the bot can page through (newest first, 100 at a time). */
  function withHistory(w: World, channelId: string, msgs: { id: string; author: string; at: string; content?: string; replyTo?: string; reactions?: number; bot?: boolean }[]) {
    const ch = w.channels.get(channelId);
    const list = msgs
      .map((m) => ({
        id: m.id,
        guild: w.guild,
        guildId: GUILD,
        channel: ch,
        channelId,
        author: { id: m.author, bot: !!m.bot },
        member: w.members.get(m.author) ?? null,
        createdTimestamp: Date.parse(m.at),
        content: m.content ?? 'hello',
        attachments: new Map(),
        embeds: [],
        stickers: new Map(),
        poll: null,
        mentions: { users: new Map(), roles: new Map(), everyone: false },
        reference: m.replyTo ? { messageId: m.replyTo, guildId: GUILD } : null,
        reactions: { cache: new Map(m.reactions ? [['👍', { count: m.reactions, me: false }]] : []) },
      }))
      .sort((a, b) => b.createdTimestamp - a.createdTimestamp);
    ch.messages = {
      fetch: async (o: { limit: number; before?: string }) => {
        const from = o.before ? list.findIndex((m) => m.id === o.before) + 1 : 0;
        return new Map(list.slice(from, from + o.limit).map((m) => [m.id, m]));
      },
    };
  }

  it('imports earlier messages with replies and reactions, skips what is older or already recorded, and only once', async () => {
    const w = new World('2026-12-10T12:00:00Z');
    addChannel(w.ctx, GUILD, 'logs', 'logs');
    w.guild.channels.fetchActiveThreads = async () => ({ threads: new Map() });
    for (const id of ['snow', 'spooky', 'advent', 'logs']) w.channels.get(id).messages = { fetch: async () => new Map() };
    const many = Array.from({ length: 150 }, (_, k) => ({ id: `h${k}`, author: k % 2 ? 'bob' : 'carol', at: new Date(Date.parse('2026-11-20T10:00:00Z') + k * 60_000).toISOString() }));
    withHistory(w, 'general', [
      { id: 'old', author: 'alice', at: '2026-10-01T10:00:00Z' }, // older than 30 days
      { id: 'q', author: 'alice', at: '2026-11-25T10:00:00Z', content: 'who wants a game night?', reactions: 3 },
      { id: 'r1', author: 'bob', at: '2026-11-25T10:07:00Z', replyTo: 'q' },
      { id: 'botmsg', author: 'bot', at: '2026-11-25T10:08:00Z', bot: true },
      ...many,
    ]);
    // A live reply recorded before its original was imported still counts afterwards.
    msg(w, { messageId: 'live', authorId: 'carol', replyTo: 'q' });
    const ask = await w.action('owner', 'insights', 'import');
    expect(text(ask)).toContain('Message text is not stored');
    await w.button('owner', (await import('./fake-discord.js')).findCustomId(ask.at(-1)!.payload, 'cf|')!);
    await new Promise((r) => setTimeout(r, 20)); // runs in the background
    const q = row(w, 'q');
    expect(q).toMatchObject({ replies: 2, reactions: 3 });
    expect(q.first_reply_at - q.created_at).toBe(7 * 60_000);
    expect(q.flags & FLAG.QUESTION).toBeTruthy();
    expect(row(w, 'old')).toBeUndefined();
    expect(row(w, 'botmsg')).toBeUndefined();
    expect((w.ctx.db.prepare("SELECT COUNT(*) n FROM ins_messages WHERE message_id LIKE 'h%'").get() as { n: number }).n).toBe(150);
    expect(JSON.stringify(w.ctx.db.prepare('SELECT * FROM ins_messages').all())).not.toContain('game night');
    expect(getInsightsSettings(w.ctx, GUILD).backfill).toMatchObject({ status: 'done', messages: 152 });
    expect(getInsightsSettings(w.ctx, GUILD).trackingSince).toBeLessThanOrEqual(Date.parse('2026-11-10T12:00:00Z'));
    expect(text(w.sent.filter((s) => s.channelId === 'logs'))).toContain('import finished');
    expect(text(await w.action('owner', 'insights', 'import'))).toContain('already imported');
    expect(text(await w.action('mod', 'insights', 'import'))).toContain('Only server administrators');
  });
});
