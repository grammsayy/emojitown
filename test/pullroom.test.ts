import { describe, expect, it } from 'vitest';
import { addChannel } from '../src/domain/config.js';
import { activePullFor, getPullSettings } from '../src/domain/pullroom.js';
import { hideNewChannel } from '../src/discord/handlers/pullroom.js';
import { text, World } from './fake-discord.js';
import { GUILD } from './helpers.js';

/** A server with Pullroom on: rooms go in the "pulls" category; members of the "pullmods" role and carol may pull. */
async function setup() {
  const w = new World('2026-12-01T09:00:00Z');
  addChannel(w.ctx, GUILD, 'logs', 'logs');
  w.channel('pulls', 4);
  w.role('pullmods');
  w.members.get('mod').roles.cache.set('pullmods', true);
  // #secret: hidden from @everyone, but alice has her own override letting her in (and send messages).
  const secret = w.channel('secret');
  secret.permissionOverwrites.set(GUILD, [], ['ViewChannel']);
  secret.permissionOverwrites.set('alice', ['ViewChannel', 'SendMessages']);
  // #staff-only: hidden from @everyone; alice can't see it, so it is left alone.
  w.channel('staff-only').permissionOverwrites.set(GUILD, [], ['ViewChannel']);
  await w.action('owner', 'pullroom', 'settings', { enabled: 'yes', category: 'pulls' });
  await w.action('owner', 'pullroom', 'moderators', { roles: ['pullmods'], users: ['carol'] });
  return w;
}

const view = (w: World, channel: string, user = 'alice') => {
  const ov = w.channels.get(channel)?.permissionOverwrites.cache.get(user);
  return ov ? { allow: [...ov.names].sort(), deny: [...ov.denied].sort() } : null;
};
const room = (w: World) => w.created.at(-1)!;
const logText = (w: World) => text(w.sent.filter((s) => s.channelId === 'logs'));

describe('Pullroom', () => {
  it('saves the settings and moderators', async () => {
    const w = await setup();
    expect(getPullSettings(w.ctx, GUILD)).toMatchObject({ enabled: true, categoryId: 'pulls', modRoleIds: ['pullmods'], modUserIds: ['carol'] });
  });

  it('pulls a member into a private room and hides every channel they could see', async () => {
    const w = await setup();
    const calls = await w.command('mod', 'pullroom pull', { member: 'alice', reason: 'spamming' });
    expect(text(calls)).toContain('is in <#room');
    const r = room(w);
    expect(r.name).toBe('pull-alice');
    expect(r.parentId).toBe('pulls');
    expect(view(w, r.id)).toEqual({ allow: ['AttachFiles', 'ReadMessageHistory', 'SendMessages', 'ViewChannel'], deny: [] });
    expect(r.permissionOverwrites.cache.get(GUILD).deny.has(1024n)).toBe(true);
    expect(r.permissionOverwrites.cache.get('pullmods')).toBeTruthy();
    expect(r.permissionOverwrites.cache.get('carol')).toBeTruthy();
    for (const c of ['general', 'snow', 'spooky', 'logs']) expect(view(w, c)).toEqual({ allow: [], deny: ['ViewChannel'] });
    expect(view(w, 'secret')).toEqual({ allow: ['SendMessages'], deny: ['ViewChannel'] });
    expect(view(w, 'staff-only')).toBeNull(); // she couldn't see it, so nothing was changed
    expect(text(w.sent.filter((s) => s.channelId === r.id))).toContain('spamming');
    expect(logText(w)).toContain('Member pulled');
  });

  it('only lets Pullroom moderators (roles or members) and admins pull', async () => {
    const w = await setup();
    expect(text(await w.command('bob', 'pullroom pull', { member: 'alice' }))).toContain('Only Pullroom moderators');
    expect(activePullFor(w.ctx, GUILD, 'alice')).toBeNull();
    await w.command('carol', 'pullroom pull', { member: 'alice' });
    expect(activePullFor(w.ctx, GUILD, 'alice')).not.toBeNull();
    expect(text(await w.command('owner', 'pullroom pull', { member: 'alice' }))).toContain('already in a pull room');
    expect(text(await w.command('bob', 'pullroom admin'))).toContain('Only server administrators');
  });

  it("won't pull an administrator, and refuses while turned off", async () => {
    const w = await setup();
    expect(text(await w.command('mod', 'pullroom pull', { member: 'owner' }))).toContain('administrator');
    await w.action('owner', 'pullroom', 'settings', { enabled: 'no' });
    expect(text(await w.command('mod', 'pullroom pull', { member: 'alice' }))).toContain('turned off');
  });

  it('ends from inside the room: transcript, access restored exactly, room deleted', async () => {
    const w = await setup();
    await w.command('mod', 'pullroom pull', { member: 'alice', reason: 'chat' });
    const r = room(w);
    await r.send({ content: 'hello alice' });
    await w.command('mod', 'pullroom end', {}, r.id);
    expect(activePullFor(w.ctx, GUILD, 'alice')).toBeNull();
    expect(w.deletedChannels).toContain(r.id);
    for (const c of ['general', 'snow', 'spooky', 'logs']) expect(view(w, c)).toBeNull();
    expect(view(w, 'secret')).toEqual({ allow: ['SendMessages', 'ViewChannel'], deny: [] });
    const end = w.sent.find((s) => s.channelId === 'logs' && text([s]).includes('Pull ended'))!;
    const transcript = end.payload.files.find((f: any) => f.name.endsWith('.txt'));
    expect(transcript.attachment.toString()).toContain('hello alice');
    expect(text([end])).toContain('ended by staff');
  });

  it("reports conflicts and channels it couldn't restore", async () => {
    const w = await setup();
    await w.command('mod', 'pullroom pull', { member: 'alice' });
    w.channels.get('snow').permissionOverwrites.set('alice', ['ViewChannel']); // someone let her in by hand meanwhile
    w.channels.delete('spooky');
    await w.command('mod', 'pullroom end', { member: 'alice' });
    expect(view(w, 'snow')).toEqual({ allow: ['ViewChannel'], deny: [] });
    const log = logText(w);
    expect(log).toContain('Conflicts');
    expect(log).toContain('#snow');
    expect(log).toContain("Couldn't restore access");
    expect(log).toContain('spooky');
  });

  it('ends when the room is deleted, even while the bot was offline', async () => {
    const w = await setup();
    await w.command('mod', 'pullroom pull', { member: 'alice' });
    w.channels.delete(room(w).id);
    await w.tick();
    expect(activePullFor(w.ctx, GUILD, 'alice')).toBeNull();
    expect(view(w, 'general')).toBeNull();
    expect(logText(w)).toContain('the room was deleted');
  });

  it('ends when the member leaves, even while the bot was offline', async () => {
    const w = await setup();
    await w.command('mod', 'pullroom pull', { member: 'alice' });
    w.members.delete('alice');
    await w.tick();
    expect(activePullFor(w.ctx, GUILD, 'alice')).toBeNull();
    expect(view(w, 'general')).toBeNull();
    expect(w.deletedChannels).toContain(room(w).id);
    expect(logText(w)).toContain('the member left the server');
  });

  it('hides channels created during a pull, and restores them too', async () => {
    const w = await setup();
    await w.command('mod', 'pullroom pull', { member: 'alice' });
    const fresh = w.channel('fresh');
    await hideNewChannel(w.bot, fresh as never);
    expect(view(w, 'fresh')).toEqual({ allow: [], deny: ['ViewChannel'] });
    await w.command('mod', 'pullroom end', { member: 'alice' });
    expect(view(w, 'fresh')).toBeNull();
  });
});
