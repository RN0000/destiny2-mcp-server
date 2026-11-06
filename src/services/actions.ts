/**
 * Pure helpers for the account-changing tools: where an item is and how to move it,
 * which plugs a socket accepts (perks, mods, shaders, ornaments, subclass abilities/aspects/
 * fragments), resolving a plug name to a socket, and loadout summaries.
 */
import type { DestinyItemComponent } from '../types/index.js';
import { BUCKETS, type ManifestLookup } from './inventory.js';
import { destinyErrorHint } from '../api/error-codes.js';
import { normalizeName } from './vendors.js';

export const POSTMASTER_BUCKET = 215593132;
export const SUBCLASS_BUCKET = 3284755031;
/** DestinyItemComponent.location */
const LOCATION_VAULT = 2;
const LOCATION_POSTMASTER = 4;
/** Hash of the "empty" loadout plug / instance id of an empty loadout slot */
const EMPTY_LOADOUT_ITEM = '0';

export interface PlugEntry {
  plugItemHash: number;
  canInsert?: boolean;
  enabled?: boolean;
}

export interface SocketState {
  plugHash?: number;
  isEnabled?: boolean;
  isVisible?: boolean;
}

/** GetItem response (components 300, 305, 307, 310) */
export interface ItemDetailResponse {
  /** Owning character; absent for vault items */
  characterId?: string;
  item?: { data?: DestinyItemComponent };
  instance?: { data?: { isEquipped?: boolean; canEquip?: boolean; cannotEquipReason?: number } };
  sockets?: { data?: { sockets: SocketState[] } };
  reusablePlugs?: { data?: { plugs?: Record<string, PlugEntry[]> } };
}

/** Profile plug sets (returned with component 305) */
export interface PlugSetsResponse {
  profilePlugSets?: { data?: { plugs?: Record<string, PlugEntry[]> } };
  characterPlugSets?: { data?: Record<string, { plugs?: Record<string, PlugEntry[]> }> };
}

export class ActionError extends Error {}

// ---------------------------------------------------------------------------
// Location and transfers
// ---------------------------------------------------------------------------

export type Place =
  | { kind: 'vault' }
  | { kind: 'inventory' | 'equipped' | 'postmaster'; characterId: string };

export function itemPlace(res: ItemDetailResponse): Place {
  const item = res.item?.data;
  if (!item) {
    throw new ActionError('Item not found on this account.');
  }
  if (!res.characterId || item.location === LOCATION_VAULT) {
    return { kind: 'vault' };
  }
  if (item.location === LOCATION_POSTMASTER || item.bucketHash === POSTMASTER_BUCKET) {
    return { kind: 'postmaster', characterId: res.characterId };
  }
  if (res.instance?.data?.isEquipped) {
    return { kind: 'equipped', characterId: res.characterId };
  }
  return { kind: 'inventory', characterId: res.characterId };
}

export function describePlace(place: Place, label: (characterId: string) => string): string {
  switch (place.kind) {
    case 'vault':
      return 'vault';
    case 'postmaster':
      return `${label(place.characterId)} postmaster`;
    case 'equipped':
      return `equipped on ${label(place.characterId)}`;
    default:
      return `${label(place.characterId)} inventory`;
  }
}

/** One TransferItem call: to the vault from `characterId`, or from the vault to `characterId` */
export interface TransferStep {
  transferToVault: boolean;
  characterId: string;
}

/**
 * Transfers needed to get an item to the vault or a character. Character to character goes
 * through the vault (two calls), like in game.
 */
export function planTransfer(place: Place, target: 'vault' | string): TransferStep[] {
  if (place.kind === 'equipped') {
    throw new ActionError(
      'The item is equipped. Equip something else in that slot first (equip_items), then move it.'
    );
  }
  if (place.kind === 'postmaster') {
    throw new ActionError('The item is in the postmaster. Use pull_from_postmaster first.');
  }
  if (target === 'vault') {
    return place.kind === 'vault'
      ? []
      : [{ transferToVault: true, characterId: place.characterId }];
  }
  if (place.kind === 'vault') {
    return [{ transferToVault: false, characterId: target }];
  }
  if (place.characterId === target) {
    return [];
  }
  return [
    { transferToVault: true, characterId: place.characterId },
    { transferToVault: false, characterId: target },
  ];
}

// ---------------------------------------------------------------------------
// Sockets and plugs
// ---------------------------------------------------------------------------

export interface PlugOption {
  hash: number;
  name: string;
  typeName: string;
}

export interface SocketView {
  index: number;
  category: string;
  current?: PlugOption;
  enabled: boolean;
  /** Plugs that can be inserted right now (unlocked, allowed) */
  options: PlugOption[];
}

function plugOption(hash: number, manifest: ManifestLookup): PlugOption | undefined {
  const def = manifest.getItem(hash);
  if (!def?.name) {
    return undefined;
  }
  return { hash, name: def.name, typeName: def.itemTypeDisplayName || '' };
}

/**
 * Every visible socket of an item with its current plug and the plugs it accepts, from the
 * item's reusable plugs (weapon perk columns) and the unlocked plug sets (mods, shaders,
 * ornaments, aspects, fragments...).
 */
export function buildSocketViews(
  itemHash: number,
  res: ItemDetailResponse,
  plugSets: Array<Record<string, PlugEntry[]> | undefined>,
  manifest: ManifestLookup
): SocketView[] {
  const def = manifest.getItem(itemHash);
  const sockets = res.sockets?.data?.sockets || [];
  const reusable = res.reusablePlugs?.data?.plugs || {};
  const categoryOf = new Map<number, string>();
  for (const [categoryHash, indexes] of def?.socketCategories || []) {
    const name = manifest.getSocketCategoryName?.(categoryHash) || 'Other';
    indexes.forEach((i) => categoryOf.set(i, name));
  }

  const views: SocketView[] = [];
  sockets.forEach((socket, index) => {
    if (socket.isVisible === false) {
      return;
    }
    const entries: PlugEntry[] = [...(reusable[String(index)] || [])];
    const setHash = def?.socketPlugSets?.[index];
    if (setHash) {
      for (const set of plugSets) {
        entries.push(...(set?.[String(setHash)] || []));
      }
    }
    const seen = new Set<number>();
    const options: PlugOption[] = [];
    for (const e of entries) {
      if (e.canInsert === false || e.enabled === false || seen.has(e.plugItemHash)) {
        continue;
      }
      seen.add(e.plugItemHash);
      const option = plugOption(e.plugItemHash, manifest);
      if (option) {
        options.push(option);
      }
    }
    const current = socket.plugHash ? plugOption(socket.plugHash, manifest) : undefined;
    if (!current && options.length === 0) {
      return;
    }
    views.push({
      index,
      category: categoryOf.get(index) || 'Other',
      current,
      enabled: socket.isEnabled !== false,
      options,
    });
  });
  return views;
}

const isEmptyPlug = (p?: PlugOption) => !p || /^empty\b|^default\b/i.test(p.name);

export interface PlugChoice {
  socket: SocketView;
  plug: PlugOption;
  /** Already in that socket: nothing to do */
  alreadyInserted: boolean;
}

/**
 * Find the socket and plug for a request like "Whisper of Chains" or a plug hash.
 * Without socketIndex: if the plug fits several sockets (two aspect slots, several fragment
 * slots), an empty enabled slot is used; otherwise the caller must pick one.
 */
export function choosePlug(views: SocketView[], plug: string, socketIndex?: number): PlugChoice {
  const query = normalizeName(plug);
  const byHash = /^\d+$/.test(plug.trim()) ? Number(plug.trim()) : undefined;
  const scope = socketIndex === undefined ? views : views.filter((v) => v.index === socketIndex);
  if (socketIndex !== undefined && scope.length === 0) {
    throw new ActionError(`Socket ${socketIndex} doesn't exist or has no swappable plugs.`);
  }

  const matchIn = (v: SocketView, exact: boolean) =>
    v.options.find((o) =>
      byHash !== undefined
        ? o.hash === byHash
        : exact
          ? normalizeName(o.name) === query
          : normalizeName(o.name).includes(query)
    );
  let candidates = scope
    .map((v) => ({ socket: v, plug: matchIn(v, true) }))
    .filter((c): c is { socket: SocketView; plug: PlugOption } => c.plug !== undefined);
  if (candidates.length === 0 && byHash === undefined) {
    // Partial name: must point at exactly one plug across all candidate sockets
    const names = new Set(
      scope.flatMap((v) =>
        v.options.filter((o) => normalizeName(o.name).includes(query)).map((o) => o.name)
      )
    );
    if (names.size > 1) {
      throw new ActionError(
        `"${plug}" matches several plugs: ${[...names].slice(0, 10).join(', ')}. Use the full name.`
      );
    }
    candidates = scope
      .map((v) => ({ socket: v, plug: matchIn(v, false) }))
      .filter((c): c is { socket: SocketView; plug: PlugOption } => c.plug !== undefined);
  }
  if (candidates.length === 0) {
    throw new ActionError(
      socketIndex === undefined
        ? `No socket on this item accepts "${plug}" (not unlocked, or not a free swap). Check get_item_sockets.`
        : `Socket ${socketIndex} doesn't accept "${plug}". Check get_item_sockets for its options.`
    );
  }

  const already = candidates.find((c) => c.socket.current?.hash === c.plug.hash);
  if (already) {
    return { ...already, alreadyInserted: true };
  }
  if (candidates.length === 1) {
    return { ...candidates[0], alreadyInserted: false };
  }
  const empty = candidates.find((c) => c.socket.enabled && isEmptyPlug(c.socket.current));
  if (empty) {
    return { ...empty, alreadyInserted: false };
  }
  throw new ActionError(
    `"${candidates[0].plug.name}" fits sockets ${candidates.map((c) => `${c.socket.index} (now: ${c.socket.current?.name || 'empty'})`).join(', ')}. Pass socketIndex to choose which one to replace.`
  );
}

export function formatSocketViews(
  title: string,
  views: SocketView[],
  options: { maxOptions: number; socketIndex?: number; filter?: string }
): string {
  let out = `# ${title}\n`;
  const filter = options.filter ? normalizeName(options.filter) : undefined;
  // Group by category in order of first appearance (subclass sockets interleave categories)
  const groups = new Map<string, SocketView[]>();
  for (const v of views) {
    if (options.socketIndex === undefined || v.index === options.socketIndex) {
      groups.set(v.category, [...(groups.get(v.category) || []), v]);
    }
  }
  for (const [category, members] of groups) {
    out += `\n## ${titleCase(category)}\n`;
    out += members.map((v) => socketLines(v, filter, options.maxOptions)).join('');
  }
  return out;
}

/** Bungie's subclass category names are all caps ("ASPECTS") */
export function titleCase(name: string): string {
  return name === name.toUpperCase()
    ? name.toLowerCase().replace(/\b\p{L}/gu, (c) => c.toUpperCase())
    : name;
}

function socketLines(v: SocketView, filter: string | undefined, maxOptions: number): string {
  let out = '';
  const current = v.current ? v.current.name : 'empty';
  out += `- **Socket ${v.index}:** ${current}${v.enabled ? '' : ' (disabled)'}\n`;
  let opts = v.options.filter((o) => o.hash !== v.current?.hash);
  if (filter) {
    opts = opts.filter((o) => normalizeName(o.name).includes(filter));
  }
  if (opts.length > 0) {
    const shown = opts.slice(0, maxOptions).map((o) => o.name);
    const more = opts.length > shown.length ? ` … +${opts.length - shown.length} more` : '';
    out += `  - Options: ${shown.join(', ')}${more}\n`;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Loadouts
// ---------------------------------------------------------------------------

export interface LoadoutComponent {
  nameHash?: number;
  colorHash?: number;
  iconHash?: number;
  items?: Array<{ itemInstanceId: string; plugItemHashes?: number[] }>;
}

export interface LoadoutLookup extends ManifestLookup {
  getLoadoutName?(hash: number): string | undefined;
}

export interface LoadoutSummary {
  index: number;
  name: string;
  empty: boolean;
  items: string[];
}

export function summarizeLoadouts(
  loadouts: LoadoutComponent[],
  itemHashOf: (instanceId: string) => number | undefined,
  manifest: LoadoutLookup
): LoadoutSummary[] {
  return loadouts.map((l, index) => {
    const items = (l.items || [])
      .filter((i) => i.itemInstanceId && i.itemInstanceId !== EMPTY_LOADOUT_ITEM)
      .map((i) => {
        const hash = itemHashOf(i.itemInstanceId);
        return (hash && manifest.getItem(hash)?.name) || `item ${i.itemInstanceId} (not found)`;
      });
    return {
      index,
      name: (l.nameHash && manifest.getLoadoutName?.(l.nameHash)) || `Loadout ${index + 1}`,
      empty: items.length === 0,
      items,
    };
  });
}

export function formatLoadouts(characterLabel: string, loadouts: LoadoutSummary[]): string {
  let out = `# In-game loadouts for your ${characterLabel}\n\n`;
  if (loadouts.length === 0) {
    return out + '_No loadout slots returned._\n';
  }
  for (const l of loadouts) {
    out += l.empty
      ? `- **${l.index}:** _empty slot_\n`
      : `- **${l.index}: ${l.name}** - ${l.items.join(', ')}\n`;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Equip results
// ---------------------------------------------------------------------------

/** Per-item result of EquipItems (a PlatformErrorCode; 1 = success) */
export function equipStatusText(code: number): string {
  if (code === 1) {
    return 'equipped';
  }
  const hint = destinyErrorHint(code);
  return hint
    ? `failed: ${hint} (Bungie error code ${code})`
    : `failed (Bungie error code ${code})`;
}

// ---------------------------------------------------------------------------
// Pre-checks (catch Bungie's refusals before sending anything)
// ---------------------------------------------------------------------------

/** Unequipped items a character can hold per weapon/armor slot */
export const GEAR_SLOT_CAPACITY = 9;
const GEAR_SLOTS = new Set<number>(Object.values(BUCKETS));
const TIER_EXOTIC = 6;
const ITEM_TYPE_ARMOR = 2;
const ITEM_TYPE_WEAPON = 3;

/**
 * Error text if moving an item of `bucketHash` onto a character would overflow that slot
 * (Bungie answers DestinyNoRoomInDestination). `incoming` counts items already moved there
 * earlier in the same request.
 */
export function slotFullMessage(
  bucketHash: number | undefined,
  inventory: DestinyItemComponent[],
  slotName: string,
  characterLabel: string,
  incoming = 0
): string | null {
  if (!bucketHash || !GEAR_SLOTS.has(bucketHash)) {
    return null;
  }
  const held = inventory.filter((i) => i.bucketHash === bucketHash).length + incoming;
  return held >= GEAR_SLOT_CAPACITY
    ? `${slotName} on your ${characterLabel} is full (${held}/${GEAR_SLOT_CAPACITY} unequipped). Move one of those items to the vault first (transfer_item).`
    : null;
}

export interface EquipRequest {
  instanceId: string;
  itemHash: number;
}

function slotOf(itemHash: number, manifest: ManifestLookup): number | undefined {
  return manifest.getItem(itemHash)?.bucketTypeHash;
}

function exoticKind(itemHash: number, manifest: ManifestLookup): 'weapon' | 'armor' | null {
  const def = manifest.getItem(itemHash);
  if (def?.tierType !== TIER_EXOTIC) {
    return null;
  }
  return def.itemType === ITEM_TYPE_WEAPON
    ? 'weapon'
    : def.itemType === ITEM_TYPE_ARMOR
      ? 'armor'
      : null;
}

/**
 * Error text if equipping `requested` would leave two exotic weapons or two exotic armor
 * pieces equipped (Bungie answers DestinyItemUniqueEquipRestricted, 1641).
 */
export function exoticConflictMessage(
  equipped: Array<{ itemHash: number; bucketHash: number }>,
  requested: EquipRequest[],
  manifest: ManifestLookup,
  slotName: (bucketHash: number) => string
): string | null {
  const finalBySlot = new Map<number, { itemHash: number; requested: boolean }>();
  for (const e of equipped) {
    finalBySlot.set(e.bucketHash, { itemHash: e.itemHash, requested: false });
  }
  for (const r of requested) {
    const slot = slotOf(r.itemHash, manifest);
    if (slot) {
      finalBySlot.set(slot, { itemHash: r.itemHash, requested: true });
    }
  }
  for (const kind of ['weapon', 'armor'] as const) {
    // Requested items first, so the message names what you asked for before what's equipped
    const exotics = [...finalBySlot.entries()]
      .filter(([, v]) => exoticKind(v.itemHash, manifest) === kind)
      .sort((a, b) => Number(b[1].requested) - Number(a[1].requested));
    if (exotics.length > 1) {
      const name = (h: number) => manifest.getItem(h)?.name || `item ${h}`;
      const kept = exotics.filter(([, v]) => !v.requested);
      const fix =
        kept.length > 0
          ? `Also equip a non-exotic ${kept.map(([slot]) => slotName(slot)).join(' / ')} in the same equip_items call (it replaces ${kept.map(([, v]) => name(v.itemHash)).join(', ')}), or pick a different exotic.`
          : 'Pick only one of them.';
      return `${exotics.map(([, v]) => name(v.itemHash)).join(' and ')} are both exotic ${kind === 'weapon' ? 'weapons' : 'armor'}; only one can be equipped at a time. ${fix}`;
    }
  }
  return null;
}

/**
 * Bungie applies EquipItems in order, so equip non-exotics first: a legendary replacing the
 * current exotic must land before the new exotic goes on.
 */
export function orderForEquip<T extends EquipRequest>(
  requested: T[],
  manifest: ManifestLookup
): T[] {
  return [...requested].sort(
    (a, b) =>
      Number(exoticKind(a.itemHash, manifest) !== null) -
      Number(exoticKind(b.itemHash, manifest) !== null)
  );
}
