/**
 * Collections (component 800): account-wide collectibles (profileCollectibles) plus
 * class-specific ones per character (characterCollectibles), arranged in the game's
 * presentation-node tree (Exotic > Weapons, Armor > Warlock > Endgame, Flair > Shaders, ...).
 */
import type { CachedCollectible, CachedPresentationNode } from './manifest-cache.js';
import { rarityName, type ManifestLookup } from './inventory.js';
import { normalizeName } from './vendors.js';

export interface CollectionsLookup extends ManifestLookup {
  getCollectible?(hash: number): CachedCollectible | undefined;
  getPresentationNode?(hash: number): CachedPresentationNode | undefined;
}

/** DestinyCollectibleState bits */
export const CollectibleState = {
  NotAcquired: 1,
  Obscured: 2,
  Invisible: 4,
} as const;

type StateMap = Record<string, { state: number }>;

export interface CollectiblesResponse {
  profileCollectibles?: {
    data?: {
      collectibles?: StateMap;
      collectionCategoriesRootNodeHash?: number;
      recentCollectibleHashes?: number[];
    };
  };
  characterCollectibles?: { data?: Record<string, { collectibles?: StateMap }> };
}

export interface CollectionEntry {
  collectibleHash: number;
  name: string;
  /** Source text without the "Source: " prefix */
  source: string;
  itemHash?: number;
  typeName: string;
  rarity: string;
  acquired: boolean;
  /** Shown as "Classified" in game */
  obscured: boolean;
}

export interface CollectionCategory {
  hash: number;
  name: string;
  /** Names from the top category down to this one (root excluded) */
  path: string[];
  parent?: number;
  children: number[];
  /** Visible entries directly in this category */
  entries: CollectionEntry[];
  /** Unique visible entries in this category and below */
  total: number;
  acquired: number;
}

export interface CollectionTree {
  root: number;
  categories: Map<number, CollectionCategory>;
  /** Top-level category hashes (Exotic, Weapons, Armor, ...) */
  top: number[];
  /** Unique visible entries across the whole tree */
  total: number;
  acquired: number;
  recent: CollectionEntry[];
}

/**
 * State of a collectible: account-wide if present, otherwise per character. Without a
 * characterId, a character-scoped entry counts as acquired if any character has it.
 */
function resolveState(
  hash: string,
  profile: StateMap,
  characters: StateMap[],
  selected?: StateMap
): number | undefined {
  if (profile[hash]) {
    return profile[hash].state;
  }
  if (selected) {
    return selected[hash]?.state;
  }
  let fallback: number | undefined;
  for (const c of characters) {
    const s = c[hash]?.state;
    if (s === undefined) {
      continue;
    }
    if ((s & CollectibleState.NotAcquired) === 0) {
      return s;
    }
    fallback ??= s;
  }
  return fallback;
}

function stripSource(source: string): string {
  return source.replace(/^\s*source:\s*/i, '').trim();
}

export function buildCollections(
  res: CollectiblesResponse,
  manifest: CollectionsLookup,
  characterId?: string
): CollectionTree | null {
  const pc = res.profileCollectibles?.data;
  const root = pc?.collectionCategoriesRootNodeHash;
  if (!pc || !root || !manifest.getPresentationNode?.(root)) {
    return null;
  }
  const profile = pc.collectibles || {};
  const charData = res.characterCollectibles?.data || {};
  const characters = Object.values(charData).map((c) => c.collectibles || {});
  const selected = characterId ? charData[characterId]?.collectibles || {} : undefined;

  const entryCache = new Map<number, CollectionEntry | null>();
  const entryFor = (hash: number): CollectionEntry | null => {
    if (entryCache.has(hash)) {
      return entryCache.get(hash)!;
    }
    const def = manifest.getCollectible?.(hash);
    const state = resolveState(String(hash), profile, characters, selected);
    let entry: CollectionEntry | null = null;
    if (def && state !== undefined && (state & CollectibleState.Invisible) === 0) {
      const item = def.itemHash ? manifest.getItem(def.itemHash) : undefined;
      entry = {
        collectibleHash: hash,
        name: def.name,
        source: stripSource(def.source),
        itemHash: def.itemHash,
        typeName: item?.itemTypeDisplayName || '',
        rarity: item ? rarityName(item) : '',
        acquired: (state & CollectibleState.NotAcquired) === 0,
        obscured: (state & CollectibleState.Obscured) !== 0,
      };
    }
    entryCache.set(hash, entry);
    return entry;
  };

  const categories = new Map<number, CollectionCategory>();
  // Returns the unique entry hashes below a node (for de-duplicated counts),
  // or null for a node already placed elsewhere in the tree (or a cycle)
  const walk = (hash: number, path: string[], parent?: number): Set<number> | null => {
    if (categories.has(hash)) {
      return null;
    }
    const node = manifest.getPresentationNode?.(hash);
    const unique = new Set<number>();
    if (!node) {
      return unique;
    }
    const category: CollectionCategory = {
      hash,
      name: node.name,
      path,
      parent,
      children: [],
      entries: [],
      total: 0,
      acquired: 0,
    };
    categories.set(hash, category);
    for (const c of node.collectibles) {
      const entry = entryFor(c);
      if (entry) {
        category.entries.push(entry);
        unique.add(c);
      }
    }
    for (const child of node.nodes) {
      const childName = manifest.getPresentationNode?.(child)?.name || '';
      const below = walk(child, hash === root ? [childName] : [...path, childName], hash);
      if (below === null) {
        continue;
      }
      if (below.size > 0) {
        category.children.push(child);
        below.forEach((h) => unique.add(h));
      } else {
        categories.delete(child);
      }
    }
    category.total = unique.size;
    category.acquired = [...unique].filter((h) => entryFor(h)?.acquired).length;
    return unique;
  };

  walk(root, []);
  const rootCategory = categories.get(root)!;
  categories.delete(root);

  const recent = (pc.recentCollectibleHashes || [])
    .map((h) => entryFor(h))
    .filter((e): e is CollectionEntry => e !== null);

  return {
    root,
    categories,
    top: rootCategory.children,
    total: rootCategory.total,
    acquired: rootCategory.acquired,
    recent,
  };
}

// ---------------------------------------------------------------------------
// Filtering
// ---------------------------------------------------------------------------

export type CollectionStatus = 'all' | 'acquired' | 'missing';

export interface CollectionFilter {
  category?: string;
  name?: string;
  source?: string;
  itemType?: string;
  rarity?: string;
  status?: CollectionStatus;
}

function isAncestor(tree: CollectionTree, ancestor: number, hash: number): boolean {
  let parent = tree.categories.get(hash)?.parent;
  while (parent !== undefined) {
    if (parent === ancestor) {
      return true;
    }
    parent = tree.categories.get(parent)?.parent;
  }
  return false;
}

/**
 * Categories matching a path query: "Exotic Weapons", "Exotic > Weapons", "Armor › Warlock",
 * or just "Shaders". Exact trailing-path matches win; otherwise every word must appear in the
 * path. Matches nested inside another match are dropped.
 */
export function matchCategories(tree: CollectionTree, query: string): CollectionCategory[] {
  const full = query
    .split(/\s*(?:>|›|»|\/|\\)\s*/)
    .map(normalizeName)
    .filter(Boolean)
    .join(' ');
  if (!full) {
    return [];
  }
  const all = [...tree.categories.values()];
  const paths = all.map((c) => c.path.map(normalizeName));
  let matches = all.filter((_, i) => paths[i].some((_, k) => paths[i].slice(k).join(' ') === full));
  if (matches.length === 0) {
    const words = full.split(/\s+/);
    matches = all.filter((_, i) => {
      const joined = paths[i].join(' ');
      return words.every((w) => joined.includes(w));
    });
  }
  return matches.filter((c) => !matches.some((m) => m !== c && isAncestor(tree, m.hash, c.hash)));
}

export interface CollectionGroup {
  category: CollectionCategory;
  entries: CollectionEntry[];
}

function entryMatches(entry: CollectionEntry, filter: CollectionFilter): boolean {
  if (filter.status === 'acquired' && !entry.acquired) {
    return false;
  }
  if (filter.status === 'missing' && entry.acquired) {
    return false;
  }
  if (filter.name && !normalizeName(entry.name).includes(normalizeName(filter.name))) {
    return false;
  }
  if (filter.source && !normalizeName(entry.source).includes(normalizeName(filter.source))) {
    return false;
  }
  if (filter.itemType && !normalizeName(entry.typeName).includes(normalizeName(filter.itemType))) {
    return false;
  }
  if (filter.rarity && normalizeName(entry.rarity) !== normalizeName(filter.rarity)) {
    return false;
  }
  return true;
}

/**
 * Entries under the given categories (default: whole tree) that pass the filter, grouped by
 * the category they sit in, in game order. An entry listed in several categories (e.g. an
 * exotic under both Exotic and Weapons) appears once, in the first one.
 */
export function filterCollections(
  tree: CollectionTree,
  filter: CollectionFilter,
  scope?: CollectionCategory[]
): CollectionGroup[] {
  const groups: CollectionGroup[] = [];
  const seen = new Set<number>();
  const visit = (hash: number) => {
    const category = tree.categories.get(hash);
    if (!category) {
      return;
    }
    const entries = category.entries.filter(
      (e) => !seen.has(e.collectibleHash) && entryMatches(e, filter)
    );
    entries.forEach((e) => seen.add(e.collectibleHash));
    if (entries.length > 0) {
      groups.push({ category, entries });
    }
    category.children.forEach(visit);
  };
  (scope ? scope.map((c) => c.hash) : tree.top).forEach(visit);
  return groups;
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

const count = (c: { acquired: number; total: number }) => `${c.acquired}/${c.total}`;

export function categoryLabel(category: CollectionCategory): string {
  return category.path.join(' › ');
}

/**
 * One compact line per entry. `withItemHash` tells same-named entries apart (e.g. the original
 * and reissued release of a raid weapon are separate collection entries).
 */
export function formatEntryLine(entry: CollectionEntry, withItemHash = false): string {
  const kind = [entry.rarity, entry.typeName].filter(Boolean).join(' ');
  let line = `- [${entry.acquired ? 'x' : ' '}] ${entry.name}`;
  if (kind) {
    line += ` (${kind})`;
  }
  if (entry.obscured) {
    line += ' (classified)';
  }
  if (entry.source) {
    line += ` · ${entry.source.replace(/\s*\n+\s*/g, ' ')}`;
  }
  if (withItemHash && entry.itemHash) {
    line += ` · item ${entry.itemHash}`;
  }
  return line;
}

/** Category tree with acquired/total, `depth` levels deep below the given categories */
export function formatCategoryTree(
  tree: CollectionTree,
  hashes: number[],
  depth: number,
  indent = ''
): string {
  let out = '';
  for (const hash of hashes) {
    const c = tree.categories.get(hash);
    if (!c) {
      continue;
    }
    out += `${indent}- ${c.name}: ${count(c)}\n`;
    if (depth > 1) {
      out += formatCategoryTree(tree, c.children, depth - 1, `${indent}  `);
    }
  }
  return out;
}

export function formatCollectionsOverview(tree: CollectionTree, label: string): string {
  let out = `# Collections (${label})\n\n`;
  out += `**Acquired:** ${count(tree)} entries\n\n`;
  out += formatCategoryTree(tree, tree.top, 2);
  if (tree.recent.length > 0) {
    out += `\n## Recently acquired\n`;
    out +=
      tree.recent
        .slice(0, 5)
        .map((e) => formatEntryLine(e))
        .join('\n') + '\n';
  }
  out +=
    '\n_Filter with category (e.g. "Exotic Weapons", "Armor > Warlock", "Shaders"), ' +
    'status ("missing"/"acquired"), name, source (e.g. "Trials", "Vow of the Disciple"), ' +
    'itemType or rarity._\n';
  return out;
}

function describeFilter(filter: CollectionFilter): string {
  const parts: string[] = [];
  if (filter.status && filter.status !== 'all') {
    parts.push(filter.status);
  }
  if (filter.rarity) {
    parts.push(`rarity "${filter.rarity}"`);
  }
  if (filter.itemType) {
    parts.push(`type "${filter.itemType}"`);
  }
  if (filter.name) {
    parts.push(`name "${filter.name}"`);
  }
  if (filter.source) {
    parts.push(`source "${filter.source}"`);
  }
  return parts.join(', ');
}

export function formatCollectionResults(
  tree: CollectionTree,
  groups: CollectionGroup[],
  options: {
    label: string;
    filter: CollectionFilter;
    scope?: CollectionCategory[];
    limit: number;
  }
): string {
  const { scope, filter, limit } = options;
  const title = scope ? scope.map(categoryLabel).join(', ') : 'all categories';
  let out = `# Collections: ${title} (${options.label})\n\n`;
  if (scope) {
    for (const c of scope) {
      out += `**${categoryLabel(c)}:** ${count(c)} acquired\n`;
    }
  } else {
    out += `**All collections:** ${count(tree)} acquired\n`;
  }

  const matched = groups.reduce((n, g) => n + g.entries.length, 0);
  const described = describeFilter(filter);
  out += `**Showing:** ${matched} entr${matched === 1 ? 'y' : 'ies'}${described ? ` (${described})` : ''}\n`;

  // Sub-category breakdown helps narrow down large categories
  const withChildren = (scope || []).filter((c) => c.children.length > 0);
  if (withChildren.length > 0) {
    out += '\n## Sub-categories\n';
    for (const c of withChildren) {
      if (withChildren.length > 1) {
        out += `- ${categoryLabel(c)}: ${count(c)}\n`;
      }
      out += formatCategoryTree(tree, c.children, 1, withChildren.length > 1 ? '  ' : '');
    }
  }

  if (matched === 0) {
    out += '\n_No entries match these filters._\n';
    return out;
  }

  const nameCounts = new Map<string, number>();
  for (const e of groups.flatMap((g) => g.entries)) {
    nameCounts.set(e.name, (nameCounts.get(e.name) || 0) + 1);
  }
  const line = (e: CollectionEntry) => formatEntryLine(e, (nameCounts.get(e.name) || 0) > 1);

  let shown = 0;
  for (const group of groups) {
    if (shown >= limit) {
      break;
    }
    const entries = group.entries.slice(0, limit - shown);
    out += `\n## ${categoryLabel(group.category)} (${count(group.category)})\n`;
    out += entries.map(line).join('\n') + '\n';
    shown += entries.length;
  }
  if (matched > shown) {
    out += `\n_${matched - shown} more not shown. Narrow with category, status, name, source, itemType or rarity, or raise limit._\n`;
  }
  return out;
}
