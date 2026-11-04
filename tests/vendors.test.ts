/**
 * Vendor summarizing / joining / formatting with mocked responses shaped like the real API
 */
import { describe, it, expect } from 'vitest';
import {
  summarizeVendors,
  matchVendors,
  vendorDisplayName,
  resolveVendorItems,
  formatVendorOverview,
  formatVendorItems,
  saleStatusReasons,
  normalizeName,
  formatRefresh,
  type VendorLookup,
  type VendorsResponse,
  type VendorResponse,
} from '../src/services/vendors.js';
import { filterItems, BUCKETS } from '../src/services/inventory.js';
import type { CachedItemDefinition } from '../src/services/manifest-cache.js';

const BANSHEE = 672118013;
const XUR = 2190858386;
const HIDDEN = 2734167; // no definition name
const WEAPON_PERKS = 4241085061;

const def = (hash: number, name: string, extra: Partial<CachedItemDefinition> = {}) =>
  ({
    hash,
    name,
    description: '',
    itemType: 0,
    itemSubType: 0,
    tierType: 2,
    ...extra,
  }) as CachedItemDefinition;

const defs: CachedItemDefinition[] = [
  def(1, 'Rose', {
    itemType: 3,
    itemTypeDisplayName: 'Hand Cannon',
    tierTypeName: 'Legendary',
    bucketTypeHash: BUCKETS.kinetic,
    socketCategories: [[WEAPON_PERKS, [0, 1]]],
  }),
  def(2, 'Weekly Bounty', { itemType: 26 }),
  def(3, 'Outlaw', { plugCategoryIdentifier: 'frames', itemTypeDisplayName: 'Trait' }),
  def(4, 'Kill Clip', { plugCategoryIdentifier: 'frames', itemTypeDisplayName: 'Trait' }),
  def(5, 'Rampage', { plugCategoryIdentifier: 'frames', itemTypeDisplayName: 'Trait' }),
  def(6, 'Glimmer', { itemType: 1 }),
  def(7, 'Hawkmoon', {
    itemType: 3,
    itemTypeDisplayName: 'Hand Cannon',
    tierTypeName: 'Exotic',
    bucketTypeHash: BUCKETS.kinetic,
  }),
];

const manifest: VendorLookup = {
  getItem: (h) => defs.find((d) => d.hash === h),
  getSocketCategoryName: (h) => (h === WEAPON_PERKS ? 'WEAPON PERKS' : undefined),
  getVendor: (h) =>
    ({
      [BANSHEE]: {
        name: 'Banshee-44',
        subtitle: 'Gunsmith',
        categories: ['Quests', 'Bounties', 'Weapons'],
      },
      [XUR]: {
        name: 'Xûr',
        subtitle: 'Agent of the Nine',
        categories: ['Offers', 'Exotic Weapons'],
      },
    })[h],
};

const all: VendorsResponse = {
  vendors: {
    data: {
      [BANSHEE]: {
        vendorHash: BANSHEE,
        enabled: true,
        canPurchase: true,
        nextRefreshDate: '2026-11-04T17:00:00Z',
      },
      [XUR]: { vendorHash: XUR, enabled: true, nextRefreshDate: '9999-12-31T23:59:59.999Z' },
      [HIDDEN]: { vendorHash: HIDDEN, enabled: true },
    },
  },
  sales: {
    data: {
      [BANSHEE]: {
        saleItems: {
          '10': { vendorItemIndex: 10, itemHash: 1 },
          '11': { vendorItemIndex: 11, itemHash: 2 },
        },
      },
      [XUR]: { saleItems: { '3': { vendorItemIndex: 3, itemHash: 7 } } },
      [HIDDEN]: { saleItems: { '1': { vendorItemIndex: 1, itemHash: 2 } } },
    },
  },
};

const banshee: VendorResponse = {
  vendor: {
    data: { vendorHash: BANSHEE, canPurchase: true, nextRefreshDate: '2026-11-04T17:00:00Z' },
  },
  categories: {
    data: {
      categories: [
        { displayCategoryIndex: 2, itemIndexes: [10] },
        { displayCategoryIndex: 1, itemIndexes: [11] },
      ],
    },
  },
  sales: {
    data: {
      '10': {
        vendorItemIndex: 10,
        itemHash: 1,
        saleStatus: 1,
        costs: [{ itemHash: 6, quantity: 50000 }],
      },
      '11': { vendorItemIndex: 11, itemHash: 2, saleStatus: 0, costs: [] },
    },
  },
  itemComponents: {
    instances: { data: { '10': { damageType: 1, primaryStat: { statHash: 1, value: 450 } } } },
    sockets: {
      data: {
        '10': {
          sockets: [
            { plugHash: 3, isVisible: true },
            { plugHash: 5, isVisible: true },
          ],
        },
      },
    },
    reusablePlugs: {
      data: { '1': { plugs: { '1': [{ plugItemHash: 5 }, { plugItemHash: 4 }] } } },
    },
  },
};
// Reusable plugs are keyed by vendorItemIndex just like sockets
banshee.itemComponents!.reusablePlugs = {
  data: { '10': { plugs: { '1': [{ plugItemHash: 5 }, { plugItemHash: 4 }] } } },
};

describe('summarizeVendors', () => {
  const overview = summarizeVendors(all, manifest);

  it('keeps named, enabled vendors that sell something, sorted by name', () => {
    expect(overview.map((v) => v.name)).toEqual(['Banshee-44', 'Xûr']);
  });

  it('counts sale items and weapon/armor items', () => {
    expect(overview[0]).toMatchObject({ saleCount: 2, gearCount: 1, subtitle: 'Gunsmith' });
  });

  it('formats an overview with refresh times (omitting "never")', () => {
    const text = formatVendorOverview(overview);
    expect(text).toContain(
      '- **Banshee-44** (Gunsmith): 2 item(s), 1 weapon/armor - refreshes 2026-11-04 17:00 UTC'
    );
    expect(text).toContain('- **Xûr** (Agent of the Nine): 1 item(s), 1 weapon/armor\n'.trimEnd());
    expect(text).not.toContain('9999');
  });

  it('matches vendors by name or title, ignoring accents', () => {
    expect(matchVendors(overview, 'xur').matches.map((v) => v.name)).toEqual(['Xûr']);
    expect(matchVendors(overview, 'GUNSMITH').matches.map((v) => v.name)).toEqual(['Banshee-44']);
    expect(matchVendors(overview, 'saint').matches).toEqual([]);
  });

  it('treats everything as listed when the response has no vendor groups', () => {
    expect(overview.every((v) => v.listed)).toBe(true);
  });
});

describe('vendor sub-screens', () => {
  const ZAVALA = 69482069;
  const WEEKLY = 153857624; // opened from Zavala's "Weekly" entry
  const XUR_GEAR = 3751514131; // Xûr gear offers, not listed and not linked
  const ABILITIES = 1111; // subclass ability menu: not linked, no gear
  const subDefs: CachedItemDefinition[] = [
    ...defs,
    def(20, 'Weekly: Vanguard Arms Rewards', { previewVendorHash: WEEKLY }),
    def(21, 'Grenade Ability', { itemType: 19 }),
  ];
  const subManifest: VendorLookup = {
    ...manifest,
    getItem: (h) => subDefs.find((d) => d.hash === h),
    getVendor: (h) =>
      ({
        [ZAVALA]: { name: 'Commander Zavala', subtitle: 'Titan Vanguard', categories: [] },
        [WEEKLY]: { name: 'Weekly: Vanguard Arms Rewards', subtitle: '', categories: [] },
        [XUR_GEAR]: { name: 'Strange Gear Offers', subtitle: '', categories: [] },
        [ABILITIES]: { name: 'Abilities', subtitle: '', categories: [] },
        [XUR]: { name: 'Xûr', subtitle: 'Strange Purveyor', categories: [] },
      })[h],
  };
  const res: VendorsResponse = {
    vendorGroups: { data: { groups: [{ vendorGroupHash: 1, vendorHashes: [ZAVALA, XUR] }] } },
    vendors: {
      data: Object.fromEntries(
        [ZAVALA, WEEKLY, XUR_GEAR, ABILITIES, XUR].map((h) => [h, { vendorHash: h, enabled: true }])
      ),
    },
    sales: {
      data: {
        [ZAVALA]: { saleItems: { '1': { vendorItemIndex: 1, itemHash: 20 } } },
        [WEEKLY]: { saleItems: { '1': { vendorItemIndex: 1, itemHash: 1 } } },
        [XUR_GEAR]: { saleItems: { '1': { vendorItemIndex: 1, itemHash: 7 } } },
        [ABILITIES]: { saleItems: { '1': { vendorItemIndex: 1, itemHash: 21 } } },
        [XUR]: { saleItems: { '1': { vendorItemIndex: 1, itemHash: 2 } } },
      },
    },
  };
  const overview = summarizeVendors(res, subManifest);
  const byName = (n: string) => overview.find((v) => v.name === n)!;

  it('marks only vendorGroups vendors as listed, in game order first', () => {
    expect(overview.filter((v) => v.listed).map((v) => v.name)).toEqual([
      'Commander Zavala',
      'Xûr',
    ]);
    expect(byName('Abilities').listed).toBe(false);
  });

  it('labels sub-screens with the vendor whose entry opens them', () => {
    expect(byName('Weekly: Vanguard Arms Rewards').parentName).toBe('Commander Zavala');
    expect(vendorDisplayName(byName('Weekly: Vanguard Arms Rewards'))).toBe(
      'Commander Zavala › Weekly: Vanguard Arms Rewards'
    );
    expect(byName('Strange Gear Offers').parentName).toBeUndefined();
    expect(formatVendorOverview([byName('Weekly: Vanguard Arms Rewards')])).toContain(
      '**Commander Zavala › Weekly: Vanguard Arms Rewards**'
    );
  });

  it('prefers listed vendors but reports skipped sub-screens', () => {
    const { matches, skipped } = matchVendors(overview, 'zavala');
    expect(matches.map((v) => v.name)).toEqual(['Commander Zavala']);
    // The weekly screen matches through its parent's name
    expect(skipped.map((v) => v.name)).toEqual(['Weekly: Vanguard Arms Rewards']);
  });

  it('includes sub-screens when asked', () => {
    const { matches, skipped } = matchVendors(overview, 'zavala', true);
    expect(matches.map(vendorDisplayName)).toEqual([
      'Commander Zavala',
      'Commander Zavala › Weekly: Vanguard Arms Rewards',
    ]);
    expect(skipped).toEqual([]);
  });

  it('falls back to sub-screens when no listed vendor matches', () => {
    expect(matchVendors(overview, 'strange gear').matches.map((v) => v.name)).toEqual([
      'Strange Gear Offers',
    ]);
  });
});

describe('resolveVendorItems', () => {
  const items = resolveVendorItems(BANSHEE, banshee, manifest);
  const rose = items.find((i) => i.name === 'Rose')!;

  it('joins item components by vendorItemIndex (actual rolls)', () => {
    expect(rose.power).toBe(450);
    expect(rose.element).toBe('Kinetic');
    expect(rose.sockets.map((s) => s.current.name)).toEqual(['Outlaw', 'Rampage']);
    expect(rose.sockets[1].options.map((o) => o.name)).toEqual(['Kill Clip']);
    expect(rose.location).toBe('vendor');
    expect(rose.instanceId).toBeUndefined();
  });

  it('labels sale categories, costs and purchase blockers', () => {
    expect(rose.saleCategory).toBe('Weapons');
    expect(rose.costs).toBe('50,000 Glimmer');
    expect(rose.unavailable).toEqual(['no inventory space']);
    const bounty = items.find((i) => i.name === 'Weekly Bounty')!;
    expect(bounty.saleCategory).toBe('Bounties');
    expect(bounty.unavailable).toEqual([]);
  });

  it('supports god-roll search including selectable perks', () => {
    const hits = filterItems(items, { wantedPerks: ['Kill Clip', 'Outlaw'] });
    expect(hits).toHaveLength(1);
    expect(hits[0].matchedPerks.sort()).toEqual(['Kill Clip', 'Outlaw']);
  });

  it('formats vendor stock grouped by category with cost and status', () => {
    const [overview] = summarizeVendors(all, manifest);
    const text = formatVendorItems(overview, items, 'perks');
    expect(text).toContain('## Banshee-44 (Gunsmith) - refreshes 2026-11-04 17:00 UTC');
    expect(text).toContain('### Weapons');
    expect(text).toContain('### Bounties');
    expect(text).toMatch(
      /\*\*Rose\*\* \(Hand Cannon.*\) - costs 50,000 Glimmer; can't buy: no inventory space/
    );
    expect(text).toContain('Perks: Outlaw | Rampage [also: Kill Clip]');
  });
});

describe('helpers', () => {
  it('decodes sale status bit flags', () => {
    expect(saleStatusReasons(0)).toEqual([]);
    expect(saleStatusReasons(2 | 4096)).toEqual(['not enough currency', 'already owned']);
  });

  it('normalizes names', () => {
    expect(normalizeName('  Xûr ')).toBe('xur');
  });

  it('formats refresh dates', () => {
    expect(formatRefresh(undefined)).toBe('');
    expect(formatRefresh('2026-11-04T17:00:00Z')).toBe(' - refreshes 2026-11-04 17:00 UTC');
  });
});
