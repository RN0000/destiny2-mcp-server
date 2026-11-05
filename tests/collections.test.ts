/**
 * Collections: tree building, per-character state merging, category matching, filters and
 * formatting, with data shaped like component 800 + the cached presentation nodes.
 */
import { describe, it, expect } from 'vitest';
import {
  buildCollections,
  matchCategories,
  filterCollections,
  formatCollectionsOverview,
  formatCollectionResults,
  formatEntryLine,
  categoryLabel,
  type CollectiblesResponse,
  type CollectionsLookup,
} from '../src/services/collections.js';
import type {
  CachedCollectible,
  CachedItemDefinition,
  CachedPresentationNode,
} from '../src/services/manifest-cache.js';

const node = (name: string, nodes: number[], collectibles: number[] = []) => ({
  name,
  nodes,
  collectibles,
});
const nodes: Record<number, CachedPresentationNode> = {
  1: node('Items', [10, 20, 30]),
  10: node('Exotic', [11, 12]),
  11: node('Weapons', [], [101, 102]),
  12: node('Armor', [13]),
  13: node('Warlock', [], [201]),
  20: node('Weapons', [21]),
  21: node('Primary', [22]),
  22: node('Hand Cannons', [], [101, 103, 104]),
  30: node('Flair', [31, 40]),
  31: node('Shaders', [], [301]),
  40: node('Empty', [], [999]),
};

const collectible = (name: string, source: string, itemHash: number, scope = 0) => ({
  name,
  source,
  itemHash,
  scope,
});
const collectibles: Record<number, CachedCollectible> = {
  101: collectible('Ace of Spades', 'Source: Exotic Archive at the Tower', 1001),
  102: collectible('Thorn', 'Source: Exotic Archive at the Tower', 1002),
  103: collectible('Fatebringer', 'Source: Vault of Glass', 1003),
  104: collectible('Hidden Gun', 'Source: ???', 1004),
  201: collectible('Sunbracers', 'Source: Exotic Engrams', 2001, 1),
  301: collectible('Superblack', 'Source: Eververse', 3001),
};

const item = (hash: number, name: string, type: string, tierType: number) =>
  ({
    hash,
    name,
    description: '',
    itemType: 3,
    itemSubType: 0,
    tierType,
    itemTypeDisplayName: type,
  }) as CachedItemDefinition;
const items = [
  item(1001, 'Ace of Spades', 'Hand Cannon', 6),
  item(1002, 'Thorn', 'Hand Cannon', 6),
  item(1003, 'Fatebringer', 'Hand Cannon', 5),
  item(2001, 'Sunbracers', 'Gauntlets', 6),
  item(3001, 'Superblack', 'Shader', 5),
];

const manifest: CollectionsLookup = {
  getItem: (h) => items.find((i) => i.hash === h),
  getCollectible: (h) => collectibles[h],
  getPresentationNode: (h) => nodes[h],
};

const res: CollectiblesResponse = {
  profileCollectibles: {
    data: {
      collectionCategoriesRootNodeHash: 1,
      recentCollectibleHashes: [301],
      collectibles: {
        101: { state: 0 },
        102: { state: 1 },
        103: { state: 65 }, // NotAcquired + PurchaseDisabled
        104: { state: 4 }, // Invisible
        301: { state: 0 },
      },
    },
  },
  characterCollectibles: {
    data: {
      A: { collectibles: { 201: { state: 1 } } },
      B: { collectibles: { 201: { state: 0 } } },
    },
  },
};

const tree = buildCollections(res, manifest)!;
const cat = (path: string) => [...tree.categories.values()].find((c) => categoryLabel(c) === path)!;

describe('buildCollections', () => {
  it('counts unique visible entries and hides invisible ones', () => {
    // 101 is listed twice (Exotic and Hand Cannons) but counted once; 104 is invisible
    expect({ total: tree.total, acquired: tree.acquired }).toEqual({ total: 5, acquired: 3 });
    expect(cat('Weapons › Primary › Hand Cannons').entries.map((e) => e.name)).toEqual([
      'Ace of Spades',
      'Fatebringer',
    ]);
  });

  it('aggregates counts up the tree and keeps game order', () => {
    expect(tree.top.map((h) => tree.categories.get(h)!.name)).toEqual([
      'Exotic',
      'Weapons',
      'Flair',
    ]);
    expect(cat('Exotic')).toMatchObject({ total: 3, acquired: 2 });
    expect(cat('Exotic › Weapons')).toMatchObject({ total: 2, acquired: 1 });
  });

  it('drops categories without visible entries', () => {
    expect([...tree.categories.values()].some((c) => c.name === 'Empty')).toBe(false);
    expect(cat('Flair').children).toEqual([31]);
  });

  it('counts a class item as acquired if any character has it, or uses the given character', () => {
    expect(cat('Exotic › Armor › Warlock').entries[0].acquired).toBe(true);
    const forA = buildCollections(res, manifest, 'A')!;
    expect(
      [...forA.categories.values()].find((c) => c.name === 'Warlock')!.entries[0].acquired
    ).toBe(false);
    expect(forA.acquired).toBe(2);
  });

  it('resolves item type, rarity and strips the "Source:" prefix', () => {
    expect(cat('Exotic › Weapons').entries[0]).toMatchObject({
      name: 'Ace of Spades',
      typeName: 'Hand Cannon',
      rarity: 'Exotic',
      source: 'Exotic Archive at the Tower',
      acquired: true,
    });
  });

  it('returns null without collections data or a cached tree', () => {
    expect(buildCollections({}, manifest)).toBeNull();
    expect(buildCollections(res, { getItem: () => undefined })).toBeNull();
  });
});

describe('matchCategories', () => {
  const labels = (q: string) => matchCategories(tree, q).map(categoryLabel);

  it('matches trailing path segments with or without separators', () => {
    expect(labels('Exotic Weapons')).toEqual(['Exotic › Weapons']);
    expect(labels('Exotic > Weapons')).toEqual(['Exotic › Weapons']);
    expect(labels('exotic › armor › warlock')).toEqual(['Exotic › Armor › Warlock']);
    expect(labels('Hand Cannons')).toEqual(['Weapons › Primary › Hand Cannons']);
    expect(labels('Shaders')).toEqual(['Flair › Shaders']);
  });

  it('returns every exact match, but not ones nested inside another match', () => {
    expect(labels('Weapons')).toEqual(['Exotic › Weapons', 'Weapons']);
  });

  it('falls back to all words appearing in the path', () => {
    expect(labels('exo weap')).toEqual(['Exotic › Weapons']);
    expect(labels('nothing like this')).toEqual([]);
  });
});

describe('filterCollections', () => {
  const names = (groups: ReturnType<typeof filterCollections>) =>
    groups.flatMap((g) => g.entries.map((e) => e.name));

  it('lists missing entries across the tree, each entry once', () => {
    expect(names(filterCollections(tree, { status: 'missing' }))).toEqual(['Thorn', 'Fatebringer']);
    expect(names(filterCollections(tree, {}))).toEqual([
      'Ace of Spades',
      'Thorn',
      'Sunbracers',
      'Fatebringer',
      'Superblack',
    ]);
  });

  it('filters by source, name, item type and rarity (case/accent-insensitive)', () => {
    expect(names(filterCollections(tree, { source: 'vault of glass' }))).toEqual(['Fatebringer']);
    expect(names(filterCollections(tree, { name: 'ACE OF' }))).toEqual(['Ace of Spades']);
    expect(names(filterCollections(tree, { itemType: 'shader' }))).toEqual(['Superblack']);
    expect(
      names(filterCollections(tree, { itemType: 'hand cannon', rarity: 'legendary' }))
    ).toEqual(['Fatebringer']);
  });

  it('limits to the given categories', () => {
    const scope = matchCategories(tree, 'Hand Cannons');
    expect(names(filterCollections(tree, { status: 'acquired' }, scope))).toEqual([
      'Ace of Spades',
    ]);
  });
});

describe('formatting', () => {
  it('overview shows totals, the two top levels and recent unlocks', () => {
    const text = formatCollectionsOverview(tree, 'account');
    expect(text).toContain('**Acquired:** 3/5 entries');
    expect(text).toContain('- Exotic: 2/3\n  - Weapons: 1/2\n  - Armor: 1/1\n');
    expect(text).toContain('- Weapons: 1/2\n  - Primary: 1/2\n');
    expect(text).not.toContain('Hand Cannons');
    expect(text).toContain('## Recently acquired\n- [x] Superblack (Legendary Shader) · Eververse');
  });

  it('entry lines mark owned/missing, kind and source', () => {
    const thorn = cat('Exotic › Weapons').entries[1];
    expect(formatEntryLine(thorn)).toBe(
      '- [ ] Thorn (Exotic Hand Cannon) · Exotic Archive at the Tower'
    );
  });

  it('results show the category count, sub-categories, groups and a limit note', () => {
    const filter = { status: 'all' as const };
    const scope = matchCategories(tree, 'Exotic');
    const text = formatCollectionResults(tree, filterCollections(tree, filter, scope), {
      label: 'account',
      filter,
      scope,
      limit: 2,
    });
    expect(text).toContain('# Collections: Exotic (account)');
    expect(text).toContain('**Exotic:** 2/3 acquired');
    expect(text).toContain('**Showing:** 3 entries\n');
    expect(text).toContain('## Sub-categories\n- Weapons: 1/2\n- Armor: 1/1\n');
    expect(text).toContain('## Exotic › Weapons (1/2)\n- [x] Ace of Spades');
    expect(text).not.toContain('Sunbracers');
    expect(text).toContain('_1 more not shown.');
  });

  it('adds the item hash only to entries that share a name', () => {
    const twin = { ...cat('Exotic › Weapons').entries[1], collectibleHash: 105, itemHash: 1005 };
    const groups = filterCollections(tree, { name: 'thorn' });
    groups[0].entries.push(twin);
    const text = formatCollectionResults(tree, groups, {
      label: 'account',
      filter: { name: 'thorn' },
      limit: 10,
    });
    expect(text).toContain('· Exotic Archive at the Tower · item 1002\n');
    expect(text).toContain('· item 1005\n');
    expect(formatEntryLine(cat('Exotic › Weapons').entries[0])).not.toContain('item 1001');
  });

  it('says when nothing matches', () => {
    const filter = { name: 'zzz' };
    const text = formatCollectionResults(tree, filterCollections(tree, filter), {
      label: 'account',
      filter,
      limit: 10,
    });
    expect(text).toContain('**Showing:** 0 entries (name "zzz")');
    expect(text).toContain('_No entries match these filters._');
  });
});
