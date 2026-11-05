/**
 * Inventory helpers: join Bungie profile components by itemInstanceId, resolve names via the
 * manifest cache, filter, and format compact text for the MCP client.
 *
 * Everything here is pure (no network) so it can be unit tested with mocked responses.
 */
import type { DestinyItemComponent } from '../types/index.js';
import type { CachedItemDefinition, CachedObjective } from './manifest-cache.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Subset of ManifestCache used here (lets tests pass a fake) */
export interface ManifestLookup {
  getItem(hash: number): CachedItemDefinition | undefined;
  getSocketCategoryName?(hash: number): string | undefined;
  getStatName?(hash: number): string | undefined;
  getBucketName?(hash: number): string | undefined;
  getObjective?(hash: number): CachedObjective | undefined;
}

export interface ItemInstanceComponent {
  damageType?: number;
  damageTypeHash?: number;
  primaryStat?: { statHash: number; value: number };
  itemLevel?: number;
  quality?: number;
  isEquipped?: boolean;
  canEquip?: boolean;
  energy?: { energyCapacity: number; energyUsed: number; energyUnused?: number };
  /** Gear tier (1-5) introduced with Edge of Fate; absent on older items */
  gearTier?: number;
}

export interface ItemSocketState {
  plugHash?: number;
  isEnabled?: boolean;
  isVisible?: boolean;
}

export interface ReusablePlug {
  plugItemHash: number;
  canInsert?: boolean;
  enabled?: boolean;
}

export interface PlugObjective {
  objectiveHash: number;
  progress?: number;
  completionValue?: number;
  complete?: boolean;
  visible?: boolean;
}

/** profile.itemComponents (also the shape we build for single-item responses) */
export interface ItemComponentSets {
  instances?: { data?: Record<string, ItemInstanceComponent> };
  stats?: { data?: Record<string, { stats: Record<string, { statHash: number; value: number }> }> };
  sockets?: { data?: Record<string, { sockets: ItemSocketState[] }> };
  reusablePlugs?: { data?: Record<string, { plugs: Record<string, ReusablePlug[]> }> };
  plugObjectives?: {
    data?: Record<string, { objectivesPerPlug: Record<string, PlugObjective[]> }>;
  };
}

export interface InventoryProfileResponse {
  characters?: { data?: Record<string, { classType: number; light: number }> };
  characterEquipment?: { data?: Record<string, { items: DestinyItemComponent[] }> };
  characterInventories?: { data?: Record<string, { items: DestinyItemComponent[] }> };
  profileInventory?: { data?: { items: DestinyItemComponent[] } };
  itemComponents?: ItemComponentSets;
}

export type InventoryScope = 'equipped' | 'characters' | 'vault' | 'all';
export type ItemLocation = 'equipped' | 'inventory' | 'vault' | 'vendor';

export interface ItemRef {
  item: DestinyItemComponent;
  location: ItemLocation;
  characterId?: string;
}

export type PlugKind = 'intrinsic' | 'perk' | 'mod' | 'masterwork' | 'cosmetic';

export interface ResolvedPlug {
  hash: number;
  name: string;
  enhanced: boolean;
}

export interface SocketColumn {
  socketIndex: number;
  category: string;
  kind: PlugKind;
  current: ResolvedPlug;
  /** Other selectable plugs in this socket (multi-perk columns, crafted weapons) */
  options: ResolvedPlug[];
}

export interface InventoryItem {
  itemHash: number;
  instanceId?: string;
  name: string;
  category: 'weapon' | 'armor' | 'other';
  typeName: string;
  rarity: string;
  slot: string;
  slotBucketHash?: number;
  location: ItemLocation;
  characterId?: string;
  classType?: number;
  element?: string;
  power?: number;
  gearTier?: number;
  energy?: { used: number; capacity: number };
  crafted: boolean;
  masterworked: boolean;
  adept: boolean;
  locked: boolean;
  deepsight: boolean;
  sockets: SocketColumn[];
  stats: Array<{ name: string; value: number }>;
}

export interface InventoryFilter {
  category?: 'weapon' | 'armor' | 'gear' | 'any';
  name?: string;
  slot?: SlotKey;
  element?: ElementKey;
  rarity?: 'exotic' | 'legendary';
  classType?: 'titan' | 'hunter' | 'warlock';
  crafted?: boolean;
  adept?: boolean;
  /** "God roll" compare: keep items that can roll/have any of these perks */
  wantedPerks?: string[];
}

export interface FilteredItem extends InventoryItem {
  matchedPerks: string[];
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const BUCKETS = {
  kinetic: 1498876634,
  energy: 2465295065,
  power: 953998645,
  helmet: 3448274439,
  arms: 3551918588,
  chest: 14239492,
  legs: 20886954,
  class: 1585787867,
} as const;
export type SlotKey = keyof typeof BUCKETS;
export const VAULT_BUCKET = 138197802;

const BUCKET_FALLBACK_NAMES: Record<number, string> = {
  [BUCKETS.kinetic]: 'Kinetic Weapons',
  [BUCKETS.energy]: 'Energy Weapons',
  [BUCKETS.power]: 'Power Weapons',
  [BUCKETS.helmet]: 'Helmet',
  [BUCKETS.arms]: 'Gauntlets',
  [BUCKETS.chest]: 'Chest Armor',
  [BUCKETS.legs]: 'Leg Armor',
  [BUCKETS.class]: 'Class Armor',
};
const SLOT_ORDER: number[] = Object.values(BUCKETS);

/** DestinyDamageType enum values */
export const ELEMENTS = {
  kinetic: 1,
  arc: 2,
  solar: 3,
  void: 4,
  stasis: 6,
  strand: 7,
} as const;
export type ElementKey = keyof typeof ELEMENTS;
const DAMAGE_TYPE_NAMES: Record<number, string> = {
  1: 'Kinetic',
  2: 'Arc',
  3: 'Solar',
  4: 'Void',
  5: 'Raid',
  6: 'Stasis',
  7: 'Strand',
};

/** ItemState bit flags */
export const ItemState = {
  Locked: 1,
  Tracked: 2,
  Masterwork: 4,
  Crafted: 8,
  HighlightedObjective: 16, // Deepsight resonance
} as const;

const CLASS_NAMES: Record<number, string> = { 0: 'Titan', 1: 'Hunter', 2: 'Warlock' };
const CLASS_KEYS: Record<string, number> = { titan: 0, hunter: 1, warlock: 2 };

/** Used only if the cached socket category names are missing */
const SOCKET_CATEGORY_FALLBACK: Record<number, string> = {
  3956125808: 'INTRINSIC TRAITS',
  4241085061: 'WEAPON PERKS',
  2685412949: 'WEAPON MODS',
  2048875504: 'WEAPON COSMETICS',
  3154740035: 'ARMOR PERKS',
  2518356196: 'ARMOR PERKS',
  590099826: 'ARMOR MODS',
  760375309: 'ARMOR TIER',
  1926152773: 'ARMOR COSMETICS',
};

// ---------------------------------------------------------------------------
// Collection
// ---------------------------------------------------------------------------

/** Gathers item references for the requested scope (and optional character) */
export function collectItems(
  profile: InventoryProfileResponse,
  scope: InventoryScope,
  characterId?: string
): ItemRef[] {
  const refs: ItemRef[] = [];
  const includeChar = (id: string) => !characterId || id === characterId;

  if (scope === 'equipped' || scope === 'characters' || scope === 'all') {
    for (const [charId, eq] of Object.entries(profile.characterEquipment?.data || {})) {
      if (!includeChar(charId)) {
        continue;
      }
      for (const item of eq.items || []) {
        refs.push({ item, location: 'equipped', characterId: charId });
      }
    }
  }

  if (scope === 'characters' || scope === 'all') {
    for (const [charId, inv] of Object.entries(profile.characterInventories?.data || {})) {
      if (!includeChar(charId)) {
        continue;
      }
      for (const item of inv.items || []) {
        refs.push({ item, location: 'inventory', characterId: charId });
      }
    }
  }

  if ((scope === 'vault' || scope === 'all') && !characterId) {
    for (const item of profile.profileInventory?.data?.items || []) {
      // profileInventory also holds consumables/mods; only the vault bucket is gear storage
      if (item.bucketHash === VAULT_BUCKET) {
        refs.push({ item, location: 'vault' });
      }
    }
  }

  return refs;
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

function resolvePlug(hash: number, manifest: ManifestLookup): ResolvedPlug {
  const def = manifest.getItem(hash);
  return {
    hash,
    name: def?.name || `Unknown plug (${hash})`,
    enhanced: Boolean(def?.itemTypeDisplayName?.startsWith('Enhanced')),
  };
}

/** Returns the kind of plug, or null when it should never be shown (empty sockets, trackers) */
export function classifyPlug(
  categoryName: string,
  plugDef: CachedItemDefinition | undefined
): PlugKind | null {
  const pci = plugDef?.plugCategoryIdentifier || '';
  const name = plugDef?.name || '';
  if (!plugDef) {
    return null;
  }
  if (pci.includes('trackers') || pci.includes('mementos') || pci.includes('crafting.plugs')) {
    return null;
  }
  if (pci.includes('empty') || /^(Empty|Default) /i.test(name) || name === 'Upgrade Armor') {
    return null;
  }
  const cat = categoryName.toUpperCase();
  if (cat.includes('COSMETIC') || pci === 'shader' || pci.includes('skins')) {
    return 'cosmetic';
  }
  if (pci.includes('masterworks') || cat === 'ARMOR TIER') {
    return 'masterwork';
  }
  if (cat.includes('INTRINSIC') || pci === 'intrinsics') {
    return 'intrinsic';
  }
  if (cat.includes('PERK')) {
    return 'perk';
  }
  return 'mod';
}

export function rarityName(def: CachedItemDefinition | undefined): string {
  if (def?.tierTypeName) {
    return def.tierTypeName;
  }
  const tiers: Record<number, string> = {
    2: 'Basic',
    3: 'Common',
    4: 'Rare',
    5: 'Legendary',
    6: 'Exotic',
  };
  return tiers[def?.tierType ?? 0] || 'Unknown';
}

export function bucketName(hash: number | undefined, manifest: ManifestLookup): string {
  if (!hash) {
    return 'Other';
  }
  return manifest.getBucketName?.(hash) || BUCKET_FALLBACK_NAMES[hash] || 'Other';
}

/** Joins one item with its instance/stats/sockets components and resolves names */
export function resolveItem(
  ref: ItemRef,
  components: ItemComponentSets | undefined,
  manifest: ManifestLookup
): InventoryItem {
  const { item } = ref;
  const def = manifest.getItem(item.itemHash);
  const id = item.itemInstanceId;
  const instance = id ? components?.instances?.data?.[id] : undefined;
  const socketStates = id ? components?.sockets?.data?.[id]?.sockets : undefined;
  const reusable = id ? components?.reusablePlugs?.data?.[id]?.plugs : undefined;
  const statData = id ? components?.stats?.data?.[id]?.stats : undefined;

  // Vault items report the vault bucket; use the definition's bucket for the slot
  const slotBucketHash =
    item.bucketHash && item.bucketHash !== VAULT_BUCKET ? item.bucketHash : def?.bucketTypeHash;

  const category: InventoryItem['category'] =
    def?.itemType === 3 ? 'weapon' : def?.itemType === 2 ? 'armor' : 'other';

  // Socket columns grouped by socket category
  const sockets: SocketColumn[] = [];
  if (socketStates) {
    const layout: Array<[number, number[]]> = def?.socketCategories ?? [
      [0, socketStates.map((_, i) => i)],
    ];
    for (const [categoryHash, indexes] of layout) {
      const categoryName =
        manifest.getSocketCategoryName?.(categoryHash) ||
        SOCKET_CATEGORY_FALLBACK[categoryHash] ||
        'OTHER';
      for (const socketIndex of indexes) {
        const state = socketStates[socketIndex];
        if (!state?.plugHash || state.isVisible === false) {
          continue;
        }
        const plugDef = manifest.getItem(state.plugHash);
        const kind = classifyPlug(categoryName, plugDef);
        if (!kind) {
          continue;
        }
        const current = resolvePlug(state.plugHash, manifest);
        const options: ResolvedPlug[] = [];
        // Enhanced and base versions share a name, so dedupe on name + enhanced
        const seen = new Set<string>([`${current.name}|${current.enhanced}`]);
        if (kind === 'perk' || kind === 'intrinsic') {
          for (const option of reusable?.[String(socketIndex)] || []) {
            const resolved = resolvePlug(option.plugItemHash, manifest);
            const key = `${resolved.name}|${resolved.enhanced}`;
            if (option.plugItemHash !== state.plugHash && !seen.has(key)) {
              seen.add(key);
              options.push(resolved);
            }
          }
        }
        sockets.push({
          socketIndex,
          category: categoryName,
          kind,
          current,
          options,
        });
      }
    }
  }

  const stats = Object.values(statData || {})
    .map((s) => ({
      name: manifest.getStatName?.(s.statHash) || String(s.statHash),
      value: s.value,
    }))
    .filter((s) => s.value > 0);

  const state = item.state || 0;
  return {
    itemHash: item.itemHash,
    instanceId: id,
    name: def?.name || `Unknown item (${item.itemHash})`,
    category,
    typeName: def?.itemTypeDisplayName || (category === 'other' ? 'Item' : category),
    rarity: rarityName(def),
    slot: bucketName(slotBucketHash, manifest),
    slotBucketHash,
    location: ref.location,
    characterId: ref.characterId,
    classType: def?.classType,
    element:
      category === 'weapon' && instance?.damageType
        ? DAMAGE_TYPE_NAMES[instance.damageType]
        : undefined,
    power: instance?.primaryStat?.value,
    gearTier: instance?.gearTier || undefined,
    energy:
      instance?.energy && instance.energy.energyCapacity > 0
        ? { used: instance.energy.energyUsed, capacity: instance.energy.energyCapacity }
        : undefined,
    crafted: (state & ItemState.Crafted) !== 0,
    masterworked: (state & ItemState.Masterwork) !== 0,
    adept: Boolean(def?.isAdept),
    locked: (state & ItemState.Locked) !== 0,
    deepsight: (state & ItemState.HighlightedObjective) !== 0,
    sockets,
    stats,
  };
}

// ---------------------------------------------------------------------------
// Filtering
// ---------------------------------------------------------------------------

const normalizePerk = (s: string) => s.trim().toLowerCase();

/** Names of every perk the item has or can select (current + reusable options) */
export function perkNames(item: InventoryItem): string[] {
  const names = new Set<string>();
  for (const col of item.sockets) {
    if (col.kind === 'perk' || col.kind === 'intrinsic') {
      names.add(col.current.name);
      for (const o of col.options) {
        names.add(o.name);
      }
    }
  }
  return [...names];
}

export function filterItems(items: InventoryItem[], filter: InventoryFilter = {}): FilteredItem[] {
  const category = filter.category ?? 'gear';
  const nameQuery = filter.name ? filter.name.toLowerCase() : undefined;
  const wanted = (filter.wantedPerks || []).map(normalizePerk).filter(Boolean);

  const result: FilteredItem[] = [];
  for (const item of items) {
    if (category === 'weapon' && item.category !== 'weapon') {
      continue;
    }
    if (category === 'armor' && item.category !== 'armor') {
      continue;
    }
    if (category === 'gear' && item.category === 'other') {
      continue;
    }
    if (nameQuery && !item.name.toLowerCase().includes(nameQuery)) {
      continue;
    }
    if (filter.slot && item.slotBucketHash !== BUCKETS[filter.slot]) {
      continue;
    }
    if (filter.element && item.element !== DAMAGE_TYPE_NAMES[ELEMENTS[filter.element]]) {
      continue;
    }
    if (filter.rarity && item.rarity.toLowerCase() !== filter.rarity) {
      continue;
    }
    if (filter.classType && item.classType !== CLASS_KEYS[filter.classType]) {
      continue;
    }
    if (filter.crafted !== undefined && item.crafted !== filter.crafted) {
      continue;
    }
    if (filter.adept !== undefined && item.adept !== filter.adept) {
      continue;
    }

    let matchedPerks: string[] = [];
    if (wanted.length > 0) {
      matchedPerks = perkNames(item).filter((p) => wanted.includes(normalizePerk(p)));
      if (matchedPerks.length === 0) {
        continue;
      }
    }
    result.push({ ...item, matchedPerks });
  }

  const locationOrder: Record<ItemLocation, number> = {
    equipped: 0,
    inventory: 1,
    vault: 2,
    vendor: 3,
  };
  const slotIndex = (i: InventoryItem) => {
    const idx = SLOT_ORDER.indexOf(i.slotBucketHash ?? -1);
    return idx === -1 ? 99 : idx;
  };
  result.sort((a, b) => {
    if (wanted.length > 0 && a.matchedPerks.length !== b.matchedPerks.length) {
      return b.matchedPerks.length - a.matchedPerks.length;
    }
    return (
      locationOrder[a.location] - locationOrder[b.location] ||
      (a.characterId || '').localeCompare(b.characterId || '') ||
      slotIndex(a) - slotIndex(b) ||
      a.name.localeCompare(b.name)
    );
  });
  return result;
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

export type DetailLevel = 'summary' | 'perks' | 'full';

export function className(classType: number | undefined): string {
  return CLASS_NAMES[classType ?? -1] || 'Unknown';
}

function plugLabel(p: ResolvedPlug): string {
  return p.enhanced ? `${p.name} (Enhanced)` : p.name;
}

function columnLabel(col: SocketColumn, wanted: Set<string>): string {
  const mark = (p: ResolvedPlug) =>
    wanted.has(normalizePerk(p.name)) ? `**${plugLabel(p)}**` : plugLabel(p);
  const current = mark(col.current);
  if (col.options.length === 0) {
    return current;
  }
  return `${current} [also: ${col.options.map(mark).join(', ')}]`;
}

function flagList(item: InventoryItem): string[] {
  const flags: string[] = [];
  if (item.gearTier) {
    flags.push(`Tier ${item.gearTier}`);
  }
  if (item.adept) {
    flags.push('Adept');
  }
  if (item.crafted) {
    flags.push('Crafted');
  }
  if (item.masterworked) {
    flags.push('Masterworked');
  }
  if (item.deepsight) {
    flags.push('Deepsight');
  }
  if (item.locked) {
    flags.push('Locked');
  }
  return flags;
}

export function formatItemLine(
  item: FilteredItem | InventoryItem,
  detail: DetailLevel,
  wantedPerks: string[] = []
): string {
  const wanted = new Set(wantedPerks.map(normalizePerk));
  const parts = [`${item.typeName}`, item.rarity];
  if (item.element) {
    parts.push(item.element);
  }
  if (item.power) {
    parts.push(`${item.power} Power`);
  }
  if (item.category === 'armor' && item.classType !== undefined && item.classType < 3) {
    parts.push(className(item.classType));
  }
  parts.push(...flagList(item));

  let line = `- **${item.name}** (${parts.join(', ')})`;
  if (item.instanceId) {
    line += ` \`${item.instanceId}\``;
  }
  if ('matchedPerks' in item && item.matchedPerks.length > 0) {
    line += ` - matches ${item.matchedPerks.length}/${wanted.size}: ${item.matchedPerks.join(', ')}`;
  }
  line += '\n';

  if (detail === 'summary') {
    return line;
  }

  const perks = item.sockets.filter((c) => c.kind === 'intrinsic' || c.kind === 'perk');
  if (perks.length > 0) {
    line += `  - Perks: ${perks.map((c) => columnLabel(c, wanted)).join(' | ')}\n`;
  }
  const masterwork = item.sockets.filter((c) => c.kind === 'masterwork');
  if (masterwork.length > 0) {
    line += `  - Masterwork: ${masterwork.map((c) => plugLabel(c.current)).join(', ')}\n`;
  }
  if (detail === 'full') {
    const mods = item.sockets.filter((c) => c.kind === 'mod');
    if (mods.length > 0) {
      line += `  - Mods: ${mods.map((c) => plugLabel(c.current)).join(', ')}\n`;
    }
    const cosmetics = item.sockets.filter((c) => c.kind === 'cosmetic');
    if (cosmetics.length > 0) {
      line += `  - Cosmetics: ${cosmetics.map((c) => c.current.name).join(', ')}\n`;
    }
    if (item.energy) {
      line += `  - Energy: ${item.energy.used}/${item.energy.capacity}\n`;
    }
    if (item.stats.length > 0) {
      line += `  - Stats: ${item.stats.map((s) => `${s.name} ${s.value}`).join(', ')}\n`;
    }
  }
  return line;
}

function locationHeading(item: InventoryItem, characterClasses: Record<string, number>): string {
  if (item.location === 'vault') {
    return 'Vault';
  }
  if (item.location === 'vendor') {
    return 'Vendor';
  }
  const who = item.characterId
    ? `${className(characterClasses[item.characterId])} (${item.characterId})`
    : 'Character';
  return item.location === 'equipped' ? `Equipped - ${who}` : `Inventory - ${who}`;
}

/** Formats a list grouped by location and slot */
export function formatInventory(
  items: Array<FilteredItem | InventoryItem>,
  options: {
    detail: DetailLevel;
    characterClasses?: Record<string, number>;
    wantedPerks?: string[];
  }
): string {
  const characterClasses = options.characterClasses || {};
  let out = '';
  let currentHeading = '';
  let currentSlot = '';
  for (const item of items) {
    const heading = locationHeading(item, characterClasses);
    if (heading !== currentHeading) {
      out += `\n## ${heading}\n`;
      currentHeading = heading;
      currentSlot = '';
    }
    if (item.slot !== currentSlot && !(options.wantedPerks && options.wantedPerks.length > 0)) {
      out += `\n### ${item.slot}\n`;
      currentSlot = item.slot;
    }
    out += formatItemLine(item, options.detail, options.wantedPerks);
  }
  return out;
}

/** DestinyUnlockValueUIStyle values used when rendering objective progress */
export const ValueStyle = {
  Automatic: 0,
  Fraction: 1,
  Checkbox: 2,
  Percentage: 3,
  DateTime: 4,
  FractionFloat: 5,
  Integer: 6,
  TimeDuration: 7,
  Hidden: 8,
  ExplicitPercentage: 12,
} as const;

function formatDuration(totalSeconds: number): string {
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

/**
 * Renders one objective value according to its manifest value style.
 * Returns null for objectives Bungie marks as hidden.
 */
export function formatObjectiveValue(
  o: PlugObjective,
  styles?: { inProgressValueStyle: number; completedValueStyle: number }
): string | null {
  const progress = o.progress ?? 0;
  const total = o.completionValue ?? 0;
  const style =
    o.complete && styles?.completedValueStyle
      ? styles.completedValueStyle
      : (styles?.inProgressValueStyle ?? ValueStyle.Automatic);
  const done = o.complete ? ' (complete)' : '';

  switch (style) {
    case ValueStyle.Hidden:
      return null;
    case ValueStyle.Checkbox:
      return o.complete ? 'complete' : 'not complete';
    case ValueStyle.Percentage:
      return total > 0 ? `${Math.floor((progress / total) * 100)}%` : `${progress}%`;
    case ValueStyle.ExplicitPercentage:
      return `${progress}%`;
    case ValueStyle.DateTime:
      // Unix seconds
      return progress > 0 ? new Date(progress * 1000).toISOString().slice(0, 10) : 'unknown';
    case ValueStyle.TimeDuration:
      return formatDuration(progress);
    case ValueStyle.Integer:
      return progress.toLocaleString('en-US');
    case ValueStyle.Fraction:
    case ValueStyle.FractionFloat:
      return `${progress}/${total}${done}`;
    default:
      return total > 1 ? `${progress}/${total}${done}` : progress.toLocaleString('en-US');
  }
}

/** Plug objectives (kill trackers, crafted weapon level, catalyst progress) for a single item */
export function formatPlugObjectives(
  objectivesPerPlug: Record<string, PlugObjective[]> | undefined,
  manifest: ManifestLookup
): string {
  if (!objectivesPerPlug) {
    return '';
  }
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const [plugHash, objectives] of Object.entries(objectivesPerPlug)) {
    // Some plugs (e.g. the crafted-weapon record) have no name; the objective labels suffice
    const plugName = manifest.getItem(Number(plugHash))?.name;
    for (const o of objectives || []) {
      if (o.visible === false) {
        continue;
      }
      const objective = manifest.getObjective?.(o.objectiveHash);
      const value = formatObjectiveValue(o, objective);
      if (value === null) {
        continue;
      }
      const label = objective?.description
        ? plugName
          ? `${plugName} - ${objective.description}`
          : objective.description
        : plugName || `Plug ${plugHash}`;
      const line = `- ${label}: ${value}`;
      if (!seen.has(line)) {
        seen.add(line);
        lines.push(line);
      }
    }
  }
  return lines.join('\n');
}
