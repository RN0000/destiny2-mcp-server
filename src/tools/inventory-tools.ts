/**
 * OAuth-backed tools for the logged-in user's own gear:
 * get_my_profile, get_inventory, get_item_instance, get_artifact, get_collections, get_vendors
 *
 * Only registered when BUNGIE_CLIENT_ID / BUNGIE_CLIENT_SECRET are configured.
 */
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { BungieApiClient } from '../api/index.js';
import type { BungieOAuth } from '../auth/oauth.js';
import {
  pickPrimaryMembership,
  formatBungieName,
  type DestinyMembership,
  type UserMembershipData,
} from '../auth/membership.js';
import { DestinyComponentType, type DestinyItemComponent } from '../types/index.js';
import {
  collectItems,
  resolveItem,
  filterItems,
  formatInventory,
  formatItemLine,
  formatPlugObjectives,
  className,
  BUCKETS,
  ELEMENTS,
  type DetailLevel,
  type InventoryProfileResponse,
  type ItemComponentSets,
  type PlugObjective,
} from '../services/inventory.js';
import {
  summarizeVendors,
  matchVendors,
  resolveVendorItems,
  formatVendorOverview,
  formatVendorItems,
  vendorDisplayName,
  type VendorItem,
  type VendorLookup,
  type VendorOverview,
  type VendorResponse,
  type VendorsResponse,
} from '../services/vendors.js';
import {
  resolveArtifact,
  formatArtifact,
  type ArtifactLookup,
  type CharacterArtifact,
  type ProfileArtifact,
} from '../services/artifact.js';
import {
  buildCollections,
  matchCategories,
  filterCollections,
  formatCollectionsOverview,
  formatCollectionResults,
  type CollectiblesResponse,
  type CollectionsLookup,
} from '../services/collections.js';
import {
  collectQuests,
  filterQuests,
  formatQuests,
  type QuestsResponse,
} from '../services/quests.js';
import { redactSecrets } from '../services/logger.js';
import { registerActionTools } from './action-tools.js';
import type { LoadoutLookup } from '../services/actions.js';

/** Max vendors fetched individually (one request each) for a cross-vendor search */
const MAX_VENDOR_DETAIL_REQUESTS = 25;
/** ...when sub-screens are included (about 30 of them sell weapons/armor) */
const MAX_VENDOR_DETAIL_REQUESTS_WITH_SUB = 45;

async function mapLimited<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>) {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += limit) {
    results.push(...(await Promise.all(items.slice(i, i + limit).map(fn))));
  }
  return results;
}

const MembershipTypeParam = z
  .number()
  .int()
  .optional()
  .describe(
    'Optional platform override (1=Xbox, 2=PSN, 3=Steam, 6=Epic). Defaults to your Cross Save primary account.'
  );

/** Auto-detail: show perks when the result set is small enough to stay compact */
const AUTO_PERK_THRESHOLD = 25;

function errorResult(prefix: string, error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    content: [{ type: 'text' as const, text: `${prefix}: ${redactSecrets(message)}` }],
    isError: true,
  };
}

export function registerInventoryTools(
  server: McpServer,
  client: BungieApiClient,
  manifest: VendorLookup & ArtifactLookup & CollectionsLookup & LoadoutLookup,
  oauth: BungieOAuth,
  options: { writeTools?: boolean } = {}
): void {
  // Memberships rarely change; cache per process (cleared on failure)
  let membershipData: UserMembershipData | null = null;

  async function resolveMembership(preferredType?: number): Promise<{
    membership: DestinyMembership;
    data: UserMembershipData;
  }> {
    if (!membershipData) {
      membershipData = await client.getMembershipsForCurrentUser();
    }
    const membership = pickPrimaryMembership(membershipData, preferredType);
    if (!membership) {
      membershipData = null;
      throw new Error('No Destiny 2 account is linked to this Bungie.net login.');
    }
    return { membership, data: membershipData };
  }

  server.tool(
    'get_my_profile',
    'Get YOUR OWN Destiny 2 account (via Bungie OAuth login): linked platforms, Cross Save primary, and characters with IDs. No Bungie Name needed.',
    { membershipType: MembershipTypeParam },
    async ({ membershipType }) => {
      try {
        const { membership, data } = await resolveMembership(membershipType);
        const profile = await client.getProfileAuthed<InventoryProfileResponse>(
          membership.membershipType,
          membership.membershipId,
          [DestinyComponentType.Profiles, DestinyComponentType.Characters]
        );
        const status = await oauth.getStatus();

        let out = `# My Profile: ${formatBungieName(membership)}\n\n`;
        out += `**Using:** membershipType ${membership.membershipType}, membershipId ${membership.membershipId}\n`;
        if (data.bungieNetUser?.membershipId) {
          out += `**Bungie.net ID:** ${data.bungieNetUser.membershipId}\n`;
        }
        if (status.refreshTokenExpiresAt) {
          out += `**Login valid until:** ${status.refreshTokenExpiresAt} (re-run \`npm run auth\` after that)\n`;
        }

        out += '\n## Linked Destiny memberships\n';
        for (const m of data.destinyMemberships) {
          const primary = m.membershipId === membership.membershipId ? ' (active)' : '';
          const crossSave =
            m.crossSaveOverride && m.crossSaveOverride !== m.membershipType
              ? ` - Cross Save -> type ${m.crossSaveOverride}`
              : '';
          out += `- type ${m.membershipType}: ${m.membershipId}${primary}${crossSave}\n`;
        }

        const characters = Object.entries(profile.characters?.data || {});
        if (characters.length > 0) {
          out += '\n## Characters\n';
          for (const [id, c] of characters) {
            out += `- ${className(c.classType)} - ${c.light} Power - characterId \`${id}\`\n`;
          }
        }
        out += '\nNext: use get_inventory to see equipped gear, inventory, or vault with perks.';
        return { content: [{ type: 'text', text: out }] };
      } catch (error) {
        membershipData = null;
        return errorResult('Error fetching your profile', error);
      }
    }
  );

  server.tool(
    'get_inventory',
    'Get YOUR OWN weapons/armor (via Bungie OAuth) - equipped, character inventories, and/or vault - including the actually rolled perks. ' +
      'Large result sets are summarized; filter (name, slot, element, etc.) or set detail to see perks. ' +
      'Use wantedPerks to find copies matching a god roll.',
    {
      scope: z
        .enum(['equipped', 'characters', 'vault', 'all'])
        .default('equipped')
        .describe(
          'equipped = worn gear; characters = equipped + character inventories; vault; all'
        ),
      characterId: z.string().optional().describe('Only this character (from get_my_profile)'),
      category: z
        .enum(['weapon', 'armor', 'gear', 'any'])
        .default('gear')
        .describe('gear = weapons + armor (default); any includes ghosts, ships, etc.'),
      name: z.string().optional().describe('Case-insensitive substring of the item name'),
      slot: z
        .enum(Object.keys(BUCKETS) as [keyof typeof BUCKETS, ...Array<keyof typeof BUCKETS>])
        .optional()
        .describe('kinetic, energy, power, helmet, arms, chest, legs, class'),
      element: z
        .enum(Object.keys(ELEMENTS) as [keyof typeof ELEMENTS, ...Array<keyof typeof ELEMENTS>])
        .optional()
        .describe('Weapon damage type'),
      rarity: z.enum(['exotic', 'legendary']).optional(),
      classType: z.enum(['titan', 'hunter', 'warlock']).optional().describe('Armor class'),
      crafted: z.boolean().optional().describe('Only crafted (true) or non-crafted (false)'),
      adept: z.boolean().optional().describe('Only Adept (true) or non-Adept (false)'),
      wantedPerks: z
        .array(z.string())
        .max(12)
        .optional()
        .describe(
          'God-roll compare: perk names (e.g. ["Outlaw", "Kill Clip"]). Keeps items that have or can select any of them, best matches first.'
        ),
      detail: z
        .enum(['summary', 'perks', 'full'])
        .optional()
        .describe(
          'summary = one line per item; perks = + perk columns; full = + mods, cosmetics, stats. Default: perks if <= 25 results, else summary.'
        ),
      limit: z.number().int().min(1).max(600).default(100).describe('Max items to list'),
      membershipType: MembershipTypeParam,
    },
    async (args) => {
      try {
        const { membership } = await resolveMembership(args.membershipType);
        const wantedPerks = args.wantedPerks?.filter((p) => p.trim()) ?? [];

        const components = new Set<DestinyComponentType>([
          DestinyComponentType.Characters,
          DestinyComponentType.ItemInstances,
        ]);
        if (args.scope !== 'vault') {
          components.add(DestinyComponentType.CharacterEquipment);
        }
        if (args.scope === 'characters' || args.scope === 'all') {
          components.add(DestinyComponentType.CharacterInventories);
        }
        if (args.scope === 'vault' || args.scope === 'all') {
          components.add(DestinyComponentType.ProfileInventories);
        }
        if (args.detail !== 'summary' || wantedPerks.length > 0) {
          components.add(DestinyComponentType.ItemSockets);
          components.add(DestinyComponentType.ItemReusablePlugs);
        }
        if (args.detail === 'full') {
          components.add(DestinyComponentType.ItemStats);
        }

        const profile = await client.getProfileAuthed<InventoryProfileResponse>(
          membership.membershipType,
          membership.membershipId,
          [...components]
        );

        const refs = collectItems(profile, args.scope, args.characterId);
        const resolved = refs.map((ref) => resolveItem(ref, profile.itemComponents, manifest));
        const filtered = filterItems(resolved, {
          category: args.category,
          name: args.name,
          slot: args.slot,
          element: args.element,
          rarity: args.rarity,
          classType: args.classType,
          crafted: args.crafted,
          adept: args.adept,
          wantedPerks,
        });

        const detail: DetailLevel =
          args.detail ?? (filtered.length <= AUTO_PERK_THRESHOLD ? 'perks' : 'summary');
        const shown = filtered.slice(0, args.limit);

        const characterClasses: Record<string, number> = {};
        for (const [id, c] of Object.entries(profile.characters?.data || {})) {
          characterClasses[id] = c.classType;
        }

        let out = `# Inventory (${args.scope}) - ${formatBungieName(membership)}\n\n`;
        out += `${filtered.length} matching item(s) of ${resolved.length} in scope`;
        if (shown.length < filtered.length) {
          out += `; showing first ${shown.length} (raise limit or add filters)`;
        }
        out += `. Detail: ${detail}.\n`;
        if (
          args.scope !== 'equipped' &&
          !profile.profileInventory &&
          !profile.characterInventories
        ) {
          out +=
            '\n_Note: Bungie returned no inventory data - check that the OAuth app has the "Read your Destiny 2 information" scope._\n';
        }
        if (filtered.length === 0) {
          out += '\nNo items matched.';
        } else {
          out += formatInventory(shown, { detail, characterClasses, wantedPerks });
        }
        if (detail === 'summary' && filtered.length > 0) {
          out +=
            '\n_Tip: add filters or set detail="perks" to see rolled perks; use get_item_instance with an instance ID for everything about one item._';
        }
        return { content: [{ type: 'text', text: out }] };
      } catch (error) {
        return errorResult('Error fetching inventory', error);
      }
    }
  );

  server.tool(
    'get_quests',
    "Get YOUR quests and bounties (via Bungie OAuth) with the CURRENT step and objective progress: quest line, step N of M, what the step asks for, each objective's progress (kills, percent, checkboxes), tracked state, and bounty expiry. " +
      'Default: most recently played character, everything in progress and complete.',
    {
      name: z
        .string()
        .optional()
        .describe(
          'Quest step, quest line or step text contains (e.g. "Lorentz Driver", "Pantheon", "Edge of Fate")'
        ),
      kind: z
        .enum(['all', 'quests', 'bounties'])
        .default('all')
        .describe('Quests, bounties/orders, or both'),
      status: z
        .enum(['all', 'in_progress', 'complete'])
        .default('all')
        .describe('"complete" = all objectives done (ready to turn in or advance)'),
      characterId: z
        .string()
        .optional()
        .describe('Character (from get_my_profile). Default: most recently played'),
      allCharacters: z.boolean().default(false).describe('Include every character'),
      details: z
        .boolean()
        .default(false)
        .describe('Full step and quest-line descriptions (default: shortened)'),
      limit: z.number().int().min(1).max(200).default(60).describe('Max entries'),
      membershipType: MembershipTypeParam,
    },
    async ({ name, kind, status, characterId, allCharacters, details, limit, membershipType }) => {
      try {
        const { membership } = await resolveMembership(membershipType);
        const res = await client.getProfileAuthed<
          QuestsResponse & {
            characters?: { data?: Record<string, { classType: number; dateLastPlayed: string }> };
          }
        >(membership.membershipType, membership.membershipId, [
          DestinyComponentType.Characters,
          DestinyComponentType.CharacterInventories,
          DestinyComponentType.ItemObjectives,
          DestinyComponentType.StringVariables,
        ]);
        const characters = Object.entries(res.characters?.data || {}).sort((a, b) =>
          b[1].dateLastPlayed.localeCompare(a[1].dateLastPlayed)
        );
        const label = (id: string) => {
          const c = res.characters?.data?.[id];
          return c ? `${className(c.classType)} (${id})` : id;
        };
        let ids: string[];
        if (allCharacters) {
          ids = characters.map(([id]) => id);
        } else {
          const id = characterId ?? characters[0]?.[0];
          if (!id || !res.characters?.data?.[id]) {
            throw new Error(
              characterId
                ? `Character ${characterId} not found on this account.`
                : 'No characters found on this account.'
            );
          }
          ids = [id];
        }

        const entries = filterQuests(collectQuests(res, ids, manifest), { kind, status, name });
        const title = allCharacters
          ? 'Quests & bounties (all characters)'
          : `Quests & bounties for your ${label(ids[0])}`;
        return {
          content: [
            {
              type: 'text',
              text: formatQuests(entries, { title, details, limit, characterLabel: label }),
            },
          ],
        };
      } catch (error) {
        return errorResult('Error fetching quests', error);
      }
    }
  );

  server.tool(
    'get_artifact',
    "Get YOUR seasonal artifact (via Bungie OAuth): artifact level, unlock points earned/used, and every perk per tier with which ones are ACTIVE on the character and what they do. Active perks are per character. Read-only: perks can't be changed through the API.",
    {
      characterId: z
        .string()
        .optional()
        .describe('Character to check (from get_my_profile). Default: most recently played'),
      activeOnly: z
        .boolean()
        .default(false)
        .describe('Only list the active perks (compact), not all tiers'),
      descriptions: z.boolean().default(true).describe('Include each perk effect description'),
      membershipType: MembershipTypeParam,
    },
    async ({ characterId, activeOnly, descriptions, membershipType }) => {
      try {
        const { membership } = await resolveMembership(membershipType);
        const res = await client.getProfileAuthed<{
          characters?: { data?: Record<string, { classType: number; dateLastPlayed: string }> };
          profileProgression?: { data?: { seasonalArtifact?: ProfileArtifact } };
          characterProgressions?: {
            data?: Record<string, { seasonalArtifact?: CharacterArtifact }>;
          };
        }>(membership.membershipType, membership.membershipId, [
          DestinyComponentType.Characters,
          DestinyComponentType.ProfileProgression,
          DestinyComponentType.CharacterProgressions,
        ]);

        const characters = Object.entries(res.characters?.data || {}).sort((a, b) =>
          b[1].dateLastPlayed.localeCompare(a[1].dateLastPlayed)
        );
        const id = characterId ?? characters[0]?.[0];
        if (!id || !res.characters?.data?.[id]) {
          throw new Error(
            characterId
              ? `Character ${characterId} not found on this account.`
              : 'No characters found on this account.'
          );
        }
        const character = res.characters.data[id];
        const artifact = resolveArtifact(
          res.profileProgression?.data?.seasonalArtifact,
          res.characterProgressions?.data?.[id]?.seasonalArtifact,
          manifest
        );
        if (!artifact) {
          return {
            content: [
              {
                type: 'text',
                text: 'No seasonal artifact data returned (no active artifact this season, or progression data is private).',
              },
            ],
          };
        }
        const text = formatArtifact(artifact, {
          characterLabel: `${className(character.classType)} (${id})`,
          activeOnly,
          descriptions,
        });
        return { content: [{ type: 'text', text }] };
      } catch (error) {
        return errorResult('Error fetching artifact', error);
      }
    }
  );

  server.tool(
    'get_collections',
    'Search YOUR Collections (via Bungie OAuth): which weapons, armor, exotics, ornaments, shaders, emblems, ships, etc. you have unlocked or are still missing, with where each one drops. ' +
      'No filters = category tree with acquired/total counts. Filter by category ("Exotic Weapons", "Armor > Warlock", "Shaders"), status (missing/acquired), name, source (activity/vendor, e.g. "Trials", "Garden of Salvation"), itemType or rarity.',
    {
      category: z
        .string()
        .optional()
        .describe(
          'Category path as shown in game, e.g. "Exotic Weapons", "Exotic > Armor", "Armor > Warlock > Endgame", "Weapons > Heavy", "Shaders", "Emblems"'
        ),
      status: z
        .enum(['all', 'acquired', 'missing'])
        .default('all')
        .describe('Only unlocked ("acquired") or not yet unlocked ("missing") entries'),
      name: z.string().optional().describe('Entry name contains (e.g. "Ace of Spades")'),
      source: z
        .string()
        .optional()
        .describe(
          'Source text contains, e.g. "Trials", "Nightfall", "Eververse", "Vow of the Disciple", "Exotic Archive"'
        ),
      itemType: z
        .string()
        .optional()
        .describe('Item type contains, e.g. "Hand Cannon", "Rocket Launcher", "Shader", "Ship"'),
      rarity: z
        .enum(['exotic', 'legendary', 'rare', 'common', 'basic'])
        .optional()
        .describe('Item rarity'),
      characterId: z
        .string()
        .optional()
        .describe(
          'Use this character for class-specific entries (armor). Default: unlocked on any character'
        ),
      limit: z.number().int().min(1).max(500).default(100).describe('Max entries listed'),
      membershipType: MembershipTypeParam,
    },
    async ({
      category,
      status,
      name,
      source,
      itemType,
      rarity,
      characterId,
      limit,
      membershipType,
    }) => {
      try {
        const { membership } = await resolveMembership(membershipType);
        const res = await client.getProfileAuthed<
          CollectiblesResponse & {
            characters?: { data?: Record<string, { classType: number }> };
          }
        >(membership.membershipType, membership.membershipId, [
          DestinyComponentType.Characters,
          DestinyComponentType.Collectibles,
        ]);

        let label = 'account, any character';
        if (characterId) {
          const character = res.characters?.data?.[characterId];
          if (!character) {
            throw new Error(`Character ${characterId} not found on this account.`);
          }
          label = `class items for your ${className(character.classType)} (${characterId})`;
        }

        const tree = buildCollections(res, manifest, characterId);
        if (!tree) {
          return {
            content: [
              {
                type: 'text',
                text: 'No collections data returned (collections may be private, or the manifest cache is outdated - restart the server to refresh it).',
              },
            ],
          };
        }

        const filter = { status, name, source, itemType, rarity };
        if (!category && !name && !source && !itemType && !rarity && status === 'all') {
          return { content: [{ type: 'text', text: formatCollectionsOverview(tree, label) }] };
        }

        let scope;
        if (category) {
          scope = matchCategories(tree, category);
          if (scope.length === 0) {
            const top = tree.top
              .map((h) => tree.categories.get(h))
              .filter((c) => c !== undefined)
              .map(
                (c) =>
                  `${c.name} (${c.children.map((k) => tree.categories.get(k)?.name).join(', ')})`
              );
            return {
              content: [
                {
                  type: 'text',
                  text: `No collections category matches "${category}". Categories:\n- ${top.join('\n- ')}`,
                },
              ],
            };
          }
        }

        const groups = filterCollections(tree, filter, scope);
        const text = formatCollectionResults(tree, groups, { label, filter, scope, limit });
        return { content: [{ type: 'text', text }] };
      } catch (error) {
        return errorResult('Error fetching collections', error);
      }
    }
  );

  server.tool(
    'get_vendors',
    'See what in-game vendors sell to YOUR character right now (via Bungie OAuth): Xûr, Banshee-44, Ada-1, Hawthorne, etc., with the actual perk rolls on weapons/armor, prices, and refresh times. ' +
      'No filters = list of vendors. Give vendor (name) to see its stock, or wantedPerks/name/category to search across vendors. Read-only: the API cannot buy items.',
    {
      vendor: z
        .string()
        .optional()
        .describe(
          'Vendor name or title, partial and accent-insensitive (e.g. "xur", "banshee", "gunsmith")'
        ),
      characterId: z
        .string()
        .optional()
        .describe('Character to check (from get_my_profile). Default: most recently played'),
      category: z
        .enum(['weapon', 'armor', 'gear', 'any'])
        .default('any')
        .describe('any (default) includes bounties, materials, etc.; gear = weapons + armor'),
      name: z.string().optional().describe('Case-insensitive substring of the item name'),
      slot: z
        .enum(Object.keys(BUCKETS) as [keyof typeof BUCKETS, ...Array<keyof typeof BUCKETS>])
        .optional(),
      element: z
        .enum(Object.keys(ELEMENTS) as [keyof typeof ELEMENTS, ...Array<keyof typeof ELEMENTS>])
        .optional(),
      rarity: z.enum(['exotic', 'legendary']).optional(),
      wantedPerks: z
        .array(z.string())
        .max(12)
        .optional()
        .describe('God-roll search across vendor stock, e.g. ["Outlaw", "Kill Clip"]'),
      detail: z
        .enum(['summary', 'perks', 'full'])
        .default('perks')
        .describe('summary = one line per item; perks (default) = + perk columns; full = + stats'),
      includeSubVendors: z
        .boolean()
        .default(false)
        .describe(
          'Also include vendor sub-screens: weekly reward screens (e.g. Commander Zavala › Weekly: Vanguard Arms Rewards), expansion exotic kiosks, Xûr’s gear offers. ' +
            'Use when the main vendors have no match or you need complete coverage; makes more API requests.'
        ),
      limit: z.number().int().min(1).max(300).default(80).describe('Max items to list'),
      membershipType: MembershipTypeParam,
    },
    async (args) => {
      try {
        const { membership } = await resolveMembership(args.membershipType);
        const mType = membership.membershipType;
        const mId = membership.membershipId;
        const wantedPerks = args.wantedPerks?.filter((p) => p.trim()) ?? [];

        // Default to the most recently played character
        let characterId = args.characterId;
        let characterLabel = '';
        const profile = await client.getProfileAuthed<{
          characters?: {
            data?: Record<string, { classType: number; dateLastPlayed: string }>;
          };
        }>(mType, mId, [DestinyComponentType.Characters]);
        const characters = Object.entries(profile.characters?.data || {});
        if (!characterId) {
          characters.sort((a, b) => b[1].dateLastPlayed.localeCompare(a[1].dateLastPlayed));
          characterId = characters[0]?.[0];
        }
        if (!characterId) {
          throw new Error('No characters found on this account.');
        }
        const character = profile.characters?.data?.[characterId];
        characterLabel = character
          ? `${className(character.classType)} (${characterId})`
          : characterId;

        const all = await client.getVendorsAuthed<VendorsResponse>(mType, mId, characterId, [
          DestinyComponentType.Vendors,
          DestinyComponentType.VendorSales,
        ]);
        const overview = summarizeVendors(all, manifest);
        const includeSub = args.includeSubVendors;
        const listed = overview.filter((v) => v.listed);
        // Sub-screens worth considering: opened directly from a listed vendor, or selling
        // weapons/armor (the rest are mostly subclass ability/aspect menus)
        const listedNames = new Set(listed.map((v) => v.name));
        const subScreens = overview.filter(
          (v) =>
            !v.listed &&
            (v.gearCount > 0 || (v.parentName !== undefined && listedNames.has(v.parentName)))
        );
        const pool = includeSub ? [...listed, ...subScreens] : listed;

        const subHint = (skipped: VendorOverview[]) => {
          if (skipped.length === 0) {
            return '';
          }
          const examples = skipped.slice(0, 3).map(vendorDisplayName).join(', ');
          return (
            `\n_${skipped.length} matching vendor sub-screen(s) not included (e.g. ${examples}). ` +
            'Set includeSubVendors=true to include them._\n'
          );
        };

        const hasItemFilter =
          wantedPerks.length > 0 ||
          Boolean(args.name || args.slot || args.element || args.rarity) ||
          args.category !== 'any';

        // Cheap pre-filter on item definitions so we only fetch vendors that could match
        const nameQuery = args.name?.toLowerCase();
        const wantsGear =
          wantedPerks.length > 0 || args.slot || args.element || args.category !== 'any';
        const couldMatch = (v: VendorOverview) =>
          Object.values(all.sales?.data?.[v.vendorHash]?.saleItems || {}).some((s) => {
            const def = manifest.getItem(s.itemHash);
            if (!def) {
              return false;
            }
            if (nameQuery && !def.name.toLowerCase().includes(nameQuery)) {
              return false;
            }
            if (args.category === 'weapon') {
              return def.itemType === 3;
            }
            if (args.category === 'armor') {
              return def.itemType === 2;
            }
            return wantsGear ? def.itemType === 2 || def.itemType === 3 : true;
          });

        // Pick vendors to fetch in detail
        let targets: VendorOverview[];
        let notes = '';
        if (args.vendor) {
          const { matches, skipped } = matchVendors(overview, args.vendor, includeSub);
          if (matches.length === 0) {
            return {
              content: [
                {
                  type: 'text',
                  text:
                    `No vendor matching "${args.vendor}" is selling to your ${characterLabel} right now ` +
                    '(some, like Xûr, only appear at certain times).\n\nAvailable vendors:\n' +
                    formatVendorOverview(pool),
                },
              ],
            };
          }
          const maxMatches = includeSub ? 10 : 5;
          targets = matches.slice(0, maxMatches);
          if (matches.length > maxMatches) {
            notes += `\n_${matches.length - maxMatches} more matching vendor(s) not shown; use a more specific name._\n`;
          }
          notes += subHint(skipped);
        } else if (hasItemFilter) {
          const maxRequests = includeSub
            ? MAX_VENDOR_DETAIL_REQUESTS_WITH_SUB
            : MAX_VENDOR_DETAIL_REQUESTS;
          const candidates = pool.filter(couldMatch).sort((a, b) => b.gearCount - a.gearCount);
          targets = candidates.slice(0, maxRequests);
          if (candidates.length > maxRequests) {
            notes += `\n_Searched the ${maxRequests} vendors with the most gear; ${candidates.length - maxRequests} more could match (add filters to narrow down)._\n`;
          }
          if (!includeSub) {
            notes += subHint(subScreens.filter(couldMatch));
          }
        } else {
          let text =
            `# Vendors for your ${characterLabel}\n\n${listed.length} vendor(s) currently selling:\n\n` +
            formatVendorOverview(listed);
          if (includeSub) {
            text +=
              `\n\n## Sub-screens (${subScreens.length})\n\n` + formatVendorOverview(subScreens);
          } else if (subScreens.length > 0) {
            text += `\n\n_${subScreens.length} vendor sub-screens (e.g. weekly reward and exotic kiosks) are hidden; set includeSubVendors=true to list them._`;
          }
          text +=
            '\n\n_Use vendor="name" to see stock with perks, or wantedPerks to search all vendors. Buying is not possible through the API._';
          return { content: [{ type: 'text', text }] };
        }

        const components = [
          DestinyComponentType.Vendors,
          DestinyComponentType.VendorCategories,
          DestinyComponentType.VendorSales,
          DestinyComponentType.ItemInstances,
          DestinyComponentType.ItemSockets,
          DestinyComponentType.ItemReusablePlugs,
          ...(args.detail === 'full' ? [DestinyComponentType.ItemStats] : []),
        ];
        const details = await mapLimited(targets, 3, async (v) => {
          const res = await client.getVendorAuthed<VendorResponse>(
            mType,
            mId,
            characterId!,
            v.vendorHash,
            components
          );
          const items = resolveVendorItems(v.vendorHash, res, manifest);
          const filtered = filterItems(items, {
            category: args.category,
            name: args.name,
            slot: args.slot,
            element: args.element,
            rarity: args.rarity,
            wantedPerks,
          }) as VendorItem[];
          if (wantedPerks.length === 0) {
            // Keep the vendor's own category order rather than slot order
            filtered.sort(
              (a, b) =>
                a.saleCategory.localeCompare(b.saleCategory) ||
                a.vendorItemIndex - b.vendorItemIndex
            );
          }
          return { vendor: v, items: filtered };
        });

        let remaining = args.limit;
        let total = 0;
        let body = '';
        for (const { vendor, items } of details) {
          total += items.length;
          if (items.length === 0 || remaining <= 0) {
            continue;
          }
          const shown = items.slice(0, remaining);
          remaining -= shown.length;
          body += formatVendorItems(vendor, shown, args.detail, wantedPerks);
        }

        let out = `# Vendor stock for your ${characterLabel}\n\n`;
        out += `${total} matching item(s) across ${targets.length} vendor(s)`;
        if (total > args.limit) {
          out += `; showing first ${args.limit} (raise limit or add filters)`;
        }
        out += '.\n';
        out += notes;
        out += total > 0 ? body : '\nNo matching items for sale right now.';
        out += '\n\n_Read-only: purchases have to be made in game._';
        return { content: [{ type: 'text', text: out }] };
      } catch (error) {
        return errorResult('Error fetching vendors', error);
      }
    }
  );

  server.tool(
    'get_item_instance',
    'Get everything about ONE of your items (via Bungie OAuth) by itemInstanceId from get_inventory: all sockets/perks incl. selectable options, mods, masterwork, stats, kill tracker and catalyst/plug objective progress.',
    {
      itemInstanceId: z.string().regex(/^\d+$/).describe('Item instance ID from get_inventory'),
      membershipType: MembershipTypeParam,
    },
    async ({ itemInstanceId, membershipType }) => {
      try {
        const { membership } = await resolveMembership(membershipType);
        type ItemResponse = {
          characterId?: string;
          item?: { data?: DestinyItemComponent };
          instance?: { data?: unknown };
          stats?: { data?: unknown };
          sockets?: { data?: unknown };
          reusablePlugs?: { data?: unknown };
          plugObjectives?: { data?: { objectivesPerPlug?: Record<string, PlugObjective[]> } };
        };
        const res = await client.getItemAuthed<ItemResponse>(
          membership.membershipType,
          membership.membershipId,
          itemInstanceId,
          [
            // 307 is required for the response to include `item` (itemHash, state, bucket)
            DestinyComponentType.ItemCommonData,
            DestinyComponentType.ItemInstances,
            DestinyComponentType.ItemStats,
            DestinyComponentType.ItemSockets,
            DestinyComponentType.ItemPlugObjectives,
            DestinyComponentType.ItemReusablePlugs,
          ]
        );

        const item = res.item?.data;
        if (!item) {
          return {
            content: [{ type: 'text', text: `Item ${itemInstanceId} not found on your account.` }],
          };
        }
        // Re-key single-item components by instance ID so the shared resolver can join them
        const byId = (data: unknown) =>
          data === undefined ? undefined : { data: { [itemInstanceId]: data } };
        const components = {
          instances: byId(res.instance?.data),
          stats: byId(res.stats?.data),
          sockets: byId(res.sockets?.data),
          reusablePlugs: byId(res.reusablePlugs?.data),
        } as ItemComponentSets;

        const location = res.characterId
          ? (res.instance?.data as { isEquipped?: boolean } | undefined)?.isEquipped
            ? 'equipped'
            : 'inventory'
          : 'vault';
        const resolved = resolveItem(
          { item: { ...item, itemInstanceId }, location, characterId: res.characterId },
          components,
          manifest
        );

        let out = `# ${resolved.name}\n\n`;
        out += `**Slot:** ${resolved.slot} - **Location:** ${location}${res.characterId ? ` (character ${res.characterId})` : ''}\n`;
        out += `**Item hash:** ${resolved.itemHash} (use get_item_details for every possible roll)\n\n`;
        out += formatItemLine(resolved, 'full');

        const objectives = formatPlugObjectives(
          res.plugObjectives?.data?.objectivesPerPlug,
          manifest
        );
        if (objectives) {
          out += `\n## Trackers & objectives (kill trackers, catalyst progress)\n${objectives}\n`;
        }
        return { content: [{ type: 'text', text: out }] };
      } catch (error) {
        return errorResult('Error fetching item', error);
      }
    }
  );

  // Sockets/loadouts (read) and, when enabled, the account-changing tools
  registerActionTools(server, client, manifest, resolveMembership, {
    write: options.writeTools === true,
  });
}
