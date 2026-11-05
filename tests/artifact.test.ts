/**
 * Seasonal artifact resolution/formatting with responses shaped like the real API:
 * profile 104 has level/points only; character 202 has the tiers and active perks.
 */
import { describe, it, expect } from 'vitest';
import {
  resolveArtifact,
  formatArtifact,
  type ArtifactLookup,
  type CharacterArtifact,
  type ProfileArtifact,
} from '../src/services/artifact.js';
import type { CachedItemDefinition } from '../src/services/manifest-cache.js';

const ARTIFACT = 2894222926;
const def = (hash: number, name: string, description = '') =>
  ({
    hash,
    name,
    description,
    itemType: 0,
    itemSubType: 0,
    tierType: 0,
    itemTypeDisplayName: 'Artifact Perk',
  }) as CachedItemDefinition;
const defs = [
  def(1, 'Anti-Barrier Hand Cannon', 'Hand cannons fire shield-piercing rounds.'),
  def(2, 'Overload Pulse Rifle', 'Pulse rifles stun Overload champions.'),
  def(3, 'Press The Advantage', 'Breaking a combatant’s shield grants increased weapon stability.'),
  def(4, 'Hidden Perk'),
];

const manifest: ArtifactLookup = {
  getItem: (h) => defs.find((d) => d.hash === h),
  getArtifact: (h) =>
    h === ARTIFACT
      ? {
          name: 'Implement of Curiosity',
          description: "Things didn't get interesting until the first apology.",
          tiers: { '11': 'Tier 1', '12': 'Tier 2' },
        }
      : undefined,
};

const profile: ProfileArtifact = {
  artifactHash: ARTIFACT,
  pointsAcquired: 4,
  powerBonus: 3,
  pointProgression: { level: 4, levelCap: 12, progressToNextLevel: 1200, nextLevelAt: 5000 },
};

const character: CharacterArtifact = {
  artifactHash: ARTIFACT,
  pointsUsed: 3,
  resetCount: 1,
  tiers: [
    {
      tierHash: 11,
      isUnlocked: true,
      pointsToUnlock: 0,
      items: [
        { itemHash: 1, isActive: true, isVisible: true },
        { itemHash: 2, isActive: false, isVisible: true },
        { itemHash: 4, isActive: false, isVisible: false },
      ],
    },
    {
      tierHash: 12,
      isUnlocked: false,
      pointsToUnlock: 3,
      items: [{ itemHash: 3, isActive: false, isVisible: true }],
    },
  ],
};

describe('resolveArtifact', () => {
  const a = resolveArtifact(profile, character, manifest)!;

  it('combines account-wide points (104) with character tiers (202)', () => {
    expect(a.name).toBe('Implement of Curiosity');
    expect(a).toMatchObject({
      level: 4,
      levelCap: 12,
      pointsAcquired: 4,
      pointsUsed: 3,
      powerBonus: 3,
    });
  });

  it('resolves tiers, perk names/descriptions, and hides invisible perks', () => {
    expect(a.tiers.map((t) => `${t.title}:${t.unlocked}:${t.perks.length}`)).toEqual([
      'Tier 1:true:2',
      'Tier 2:false:1',
    ]);
    expect(a.tiers[0].perks[0]).toMatchObject({
      name: 'Anti-Barrier Hand Cannon',
      description: 'Hand cannons fire shield-piercing rounds.',
      active: true,
    });
  });

  it('collects the active perks', () => {
    expect(a.activePerks.map((p) => p.name)).toEqual(['Anti-Barrier Hand Cannon']);
  });

  it('returns null without artifact data', () => {
    expect(resolveArtifact(undefined, undefined, manifest)).toBeNull();
  });

  it('works with only profile data (no character tiers)', () => {
    const only = resolveArtifact(profile, undefined, manifest)!;
    expect(only.tiers).toEqual([]);
    expect(only.pointsUsed).toBe(0);
  });
});

describe('formatArtifact', () => {
  const a = resolveArtifact(profile, character, manifest)!;

  it('shows level, points, power bonus, active perks and every tier', () => {
    const text = formatArtifact(a, { characterLabel: 'Warlock (123)' });
    expect(text).toContain('# Implement of Curiosity');
    expect(text).toContain('**Artifact level:** 4/12 (1200/5000 XP to next)');
    expect(text).toContain('**Unlock points:** 3 used of 4 earned (1 available)');
    expect(text).toContain('**Power bonus:** +3');
    expect(text).toContain(
      '## Active perks (1)\n- Anti-Barrier Hand Cannon: Hand cannons fire shield-piercing rounds.'
    );
    expect(text).toContain('## Tier 1 (unlocked)');
    expect(text).toContain('- **Anti-Barrier Hand Cannon** (active): Hand cannons');
    expect(text).toContain('## Tier 2 (locked - unlocks after spending 3 point(s))');
    expect(text).not.toContain('Hidden Perk');
  });

  it('activeOnly omits the tier list; descriptions can be turned off', () => {
    const text = formatArtifact(a, {
      characterLabel: 'Warlock (123)',
      activeOnly: true,
      descriptions: false,
    });
    expect(text).toContain('- Anti-Barrier Hand Cannon\n');
    expect(text).not.toContain('## Tier 1');
    expect(text).not.toContain('shield-piercing');
  });

  it('keeps multi-paragraph descriptions on one line', () => {
    const multi = resolveArtifact(profile, character, {
      ...manifest,
      getItem: (h) =>
        h === 2
          ? def(2, 'Overload Pulse Rifle', 'Stuns the target.\n\nStrong against Overload.')
          : manifest.getItem(h),
    })!;
    expect(formatArtifact(multi, { characterLabel: 'x' })).toContain(
      '- Overload Pulse Rifle: Stuns the target. Strong against Overload.\n'
    );
  });

  it('says when no perks are active', () => {
    const none = resolveArtifact(
      profile,
      {
        ...character,
        tiers: character.tiers!.map((t) => ({
          ...t,
          items: t.items.map((i) => ({ ...i, isActive: false })),
        })),
      },
      manifest
    )!;
    expect(formatArtifact(none, { characterLabel: 'x' })).toContain(
      '_None selected on this character._'
    );
  });
});
