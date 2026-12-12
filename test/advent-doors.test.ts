import { afterEach, describe, expect, it, vi } from 'vitest';
import { getDoor } from '../src/domain/advent.js';
import { getTargetEvent } from '../src/domain/events.js';
import { text, World } from './fake-discord.js';
import { GUILD } from './helpers.js';
import { addChannel } from '../src/domain/config.js';

const OLD_LINK =
  'https://media.discordapp.net/attachments/1567478150089281636/1580261380521468095/chrome_536BZhWq53.png?ex=6b1d7798&is=6b1c2618&hm=25800263b578fe5bf4971fdd6a58fce043e51d652263f70cec650d8b01e4b42c&format=webp&quality=lossless';
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

afterEach(() => vi.unstubAllGlobals());

async function setup() {
  const w = new World('2026-12-12T07:00:00Z');
  addChannel(w.ctx, GUILD, 'logs', 'logs');
  await w.staff('owner', 'season advent', { channel: 'advent', doors: 12, start: '2026-12-12' });
  return w;
}
const ev = (w: World) => getTargetEvent(w.ctx, GUILD, 'advent')!;

describe('Advent doors: nothing gets lost', () => {
  it('keeps the door form valid for hours, not 10 minutes', async () => {
    const w = await setup();
    const form = await w.staff('owner', 'season door', { day: 4 });
    w.ctx.advance(2 * 60 * 60_000); // two hours writing
    const saved = await w.modal('owner', form[0]!.payload.custom_id, { title: 'Door 4', message: 'A long story…' });
    expect(text(saved)).toContain('**Door 4:** empty → written');
    expect(getDoor(w.ctx, GUILD, ev(w).id, 4)?.message).toBe('A long story…');
  });

  it('shows what was typed when a door can\'t be saved, so it can be pasted back', async () => {
    const w = await setup();
    const form = await w.staff('owner', 'season door', { day: 5 });
    const res = await w.modal('owner', form[0]!.payload.custom_id, { title: 'Snow day', message: 'My carefully written text', link: 'not a link' });
    expect(text(res)).toContain('Nothing was saved');
    expect(text(res)).toContain('My carefully written text');
    expect(getDoor(w.ctx, GUILD, ev(w).id, 5)).toBeNull();
  });
});

describe('Advent doors: pictures the bot keeps', () => {
  it('turns an expiring Discord link into a stored picture, and attaches it when the door opens', async () => {
    const w = await setup();
    const refreshed = 'https://cdn.discordapp.com/attachments/1567478150089281636/1580261380521468095/chrome_536BZhWq53.png?ex=fresh';
    const rest = vi.fn(async () => ({ refreshed_urls: [{ original: 'x', refreshed }] }));
    (w.bot.client as any).rest = { post: rest };
    const fetched: string[] = [];
    vi.stubGlobal('fetch', async (u: URL) => {
      fetched.push(String(u));
      return new Response(PNG, { headers: { 'content-type': 'image/png' } });
    });
    const form = await w.staff('owner', 'season door', { day: 1 });
    await w.modal('owner', form[0]!.payload.custom_id, { title: 'Hazmat Suit Guy...', message: 'Huh...', image: OLD_LINK });
    expect(rest).toHaveBeenCalledWith('/attachments/refresh-urls', { body: { attachment_urls: [expect.stringContaining('https://cdn.discordapp.com/attachments/1567478150089281636/')] } });
    expect(fetched).toEqual([refreshed]);
    const door = getDoor(w.ctx, GUILD, ev(w).id, 1)!;
    expect(door.imageUrl).toMatch(/^img:[a-f0-9]{16}$/);
    // Opening the door sends the picture with it.
    w.ctx.set('2026-12-12T08:00:30Z');
    await w.tick();
    const opened = await w.command('alice', 'advent', { day: 1 }, 'advent');
    expect(opened[0]!.payload.files).toHaveLength(1);
    expect(text(opened)).toContain('attachment://');
  });

  it('fixes doors already saved with Discord links when the bot starts, and tells staff about any it can\'t recover', async () => {
    const w = await setup();
    w.ctx.db
      .prepare("INSERT INTO advent_doors (guild_id, event_id, day, title, message, image_url, candy, updated_at) VALUES (?, ?, 2, 't', 'm', ?, 10, 0), (?, ?, 3, 't', 'm', ?, 10, 0)")
      .run(GUILD, ev(w).id, OLD_LINK, GUILD, ev(w).id, OLD_LINK.replace('chrome_536', 'gone_536'));
    (w.bot.client as any).rest = { post: async () => ({ refreshed_urls: [] }) };
    vi.stubGlobal('fetch', async (u: URL) => (String(u).includes('gone_') ? new Response('', { status: 404 }) : new Response(PNG, { headers: { 'content-type': 'image/png' } })));
    await w.tick();
    expect(getDoor(w.ctx, GUILD, ev(w).id, 2)!.imageUrl).toMatch(/^img:/);
    expect(getDoor(w.ctx, GUILD, ev(w).id, 3)!.imageUrl).toContain('gone_');
    expect(text(w.sent.filter((s) => s.channelId === 'logs'))).toContain('door 3');
  });
});
