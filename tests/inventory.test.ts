/**
 * Unit tests for inventory join / perk resolution / filtering / formatting
 * using a mocked profile response and a fake manifest.
 */
import { describe, it, expect } from 'vitest';
import {
  collectItems,
  resolveItem,
  filterItems,
  formatInventory,
  formatItemLine,
  formatPlugObjectives,
  formatObjectiveValue,
  classifyPlug,
  BUCKETS,
  VAULT_BUCKET,
  ItemState,
  type InventoryProfileResponse,
  type ManifestLookup,
} from '../src/services/inventory.js';
import type { CachedItemDefinition } from '../src/services/manifest-cache.js';

// --- Fake manifest -----------------------------------------------------------

const WEAPON_PERKS = 4241085061;
const INTRINSIC = 3956125808;
const WEAPON_MODS = 2685412949;
const WEAPON_COSMETICS = 2048875504;
const ARMOR_PERKS = 3154740035;

function def(
  hash: number,
  name: string,
  extra: Partial<CachedItemDefinition> = {}
): CachedItemDefinition {
  return { hash, name, description: '', itemType: 0, itemSubType: 0, tierType: 2, ...extra };
}

const defs: CachedItemDefinition[] = [
  // Weapon: sockets 0 intrinsic | 1 barrel, 2 mag, 3 trait1, 4 trait2, 9 tracker | 5 shader | 6 mod, 7 masterwork
  def(100, 'Fatebringer', {
    itemType: 3,
    itemTypeDisplayName: 'Hand Cannon',
    tierType: 5,
    tierTypeName: 'Legendary',
    bucketTypeHash: BUCKETS.kinetic,
    isAdept: true,
    socketCategories: [
      [INTRINSIC, [0]],
      [WEAPON_PERKS, [1, 2, 3, 4, 9]],
      [WEAPON_COSMETICS, [5]],
      [WEAPON_MODS, [6, 7]],
    ],
  }),
  def(200, 'Adaptive Frame', {
    plugCategoryIdentifier: 'intrinsics',
    itemTypeDisplayName: 'Intrinsic',
  }),
  def(201, 'Fluted Barrel', { plugCategoryIdentifier: 'barrels', itemTypeDisplayName: 'Barrel' }),
  def(202, 'Accurized Rounds', {
    plugCategoryIdentifier: 'magazines',
    itemTypeDisplayName: 'Magazine',
  }),
  def(203, 'Explosive Payload', {
    plugCategoryIdentifier: 'frames',
    itemTypeDisplayName: 'Enhanced Trait',
  }),
  def(204, 'Firefly', { plugCategoryIdentifier: 'frames', itemTypeDisplayName: 'Trait' }),
  def(205, 'Opening Shot', { plugCategoryIdentifier: 'frames', itemTypeDisplayName: 'Trait' }),
  def(206, 'Superblack', { plugCategoryIdentifier: 'shader' }),
  def(207, 'Empty Mod Socket', { plugCategoryIdentifier: 'v400.weapon.mod_empty' }),
  def(208, 'Tier 1: Handling', {
    plugCategoryIdentifier: 'v400.plugs.weapons.masterworks.stat.handling',
  }),
  def(209, 'Kill Tracker', { plugCategoryIdentifier: 'v400.plugs.weapons.masterworks.trackers' }),
  def(210, 'Explosive Payload', { plugCategoryIdentifier: 'frames', itemTypeDisplayName: 'Trait' }),
  // Armor
  def(300, 'Iron Helm', {
    itemType: 2,
    itemTypeDisplayName: 'Helmet',
    tierType: 5,
    tierTypeName: 'Legendary',
    bucketTypeHash: BUCKETS.helmet,
    classType: 0,
    socketCategories: [[ARMOR_PERKS, [0]]],
  }),
  def(301, 'Iron Lord Set Bonus', {
    plugCategoryIdentifier: 'armor_perks',
    itemTypeDisplayName: 'Armor Perk',
  }),
  // Exotic void weapon in the vault
  def(400, 'Graviton Lance', {
    itemType: 3,
    itemTypeDisplayName: 'Pulse Rifle',
    tierType: 6,
    tierTypeName: 'Exotic',
    bucketTypeHash: BUCKETS.energy,
  }),
  // Non-gear item
  def(500, 'Ghost Shell', { itemType: 24, bucketTypeHash: 4023194814 }),
];

const manifest: ManifestLookup = {
  getItem: (h) => defs.find((d) => d.hash === h),
  getSocketCategoryName: (h) =>
    ({
      [WEAPON_PERKS]: 'WEAPON PERKS',
      [INTRINSIC]: 'INTRINSIC TRAITS',
      [WEAPON_MODS]: 'WEAPON MODS',
      [WEAPON_COSMETICS]: 'WEAPON COSMETICS',
      [ARMOR_PERKS]: 'ARMOR PERKS',
    })[h],
  getStatName: (h) => ({ 4043523819: 'Impact', 1240592695: 'Range' })[h],
  getBucketName: () => undefined, // exercise fallback names
};

// --- Mocked profile response ------------------------------------------------

const WARLOCK = '2305843009300000001';
const TITAN = '2305843009300000002';

const item = (itemHash: number, itemInstanceId: string, bucketHash: number, state = 0) => ({
  itemHash,
  itemInstanceId,
  bucketHash,
  quantity: 1,
  bindStatus: 0,
  location: 1,
  transferStatus: 0,
  lockable: true,
  state,
  dismantlePermission: 0,
  isWrapper: false,
});

const profile: InventoryProfileResponse = {
  characters: {
    data: { [WARLOCK]: { classType: 2, light: 2010 }, [TITAN]: { classType: 0, light: 2000 } },
  },
  characterEquipment: {
    data: {
      [WARLOCK]: {
        items: [
          item(
            100,
            '6917529000000000001',
            BUCKETS.kinetic,
            ItemState.Crafted | ItemState.Masterwork
          ),
          item(500, '6917529000000000009', 4023194814),
        ],
      },
      [TITAN]: { items: [item(300, '6917529000000000002', BUCKETS.helmet, ItemState.Locked)] },
    },
  },
  characterInventories: {
    data: { [WARLOCK]: { items: [item(100, '6917529000000000003', BUCKETS.kinetic)] } },
  },
  profileInventory: {
    data: {
      items: [
        item(400, '6917529000000000004', VAULT_BUCKET),
        item(999, '6917529000000000005', 1469714392), // consumables bucket - not vault gear
      ],
    },
  },
  itemComponents: {
    instances: {
      data: {
        '6917529000000000001': {
          damageType: 1,
          primaryStat: { statHash: 1, value: 2010 },
          gearTier: 4,
        },
        '6917529000000000003': { damageType: 1, primaryStat: { statHash: 1, value: 1990 } },
        '6917529000000000004': { damageType: 4, primaryStat: { statHash: 1, value: 2000 } },
        '6917529000000000002': {
          primaryStat: { statHash: 1, value: 2005 },
          energy: { energyCapacity: 10, energyUsed: 7 },
        },
      },
    },
    sockets: {
      data: {
        '6917529000000000001': {
          sockets: [
            { plugHash: 200, isEnabled: true, isVisible: true },
            { plugHash: 201, isEnabled: true, isVisible: true },
            { plugHash: 202, isEnabled: true, isVisible: true },
            { plugHash: 203, isEnabled: true, isVisible: true },
            { plugHash: 204, isEnabled: true, isVisible: true },
            { plugHash: 206, isEnabled: true, isVisible: true },
            { plugHash: 207, isEnabled: true, isVisible: true },
            { plugHash: 208, isEnabled: true, isVisible: true },
            {},
            { plugHash: 209, isEnabled: true, isVisible: true },
          ],
        },
        '6917529000000000003': {
          sockets: [
            { plugHash: 200 },
            { plugHash: 201 },
            { plugHash: 202 },
            { plugHash: 205 },
            { plugHash: 204 },
          ],
        },
        '6917529000000000002': { sockets: [{ plugHash: 301, isVisible: true }] },
      },
    },
    reusablePlugs: {
      data: {
        // Crafted copy can switch column 3 between enhanced Explosive Payload and Opening Shot
        '6917529000000000001': {
          plugs: { '3': [{ plugItemHash: 203 }, { plugItemHash: 205 }, { plugItemHash: 210 }] },
        },
      },
    },
    stats: {
      data: {
        '6917529000000000001': {
          stats: {
            '4043523819': { statHash: 4043523819, value: 84 },
            '1240592695': { statHash: 1240592695, value: 46 },
          },
        },
      },
    },
  },
};

const resolveAll = (scope: Parameters<typeof collectItems>[1], characterId?: string) =>
  collectItems(profile, scope, characterId).map((r) =>
    resolveItem(r, profile.itemComponents, manifest)
  );

// --- Tests --------------------------------------------------------------------

describe('collectItems', () => {
  it('equipped scope returns only equipped items from every character', () => {
    const refs = collectItems(profile, 'equipped');
    expect(refs).toHaveLength(3);
    expect(refs.every((r) => r.location === 'equipped')).toBe(true);
  });

  it('characters scope adds character inventories', () => {
    expect(collectItems(profile, 'characters')).toHaveLength(4);
  });

  it('vault scope only returns items in the vault bucket', () => {
    const refs = collectItems(profile, 'vault');
    expect(refs).toHaveLength(1);
    expect(refs[0].item.itemHash).toBe(400);
  });

  it('characterId restricts to one character and excludes the vault', () => {
    const refs = collectItems(profile, 'all', TITAN);
    expect(refs).toHaveLength(1);
    expect(refs[0].characterId).toBe(TITAN);
  });
});

describe('resolveItem (join by itemInstanceId)', () => {
  const [fatebringer] = resolveAll('equipped', WARLOCK);

  it('resolves name, type, slot, element, power, tier and state flags', () => {
    expect(fatebringer.name).toBe('Fatebringer');
    expect(fatebringer.typeName).toBe('Hand Cannon');
    expect(fatebringer.slot).toBe('Kinetic Weapons');
    expect(fatebringer.element).toBe('Kinetic');
    expect(fatebringer.power).toBe(2010);
    expect(fatebringer.gearTier).toBe(4);
    expect(fatebringer.crafted).toBe(true);
    expect(fatebringer.masterworked).toBe(true);
    expect(fatebringer.adept).toBe(true);
    expect(fatebringer.locked).toBe(false);
  });

  it('groups plugs into intrinsic/perk/mod/masterwork/cosmetic and drops trackers + empty sockets', () => {
    const kinds = fatebringer.sockets.map((s) => `${s.kind}:${s.current.name}`);
    expect(kinds).toEqual([
      'intrinsic:Adaptive Frame',
      'perk:Fluted Barrel',
      'perk:Accurized Rounds',
      'perk:Explosive Payload',
      'perk:Firefly',
      'cosmetic:Superblack',
      'masterwork:Tier 1: Handling',
    ]);
  });

  it('marks enhanced perks and lists selectable alternatives from reusable plugs', () => {
    const col3 = fatebringer.sockets.find((s) => s.socketIndex === 3)!;
    expect(col3.current.enhanced).toBe(true);
    expect(col3.options.map((o) => `${o.name}${o.enhanced ? '+' : ''}`)).toEqual([
      'Opening Shot',
      'Explosive Payload', // non-enhanced version is a distinct option
    ]);
  });

  it('resolves stat names', () => {
    expect(fatebringer.stats).toEqual(
      expect.arrayContaining([
        { name: 'Impact', value: 84 },
        { name: 'Range', value: 46 },
      ])
    );
  });

  it('uses the definition bucket for vault items', () => {
    const [lance] = resolveAll('vault');
    expect(lance.slot).toBe('Energy Weapons');
    expect(lance.slotBucketHash).toBe(BUCKETS.energy);
    expect(lance.element).toBe('Void');
    expect(lance.rarity).toBe('Exotic');
    expect(lance.sockets).toEqual([]); // no socket data requested/returned
  });

  it('handles items missing from the manifest', () => {
    const unknown = resolveItem(
      { item: item(12345, '1', BUCKETS.kinetic), location: 'vault' },
      undefined,
      manifest
    );
    expect(unknown.name).toBe('Unknown item (12345)');
    expect(unknown.category).toBe('other');
  });
});

describe('classifyPlug', () => {
  it('hides trackers and empty sockets', () => {
    expect(classifyPlug('WEAPON PERKS', manifest.getItem(209))).toBeNull();
    expect(classifyPlug('WEAPON MODS', manifest.getItem(207))).toBeNull();
    expect(classifyPlug('WEAPON PERKS', undefined)).toBeNull();
  });
});

describe('filterItems', () => {
  const all = resolveAll('all');

  it('defaults to weapons + armor only', () => {
    expect(filterItems(all).map((i) => i.name)).not.toContain('Ghost Shell');
    expect(filterItems(all, { category: 'any' }).map((i) => i.name)).toContain('Ghost Shell');
  });

  it('filters by slot, element, rarity, class, crafted and name', () => {
    expect(filterItems(all, { slot: 'helmet' }).map((i) => i.name)).toEqual(['Iron Helm']);
    expect(filterItems(all, { element: 'void' }).map((i) => i.name)).toEqual(['Graviton Lance']);
    expect(filterItems(all, { rarity: 'exotic' })).toHaveLength(1);
    expect(filterItems(all, { classType: 'titan' }).map((i) => i.name)).toEqual(['Iron Helm']);
    expect(filterItems(all, { crafted: true })).toHaveLength(1);
    expect(filterItems(all, { name: 'fate' })).toHaveLength(2);
    expect(filterItems(all, { category: 'armor' })).toHaveLength(1);
  });

  it('god-roll compare keeps matching copies, best match first, including selectable perks', () => {
    const result = filterItems(all, { wantedPerks: ['opening shot', 'Firefly', 'Fluted Barrel'] });
    expect(result).toHaveLength(2);
    // Equipped crafted copy: Fluted Barrel + Firefly current, Opening Shot selectable => 3 matches
    expect(result[0].instanceId).toBe('6917529000000000001');
    expect(result[0].matchedPerks.sort()).toEqual(['Firefly', 'Fluted Barrel', 'Opening Shot']);
    expect(result[1].matchedPerks).toHaveLength(3);
  });

  it('drops items without any wanted perk', () => {
    expect(filterItems(all, { wantedPerks: ['Rampage'] })).toEqual([]);
  });

  it('sorts equipped before inventory before vault', () => {
    const locations = filterItems(all).map((i) => i.location);
    expect(locations).toEqual(
      [...locations].sort(
        (a, b) =>
          ['equipped', 'inventory', 'vault'].indexOf(a) -
          ['equipped', 'inventory', 'vault'].indexOf(b)
      )
    );
  });
});

describe('formatting', () => {
  const all = filterItems(resolveAll('all'));

  it('summary output is one line per item', () => {
    const out = formatInventory(all, {
      detail: 'summary',
      characterClasses: { [WARLOCK]: 2, [TITAN]: 0 },
    });
    expect(out).toContain(`## Equipped - Warlock (${WARLOCK})`);
    expect(out).toContain('## Vault');
    expect(out).toContain('### Kinetic Weapons');
    expect(out).not.toContain('Perks:');
    const itemLines = out.split('\n').filter((l) => l.startsWith('- **'));
    expect(itemLines).toHaveLength(all.length);
  });

  it('perks detail shows columns with alternatives and flags', () => {
    const line = formatItemLine(all[0], 'perks');
    expect(line).toContain(
      '**Fatebringer** (Hand Cannon, Legendary, Kinetic, 2010 Power, Tier 4, Adept, Crafted, Masterworked)'
    );
    expect(line).toContain(
      'Perks: Adaptive Frame | Fluted Barrel | Accurized Rounds | Explosive Payload (Enhanced) [also: Opening Shot, Explosive Payload] | Firefly'
    );
    expect(line).toContain('Masterwork: Tier 1: Handling');
    expect(line).not.toContain('Kill Tracker');
    expect(line).not.toContain('Stats:');
  });

  it('full detail adds stats, cosmetics and energy', () => {
    expect(formatItemLine(all[0], 'full')).toMatch(
      /Stats: (Impact 84, Range 46|Range 46, Impact 84)/
    );
    expect(formatItemLine(all[0], 'full')).toContain('Cosmetics: Superblack');
    const helm = all.find((i) => i.name === 'Iron Helm')!;
    const helmLine = formatItemLine(helm, 'full');
    expect(helmLine).toContain('Titan');
    expect(helmLine).toContain('Locked');
    expect(helmLine).toContain('Energy: 7/10');
    expect(helmLine).toContain('Perks: Iron Lord Set Bonus');
  });

  it('highlights wanted perks', () => {
    const [best] = filterItems(resolveAll('all'), { wantedPerks: ['Firefly'] });
    expect(formatItemLine(best, 'perks', ['Firefly'])).toContain('**Firefly**');
    expect(formatItemLine(best, 'perks', ['Firefly'])).toContain('matches 1/1: Firefly');
  });

  it('formats plug objectives (kill tracker / catalyst progress)', () => {
    const out = formatPlugObjectives(
      {
        '209': [{ objectiveHash: 1, progress: 1234, completionValue: 0 }],
        '208': [{ objectiveHash: 2, progress: 300, completionValue: 500, complete: false }],
      },
      manifest
    );
    expect(out).toContain('- Kill Tracker: 1,234');
    expect(out).toContain('- Tier 1: Handling: 300/500');
  });

  it('labels objectives from the manifest and renders values by style (real Rose data)', () => {
    const objectives: Record<
      number,
      { description: string; inProgressValueStyle: number; completedValueStyle: number }
    > = {
      2579044636: {
        description: 'Enemies Defeated',
        inProgressValueStyle: 6,
        completedValueStyle: 6,
      },
      325548827: { description: 'Level Progress', inProgressValueStyle: 3, completedValueStyle: 0 },
      3077315735: { description: 'Weapon Level', inProgressValueStyle: 6, completedValueStyle: 0 },
      3947811849: { description: 'Shaping Date', inProgressValueStyle: 4, completedValueStyle: 4 },
      55: { description: 'Secret', inProgressValueStyle: 8, completedValueStyle: 8 },
    };
    const withObjectives: ManifestLookup = { ...manifest, getObjective: (h) => objectives[h] };
    const out = formatPlugObjectives(
      {
        '209': [{ objectiveHash: 2579044636, progress: 506, completionValue: 1, complete: true }],
        // Crafted-weapon record plug has no name in the manifest
        '4025934129': [
          { objectiveHash: 325548827, progress: 294, completionValue: 1000, complete: false },
          { objectiveHash: 3077315735, progress: 22, completionValue: 1, complete: true },
          { objectiveHash: 3947811849, progress: 1791494591, completionValue: 1, complete: true },
          { objectiveHash: 55, progress: 1, completionValue: 1 },
        ],
      },
      withObjectives
    );
    expect(out.split('\n')).toEqual([
      '- Kill Tracker - Enemies Defeated: 506',
      '- Level Progress: 29%',
      '- Weapon Level: 22',
      `- Shaping Date: ${new Date(1791494591 * 1000).toISOString().slice(0, 10)}`,
    ]);
  });

  it('formats other value styles', () => {
    const s = (inProgressValueStyle: number) => ({ inProgressValueStyle, completedValueStyle: 0 });
    expect(formatObjectiveValue({ objectiveHash: 1, progress: 0, complete: false }, s(2))).toBe(
      'not complete'
    );
    expect(formatObjectiveValue({ objectiveHash: 1, progress: 3, completionValue: 5 }, s(1))).toBe(
      '3/5'
    );
    expect(formatObjectiveValue({ objectiveHash: 1, progress: 3725 }, s(7))).toBe('1h 2m');
    expect(formatObjectiveValue({ objectiveHash: 1, progress: 40 }, s(12))).toBe('40%');
    expect(
      formatObjectiveValue({ objectiveHash: 1, progress: 5, completionValue: 5, complete: true })
    ).toBe('5/5 (complete)');
  });
});
