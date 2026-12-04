import { describe, expect, it } from 'vitest';
import { adjustXp, setXpRole, updateXpSettings } from '../src/domain/xp.js';
import { applyImport, planImport } from '../src/domain/xpImport.js';
import { World } from './fake-discord.js';
import { GUILD } from './helpers.js';

/** A server with the emojitown level roles, flat 100 XP per level, announcing in #levels. */
function setup() {
  const w = new World('2026-12-04T12:00:00Z');
  w.channel('levels');
  const roles: [string, string, number][] = [
    ['pal', "Jeremy's Pal", 5],
    ['reg', 'Poophead Regular', 10],
    ['stan', 'Unicorn Stan', 15],
    ['fan', 'Fan Favorite', 20],
    ['scene', 'Scene Stealer', 30],
    ['legend', 'emojitown Legend', 40],
    ['mayor', 'Mayor', 50],
  ];
  for (const [id, name, level] of roles) {
    w.role(id).name = name;
    setXpRole(w.ctx, GUILD, 'level', id, { level }, 'owner');
  }
  updateXpSettings(w.ctx, GUILD, { announceChannelId: 'levels', levelBase: 100, levelStep: 0 }, 'owner');
  return w;
}
const posts = (w: World) => w.sent.filter((s) => s.channelId === 'levels');
async function reach(w: World, user: string, xp: number) {
  adjustXp(w.ctx, GUILD, user, xp, 'owner', 'test');
  await w.tick();
  return posts(w).at(-1)!.payload;
}

describe('Level-up messages', () => {
  it("announces a new role with its theme and perks, pings the member, and shows how to opt out", async () => {
    const w = setup();
    const p = await reach(w, 'alice', 500);
    expect(p.content).toContain("🤝 <@alice> hit **level 5** and is officially one of **Jeremy's Pals**!");
    expect(p.content).toContain('🔓 **Unlocked:** change your nickname and add reactions');
    expect(p.content).toContain('Next up: **Poophead Regular** at level 10.');
    expect(p.content).toContain('-# Want to opt out of pings for XP related content? Use `/xp ping off`');
    expect(p.allowedMentions).toEqual({ users: ['alice'] });
  });

  it('uses the closest role for levels in between, and the top role at the top', async () => {
    const w = setup();
    await reach(w, 'alice', 500);
    expect((await reach(w, 'alice', 200)).content).toContain("🤝 <@alice> reached **level 7**! Jeremy's proud of his pal.");
    expect((await reach(w, 'alice', 300)).content).toContain('Poophead Regular');
    const mayor = await reach(w, 'bob', 5000);
    expect(mayor.content).toContain('is the new **Mayor** of emojitown!');
    expect(mayor.content).toContain('skipping slowmode');
    expect(mayor.content).not.toContain('Next up');
  });

  it('says only the name, without a mention or ping, once a member turns pings off', async () => {
    const w = setup();
    await w.command('alice', 'xp ping', { state: 'off' });
    const p = await reach(w, 'alice', 100);
    expect(p.content).toContain('🎉 **Alice** reached **level 1**!');
    expect(p.content).not.toContain('<@alice>');
    expect(p.content).toContain('/xp ping on');
    expect(p.allowedMentions).toEqual({ parse: [] });
  });

  it("uses staff's own message for a role when set", async () => {
    const w = setup();
    setXpRole(w.ctx, GUILD, 'level', 'pal', { level: 5, message: '{user} made a friend at level {level}: {role}!' }, 'owner');
    expect((await reach(w, 'alice', 500)).content).toContain("<@alice> made a friend at level 5: **Jeremy's Pal**!");
  });

  it("doesn't post level-ups for imported XP (roles still follow)", async () => {
    const w = setup();
    applyImport(w.ctx, GUILD, planImport(w.ctx, GUILD, [{ userId: 'alice', level: 12, xp: null }], 'level'), 'owner', 'import');
    await w.tick();
    expect(posts(w)).toHaveLength(0);
    expect(w.members.get('alice').roles.cache.has('reg')).toBe(true);
  });
});
