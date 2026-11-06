/**
 * Account-changing helpers: item location, transfer routing, socket options from reusable plugs
 * and plug sets, plug/socket selection, loadout summaries, and the POST action calls.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  ActionError,
  buildSocketViews,
  choosePlug,
  equipStatusText,
  exoticConflictMessage,
  orderForEquip,
  slotFullMessage,
  formatLoadouts,
  formatSocketViews,
  itemPlace,
  planTransfer,
  summarizeLoadouts,
  POSTMASTER_BUCKET,
  type ItemDetailResponse,
  type LoadoutLookup,
} from '../src/services/actions.js';
import { BungieApiClient } from '../src/api/bungie-client.js';
import type { CachedItemDefinition } from '../src/services/manifest-cache.js';
import type { DestinyItemComponent } from '../src/types/index.js';

const item = (location: number, bucketHash = 1498876634) =>
  ({
    itemHash: 1,
    itemInstanceId: '10',
    quantity: 1,
    location,
    bucketHash,
  }) as DestinyItemComponent;

describe('itemPlace', () => {
  it('detects vault, inventory, equipped and postmaster', () => {
    expect(itemPlace({ item: { data: item(2) } })).toEqual({ kind: 'vault' });
    expect(itemPlace({ characterId: 'A', item: { data: item(1) } })).toEqual({
      kind: 'inventory',
      characterId: 'A',
    });
    expect(
      itemPlace({
        characterId: 'A',
        item: { data: item(1) },
        instance: { data: { isEquipped: true } },
      })
    ).toEqual({ kind: 'equipped', characterId: 'A' });
    expect(itemPlace({ characterId: 'A', item: { data: item(4, POSTMASTER_BUCKET) } }).kind).toBe(
      'postmaster'
    );
  });

  it('throws when the item is missing', () => {
    expect(() => itemPlace({})).toThrow(ActionError);
  });
});

describe('planTransfer', () => {
  const inv = { kind: 'inventory' as const, characterId: 'A' };

  it('routes character to character through the vault', () => {
    expect(planTransfer(inv, 'B')).toEqual([
      { transferToVault: true, characterId: 'A' },
      { transferToVault: false, characterId: 'B' },
    ]);
  });

  it('uses one hop to or from the vault, none when already there', () => {
    expect(planTransfer(inv, 'vault')).toEqual([{ transferToVault: true, characterId: 'A' }]);
    expect(planTransfer({ kind: 'vault' }, 'B')).toEqual([
      { transferToVault: false, characterId: 'B' },
    ]);
    expect(planTransfer({ kind: 'vault' }, 'vault')).toEqual([]);
    expect(planTransfer(inv, 'A')).toEqual([]);
  });

  it('refuses equipped and postmaster items with a hint', () => {
    expect(() => planTransfer({ kind: 'equipped', characterId: 'A' }, 'vault')).toThrow(
      /equip_items/
    );
    expect(() => planTransfer({ kind: 'postmaster', characterId: 'A' }, 'vault')).toThrow(
      /pull_from_postmaster/
    );
  });
});

// A subclass: super (0), two aspect slots (1, 2), three fragment slots (3-5, last disabled)
const SUBCLASS = 9000;
const def = (hash: number, name: string, extra: Partial<CachedItemDefinition> = {}) =>
  ({
    hash,
    name,
    description: '',
    itemType: 19,
    itemSubType: 0,
    tierType: 0,
    ...extra,
  }) as CachedItemDefinition;
const defs = [
  def(SUBCLASS, 'Shadebinder', {
    itemType: 16,
    socketCategories: [
      [10, [0]],
      [11, [1, 2]],
      [12, [3, 4, 5]],
    ],
    socketPlugSets: [500, 600, 600, 700, 700, 700],
  }),
  def(1, "Winter's Wrath", { itemTypeDisplayName: 'Super Ability' }),
  def(2, 'Glacial Quake', { itemTypeDisplayName: 'Super Ability' }),
  def(3, 'Glacial Harvest', { itemTypeDisplayName: 'Stasis Aspect' }),
  def(4, 'Iceflare Bolts', { itemTypeDisplayName: 'Stasis Aspect' }),
  def(5, 'Bleak Watcher', { itemTypeDisplayName: 'Stasis Aspect' }),
  def(6, 'Whisper of Rime', { itemTypeDisplayName: 'Stasis Fragment' }),
  def(7, 'Whisper of Chains', { itemTypeDisplayName: 'Stasis Fragment' }),
  def(8, 'Empty Fragment Socket'),
  def(9, 'Whisper of Shards', { itemTypeDisplayName: 'Stasis Fragment' }),
  def(10, 'Whisper of Hedrons', { itemTypeDisplayName: 'Stasis Fragment' }),
];
const manifest: LoadoutLookup = {
  getItem: (h) => defs.find((d) => d.hash === h),
  getSocketCategoryName: (h) => ({ 10: 'Super', 11: 'Aspects', 12: 'Fragments' })[h],
  getLoadoutName: (h) => (h === 77 ? 'Raid' : undefined),
};
const detail: ItemDetailResponse = {
  characterId: 'A',
  item: { data: { ...item(1, 3284755031), itemHash: SUBCLASS } },
  sockets: {
    data: {
      sockets: [
        { plugHash: 1 },
        { plugHash: 3 },
        { plugHash: 4 },
        { plugHash: 6 },
        { plugHash: 8 },
        { plugHash: 8, isEnabled: false },
      ],
    },
  },
};
const profilePlugs = {
  '500': [{ plugItemHash: 1 }, { plugItemHash: 2 }],
  '600': [{ plugItemHash: 3 }, { plugItemHash: 4 }, { plugItemHash: 5 }],
  '700': [
    { plugItemHash: 6 },
    { plugItemHash: 7 },
    { plugItemHash: 8 },
    { plugItemHash: 9, canInsert: false }, // not unlocked
  ],
};
const characterPlugs = { '700': [{ plugItemHash: 10 }] };
const views = buildSocketViews(SUBCLASS, detail, [profilePlugs, characterPlugs], manifest);

describe('buildSocketViews', () => {
  it('groups sockets by category with current plugs', () => {
    expect(views.map((v) => `${v.index}:${v.category}:${v.current?.name}`)).toEqual([
      "0:Super:Winter's Wrath",
      '1:Aspects:Glacial Harvest',
      '2:Aspects:Iceflare Bolts',
      '3:Fragments:Whisper of Rime',
      '4:Fragments:Empty Fragment Socket',
      '5:Fragments:Empty Fragment Socket',
    ]);
    expect(views[5].enabled).toBe(false);
  });

  it('merges profile and character plug sets and drops locked plugs', () => {
    expect(views[3].options.map((o) => o.name)).toEqual([
      'Whisper of Rime',
      'Whisper of Chains',
      'Empty Fragment Socket',
      'Whisper of Hedrons',
    ]);
  });

  it("uses an item's reusable plugs (weapon perk columns)", () => {
    const weapon = buildSocketViews(
      SUBCLASS,
      {
        sockets: { data: { sockets: [{ plugHash: 1 }] } },
        reusablePlugs: { data: { plugs: { '0': [{ plugItemHash: 1 }, { plugItemHash: 2 }] } } },
      },
      [],
      manifest
    );
    expect(weapon[0].options.map((o) => o.hash)).toEqual([1, 2]);
  });
});

describe('choosePlug', () => {
  it('finds the single socket that accepts a plug', () => {
    const c = choosePlug(views, 'glacial quake');
    expect([c.socket.index, c.plug.name, c.alreadyInserted]).toEqual([0, 'Glacial Quake', false]);
  });

  it('uses an empty enabled slot when the plug fits several', () => {
    expect(choosePlug(views, 'Whisper of Chains').socket.index).toBe(4);
  });

  it('asks for socketIndex when no slot is empty', () => {
    expect(() => choosePlug(views, 'Bleak Watcher')).toThrow(/sockets 1 .*2 .*socketIndex/);
    expect(choosePlug(views, 'Bleak Watcher', 2).socket.index).toBe(2);
  });

  it('reports plugs that are already inserted', () => {
    expect(choosePlug(views, 'Whisper of Rime').alreadyInserted).toBe(true);
  });

  it('accepts a unique partial name or a hash', () => {
    expect(choosePlug(views, 'hedrons').plug.hash).toBe(10);
    expect(choosePlug(views, '2').plug.name).toBe('Glacial Quake');
  });

  it('rejects ambiguous, locked and unknown plugs', () => {
    expect(() => choosePlug(views, 'whisper')).toThrow(/several plugs/);
    expect(() => choosePlug(views, 'Whisper of Shards')).toThrow(/not unlocked/);
    expect(() => choosePlug(views, 'Glacial Quake', 3)).toThrow(/Socket 3 doesn't accept/);
    expect(() => choosePlug(views, 'x', 42)).toThrow(/doesn't exist/);
  });
});

describe('formatting', () => {
  it('lists sockets with options, without repeating the current plug', () => {
    const text = formatSocketViews('Shadebinder (1)', views, { maxOptions: 2 });
    expect(text).toContain(
      "## Super\n- **Socket 0:** Winter's Wrath\n  - Options: Glacial Quake\n"
    );
    expect(text).toContain('- **Socket 5:** Empty Fragment Socket (disabled)');
    expect(text).toContain('Options: Whisper of Chains, Empty Fragment Socket … +1 more');
  });

  it('groups interleaved categories once and title-cases all-caps names', () => {
    const v = (index: number, category: string) => ({
      index,
      category,
      enabled: true,
      options: [],
      current: { hash: index, name: `P${index}`, typeName: '' },
    });
    const text = formatSocketViews('x', [v(0, 'ABILITIES'), v(1, 'SUPER'), v(2, 'ABILITIES')], {
      maxOptions: 5,
    });
    expect(text).toBe(
      '# x\n\n## Abilities\n- **Socket 0:** P0\n- **Socket 2:** P2\n\n## Super\n- **Socket 1:** P1\n'
    );
  });

  it('can show one socket and filter options', () => {
    const text = formatSocketViews('x', views, {
      maxOptions: 30,
      socketIndex: 3,
      filter: 'chains',
    });
    expect(text).toContain('- **Socket 3:** Whisper of Rime\n  - Options: Whisper of Chains\n');
    expect(text).not.toContain('Socket 0');
  });

  it('summarizes loadouts with names and items, marking empty slots', () => {
    const loadouts = summarizeLoadouts(
      [
        { nameHash: 77, items: [{ itemInstanceId: '10' }, { itemInstanceId: '0' }] },
        { items: [{ itemInstanceId: '0' }] },
      ],
      (id) => (id === '10' ? SUBCLASS : undefined),
      manifest
    );
    expect(formatLoadouts('Warlock (A)', loadouts)).toBe(
      '# In-game loadouts for your Warlock (A)\n\n- **0: Raid** - Shadebinder\n- **1:** _empty slot_\n'
    );
  });

  it('describes equip results', () => {
    expect(equipStatusText(1)).toBe('equipped');
    expect(equipStatusText(1634)).toMatch(/orbit/);
    expect(equipStatusText(9999)).toBe('failed (Bungie error code 9999)');
  });
});

describe('BungieApiClient actions', () => {
  const mockFetch = vi.fn();
  global.fetch = mockFetch;
  const tokenProvider = { getAccessToken: vi.fn(async () => 'TOKEN') };
  let client: BungieApiClient;

  beforeEach(() => {
    vi.clearAllMocks();
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ Response: 0, ErrorCode: 1, ErrorStatus: 'Success', Message: 'Ok' }),
    });
    client = new BungieApiClient('test1234567890abcdef1234567890ab', {
      tokenProvider,
      maxRetries: 0,
      rateLimitMs: 0,
    });
  });

  it('POSTs transfers with the bearer token and JSON body', async () => {
    const body = {
      itemReferenceHash: 1,
      stackSize: 1,
      transferToVault: true,
      itemId: '10',
      characterId: 'A',
      membershipType: 3,
    };
    await client.transferItem(body);
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe('https://www.bungie.net/Platform/Destiny2/Actions/Items/TransferItem/');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer TOKEN');
    expect(JSON.parse(init.body)).toEqual(body);
  });

  it('uses the free plug endpoint for socket changes', async () => {
    await client.insertSocketPlugFree({
      plug: { socketIndex: 4, socketArrayType: 0, plugItemHash: 7 },
      itemId: '10',
      characterId: 'A',
      membershipType: 3,
    });
    expect(mockFetch.mock.calls[0][0]).toBe(
      'https://www.bungie.net/Platform/Destiny2/Actions/Items/InsertSocketPlugFree/'
    );
  });

  it('hits the equip, lock, postmaster and loadout endpoints', async () => {
    await client.equipItems({ itemIds: ['10'], characterId: 'A', membershipType: 3 });
    await client.setItemLockState({
      state: true,
      itemId: '10',
      characterId: 'A',
      membershipType: 3,
    });
    await client.pullFromPostmaster({
      itemReferenceHash: 1,
      stackSize: 1,
      itemId: '0',
      characterId: 'A',
      membershipType: 3,
    });
    await client.equipLoadout({ loadoutIndex: 0, characterId: 'A', membershipType: 3 });
    expect(mockFetch.mock.calls.map((c) => c[0].replace(/.*\/Actions\//, ''))).toEqual([
      'Items/EquipItems/',
      'Items/SetLockState/',
      'Items/PullFromPostmaster/',
      'Loadouts/EquipLoadout/',
    ]);
  });
});

describe('pre-checks', () => {
  const gear = (
    hash: number,
    name: string,
    bucketTypeHash: number,
    itemType: number,
    tierType: number
  ) => def(hash, name, { bucketTypeHash, itemType, tierType });
  const KINETIC = 1498876634;
  const HELMET = 3448274439;
  const ARMS = 3551918588;
  const gearDefs = [
    gear(100, 'Lumina', KINETIC, 3, 6),
    gear(101, "Speaker's Sight", HELMET, 2, 6),
    gear(102, 'Sunbracers', ARMS, 2, 6),
    gear(103, 'Legendary Gloves', ARMS, 2, 5),
    gear(104, 'Legendary Hood', HELMET, 2, 5),
  ];
  const m: LoadoutLookup = { getItem: (h) => gearDefs.find((d) => d.hash === h) };
  const slot = (b: number) => ({ [HELMET]: 'Helmet', [ARMS]: 'Gauntlets' })[b] || 'slot';

  it('reports a full slot before a transfer (Bungie would say DestinyNoRoomInDestination)', () => {
    const nine = Array.from({ length: 9 }, () => item(1, KINETIC));
    expect(slotFullMessage(KINETIC, nine, 'Kinetic Weapons', 'Warlock')).toMatch(
      /Kinetic Weapons on your Warlock is full \(9\/9 unequipped\)/
    );
    expect(slotFullMessage(KINETIC, nine.slice(1), 'Kinetic Weapons', 'Warlock')).toBeNull();
    expect(slotFullMessage(KINETIC, nine.slice(1), 'Kinetic Weapons', 'Warlock', 1)).not.toBeNull();
    expect(slotFullMessage(undefined, nine, 'x', 'y')).toBeNull();
  });

  it('catches a second exotic armor piece (Bungie error 1641) and suggests the fix', () => {
    const equipped = [{ itemHash: 102, bucketHash: ARMS }];
    expect(exoticConflictMessage(equipped, [{ instanceId: 'a', itemHash: 101 }], m, slot)).toBe(
      "Speaker's Sight and Sunbracers are both exotic armor; only one can be equipped at a time. Also equip a non-exotic Gauntlets in the same equip_items call (it replaces Sunbracers), or pick a different exotic."
    );
  });

  it('allows swapping exotics when the old one is replaced in the same call', () => {
    const equipped = [{ itemHash: 102, bucketHash: ARMS }];
    const requested = [
      { instanceId: 'a', itemHash: 101 },
      { instanceId: 'b', itemHash: 103 },
    ];
    expect(exoticConflictMessage(equipped, requested, m, slot)).toBeNull();
    // Exotic weapon + exotic armor together is fine
    expect(
      exoticConflictMessage(equipped, [{ instanceId: 'c', itemHash: 100 }], m, slot)
    ).toBeNull();
  });

  it('equips non-exotics first so the old exotic is gone before the new one goes on', () => {
    const order = orderForEquip(
      [
        { instanceId: 'exotic', itemHash: 101 },
        { instanceId: 'legendary', itemHash: 103 },
      ],
      m
    ).map((r) => r.instanceId);
    expect(order).toEqual(['legendary', 'exotic']);
  });

  it('explains per-item equip codes from the spec', () => {
    expect(equipStatusText(1641)).toMatch(/one exotic weapon and one exotic armor/);
    expect(equipStatusText(1671)).toMatch(/orbit, a social space, or offline/);
  });
});

describe('BungieApiClient error bodies', () => {
  const mockFetch = vi.fn();
  beforeEach(() => {
    vi.clearAllMocks();
    global.fetch = mockFetch;
  });

  it('reads the real error from an HTTP 500 body and does not retry it', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      json: async () => ({
        ErrorCode: 1642,
        ErrorStatus: 'DestinyNoRoomInDestination',
        Message: 'There are no item slots available to transfer this item.',
      }),
    });
    const client = new BungieApiClient('test1234567890abcdef1234567890ab', {
      tokenProvider: { getAccessToken: async () => 'TOKEN' },
      maxRetries: 3,
      rateLimitMs: 0,
    });
    const error = await client
      .transferItem({
        itemReferenceHash: 1,
        stackSize: 1,
        transferToVault: false,
        itemId: '10',
        characterId: 'A',
        membershipType: 3,
      })
      .catch((e) => e);
    expect(error.message).toContain('DestinyNoRoomInDestination');
    expect(error.message).toContain('move one to the vault first');
    expect(error.errorCode).toBe(1642);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});
