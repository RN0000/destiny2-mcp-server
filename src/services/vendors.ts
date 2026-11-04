/**
 * Vendor helpers: summarize the all-vendors response, resolve one vendor's sale items
 * (with actual rolls from its item components), and format compact text.
 *
 * Bungie only returns item components (sockets/perks/stats) from the single-vendor
 * endpoint; the all-vendors endpoint is used for the overview and to pick candidates.
 */
import type { DestinyItemComponent } from '../types/index.js';
import type { CachedVendor } from './manifest-cache.js';
import {
  resolveItem,
  formatItemLine,
  type DetailLevel,
  type FilteredItem,
  type InventoryItem,
  type ItemComponentSets,
  type ManifestLookup,
} from './inventory.js';

export interface VendorLookup extends ManifestLookup {
  getVendor?(hash: number): CachedVendor | undefined;
}

export interface VendorComponent {
  vendorHash: number;
  enabled?: boolean;
  canPurchase?: boolean;
  nextRefreshDate?: string;
  progression?: { level?: number; levelCap?: number };
}

export interface VendorSaleItem {
  vendorItemIndex: number;
  itemHash: number;
  quantity?: number;
  saleStatus?: number;
  costs?: Array<{ itemHash: number; quantity: number }>;
}

export interface VendorCategories {
  categories: Array<{ displayCategoryIndex: number; itemIndexes: number[] }>;
}

/** GET .../Character/{id}/Vendors/ */
export interface VendorsResponse {
  /** The vendors the game itself lists (Director), in display order */
  vendorGroups?: { data?: { groups: Array<{ vendorGroupHash: number; vendorHashes: number[] }> } };
  vendors?: { data?: Record<string, VendorComponent> };
  categories?: { data?: Record<string, VendorCategories> };
  sales?: { data?: Record<string, { saleItems: Record<string, VendorSaleItem> }> };
}

/** GET .../Character/{id}/Vendors/{vendorHash}/ */
export interface VendorResponse {
  vendor?: { data?: VendorComponent };
  categories?: { data?: VendorCategories };
  sales?: { data?: Record<string, VendorSaleItem> };
  /** Keyed by vendorItemIndex (as string) */
  itemComponents?: ItemComponentSets;
}

export interface VendorOverview {
  vendorHash: number;
  name: string;
  subtitle: string;
  saleCount: number;
  gearCount: number;
  canPurchase: boolean;
  nextRefreshDate?: string;
  /** True for vendors the game lists itself (not sub-screens like ability or focusing menus) */
  listed: boolean;
  /** For sub-screens: the listed vendor whose entry opens it (e.g. "Commander Zavala") */
  parentName?: string;
}

/** "Commander Zavala › Weekly: Vanguard Arms Rewards" for sub-screens, else the vendor name */
export function vendorDisplayName(v: VendorOverview): string {
  return v.parentName ? `${v.parentName} › ${v.name}` : v.name;
}

export interface VendorItem extends FilteredItem {
  vendorItemIndex: number;
  saleCategory: string;
  costs: string;
  unavailable: string[];
}

/** VendorItemStatus bit flags -> short reason */
const SALE_STATUS: Array<[number, string]> = [
  [1, 'no inventory space'],
  [2, 'not enough currency'],
  [4, 'rank too low'],
  [8, 'locked'],
  [16, 'sold out'],
  [32, 'outside purchase window'],
  [64, 'not available'],
  [128, 'already owned (unique)'],
  [256, 'unknown error'],
  [512, 'already selling'],
  [1024, 'unsellable'],
  [2048, 'selling inhibited'],
  [4096, 'already owned'],
  [8192, 'display only'],
];

export function saleStatusReasons(status: number | undefined): string[] {
  if (!status) {
    return [];
  }
  return SALE_STATUS.filter(([bit]) => (status & bit) !== 0).map(([, reason]) => reason);
}

/** Lowercase and strip accents so "xur" matches "Xûr" */
export function normalizeName(s: string): string {
  return s
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .trim();
}

function isGear(hash: number, manifest: ManifestLookup): boolean {
  const t = manifest.getItem(hash)?.itemType;
  return t === 2 || t === 3;
}

/**
 * One entry per named vendor that is currently selling something.
 * Vendors from vendorGroups (the game's own list) come first in game order and are marked
 * `listed`; the rest (sub-screens Bungie models as vendors) follow alphabetically.
 */
export function summarizeVendors(res: VendorsResponse, manifest: VendorLookup): VendorOverview[] {
  const order = new Map<number, number>();
  for (const group of res.vendorGroups?.data?.groups || []) {
    for (const hash of group.vendorHashes) {
      if (!order.has(hash)) {
        order.set(hash, order.size);
      }
    }
  }
  const out: VendorOverview[] = [];
  for (const [hash, v] of Object.entries(res.vendors?.data || {})) {
    const def = manifest.getVendor?.(Number(hash));
    const saleItems = Object.values(res.sales?.data?.[hash]?.saleItems || {});
    if (!def?.name || v.enabled === false || saleItems.length === 0) {
      continue;
    }
    out.push({
      vendorHash: Number(hash),
      name: def.name,
      subtitle: def.subtitle,
      saleCount: saleItems.length,
      gearCount: saleItems.filter((s) => isGear(s.itemHash, manifest)).length,
      canPurchase: v.canPurchase !== false,
      nextRefreshDate: v.nextRefreshDate,
      // Without group data, treat everything as listed rather than hiding it all
      listed: order.size === 0 || order.has(Number(hash)),
    });
  }

  // Sub-screens are opened by sale entries of other vendors (item preview.previewVendorHash).
  // Listed vendors claim children first; sub-screens can open further sub-screens.
  const byHash = new Map(out.map((v) => [v.vendorHash, v]));
  const parents = [...out.filter((v) => v.listed), ...out.filter((v) => !v.listed)];
  for (const parent of parents) {
    for (const sale of Object.values(res.sales?.data?.[parent.vendorHash]?.saleItems || {})) {
      const child = byHash.get(manifest.getItem(sale.itemHash)?.previewVendorHash ?? -1);
      if (child && !child.listed && !child.parentName && child !== parent) {
        child.parentName = parent.name;
      }
    }
  }

  const rank = (v: VendorOverview) => order.get(v.vendorHash) ?? Number.MAX_SAFE_INTEGER;
  return out.sort(
    (a, b) => rank(a) - rank(b) || vendorDisplayName(a).localeCompare(vendorDisplayName(b))
  );
}

/**
 * Vendors whose name, subtitle or parent vendor contains the query (accent-insensitive).
 * Without includeSubVendors, listed vendors are preferred and sub-screens are only used
 * when no listed vendor matches; `skipped` reports sub-screens that were left out.
 */
export function matchVendors(
  vendors: VendorOverview[],
  query: string,
  includeSubVendors = false
): { matches: VendorOverview[]; skipped: VendorOverview[] } {
  const q = normalizeName(query);
  const all = vendors.filter(
    (v) =>
      normalizeName(v.name).includes(q) ||
      normalizeName(v.subtitle).includes(q) ||
      (v.parentName !== undefined && normalizeName(v.parentName).includes(q))
  );
  const listed = all.filter((v) => v.listed);
  if (includeSubVendors || listed.length === 0) {
    return { matches: all, skipped: [] };
  }
  return { matches: listed, skipped: all.filter((v) => !v.listed) };
}

function formatCosts(costs: VendorSaleItem['costs'], manifest: ManifestLookup): string {
  return (costs || [])
    .map(
      (c) =>
        `${c.quantity.toLocaleString('en-US')} ${manifest.getItem(c.itemHash)?.name || `item ${c.itemHash}`}`
    )
    .join(' + ');
}

/** Resolves a single vendor's sale items, joining item components by vendorItemIndex */
export function resolveVendorItems(
  vendorHash: number,
  res: VendorResponse,
  manifest: VendorLookup
): VendorItem[] {
  const def = manifest.getVendor?.(vendorHash);
  const categoryOf = new Map<number, string>();
  for (const c of res.categories?.data?.categories || []) {
    const name = def?.categories?.[c.displayCategoryIndex] || '';
    for (const index of c.itemIndexes) {
      categoryOf.set(index, name);
    }
  }

  const items: VendorItem[] = [];
  for (const sale of Object.values(res.sales?.data || {})) {
    const key = String(sale.vendorItemIndex);
    const component: DestinyItemComponent = {
      itemHash: sale.itemHash,
      itemInstanceId: key, // vendor item components are keyed by vendorItemIndex
      quantity: sale.quantity ?? 1,
      bindStatus: 0,
      location: 0,
      bucketHash: 0,
      transferStatus: 0,
      lockable: false,
      state: 0,
      dismantlePermission: 0,
      isWrapper: false,
    };
    const resolved: InventoryItem = resolveItem(
      { item: component, location: 'vendor' },
      res.itemComponents,
      manifest
    );
    items.push({
      ...resolved,
      instanceId: undefined, // not a real instance ID; avoid suggesting get_item_instance
      matchedPerks: [],
      vendorItemIndex: sale.vendorItemIndex,
      saleCategory: categoryOf.get(sale.vendorItemIndex) || '',
      costs: formatCosts(sale.costs, manifest),
      unavailable: saleStatusReasons(sale.saleStatus),
    });
  }
  return items.sort(
    (a, b) => a.saleCategory.localeCompare(b.saleCategory) || a.vendorItemIndex - b.vendorItemIndex
  );
}

export function formatRefresh(date: string | undefined): string {
  if (!date || date.startsWith('9999')) {
    return '';
  }
  return ` - refreshes ${date.replace('T', ' ').replace(/:\d\d(\.\d+)?Z$/, ' UTC')}`;
}

export function formatVendorOverview(vendors: VendorOverview[]): string {
  return vendors
    .map(
      (v) =>
        `- **${vendorDisplayName(v)}**${v.subtitle ? ` (${v.subtitle})` : ''}: ${v.saleCount} item(s)` +
        `${v.gearCount ? `, ${v.gearCount} weapon/armor` : ''}${formatRefresh(v.nextRefreshDate)}`
    )
    .join('\n');
}

/** Formats one vendor's (already filtered) items grouped by sale category */
export function formatVendorItems(
  vendor: VendorOverview,
  items: VendorItem[],
  detail: DetailLevel,
  wantedPerks: string[] = []
): string {
  let out = `\n## ${vendorDisplayName(vendor)}${vendor.subtitle ? ` (${vendor.subtitle})` : ''}${formatRefresh(vendor.nextRefreshDate)}\n`;
  let currentCategory: string | null = null;
  for (const item of items) {
    if (item.saleCategory !== currentCategory && wantedPerks.length === 0) {
      out += `\n### ${item.saleCategory || 'Other'}\n`;
      currentCategory = item.saleCategory;
    }
    const lines = formatItemLine(item, detail, wantedPerks).split('\n');
    const extra: string[] = [];
    if (item.costs) {
      extra.push(`costs ${item.costs}`);
    }
    if (item.unavailable.length > 0) {
      extra.push(`can't buy: ${item.unavailable.join(', ')}`);
    }
    if (extra.length > 0) {
      lines[0] += ` - ${extra.join('; ')}`;
    }
    out += lines.join('\n');
  }
  return out;
}
