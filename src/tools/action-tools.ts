/**
 * Socket/loadout tools for the logged-in user's account.
 *
 * Read-only (always with OAuth): get_item_sockets, get_loadouts
 * Account-changing (only with ENABLE_WRITE_TOOLS=true): transfer_item, equip_items,
 * set_item_lock, pull_from_postmaster, insert_plug, equip_loadout
 *
 * Everything here is reversible in game: Bungie's API has no dismantle/delete, and
 * insert_plug only uses "free" swaps (no materials spent).
 */
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { BungieApiClient } from '../api/index.js';
import type { DestinyMembership } from '../auth/membership.js';
import { DestinyComponentType, type DestinyItemComponent } from '../types/index.js';
import { className } from '../services/inventory.js';
import { normalizeName } from '../services/vendors.js';
import {
  ActionError,
  POSTMASTER_BUCKET,
  SUBCLASS_BUCKET,
  buildSocketViews,
  choosePlug,
  describePlace,
  equipStatusText,
  exoticConflictMessage,
  orderForEquip,
  slotFullMessage,
  formatLoadouts,
  formatSocketViews,
  itemPlace,
  planTransfer,
  summarizeLoadouts,
  titleCase,
  type ItemDetailResponse,
  type LoadoutComponent,
  type LoadoutLookup,
  type PlugSetsResponse,
  type SocketView,
} from '../services/actions.js';
import { redactSecrets } from '../services/logger.js';

type ResolveMembership = (preferredType?: number) => Promise<{ membership: DestinyMembership }>;

interface CharacterInfo {
  classType: number;
  dateLastPlayed: string;
  light?: number;
}

interface CharactersResponse {
  characters?: { data?: Record<string, CharacterInfo> };
  characterEquipment?: { data?: Record<string, { items: DestinyItemComponent[] }> };
  characterInventories?: { data?: Record<string, { items: DestinyItemComponent[] }> };
  profileInventory?: { data?: { items: DestinyItemComponent[] } };
  characterLoadouts?: { data?: Record<string, { loadouts: LoadoutComponent[] }> };
}

const MembershipTypeParam = z
  .number()
  .int()
  .optional()
  .describe('Optional platform override (1=Xbox, 2=PSN, 3=Steam, 6=Epic)');

const CharacterIdParam = z
  .string()
  .optional()
  .describe('Character ID (from get_my_profile). Default: most recently played');

const ITEM_COMPONENTS = [
  DestinyComponentType.ItemCommonData,
  DestinyComponentType.ItemInstances,
  DestinyComponentType.ItemSockets,
  DestinyComponentType.ItemReusablePlugs,
];

function text(t: string) {
  return { content: [{ type: 'text' as const, text: t }] };
}

function errorResult(prefix: string, error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    content: [{ type: 'text' as const, text: `${prefix}: ${redactSecrets(message)}` }],
    isError: true,
  };
}

export function registerActionTools(
  server: McpServer,
  client: BungieApiClient,
  manifest: LoadoutLookup,
  resolveMembership: ResolveMembership,
  options: { write: boolean }
): void {
  const itemName = (hash: number | undefined) =>
    (hash && manifest.getItem(hash)?.name) || `item ${hash}`;
  const slotName = (bucketHash: number | undefined) =>
    (bucketHash && manifest.getBucketName?.(bucketHash)) || 'That slot';

  /** Characters (sorted most recent first) plus any extra profile components */
  async function loadProfile(m: DestinyMembership, extra: DestinyComponentType[] = []) {
    const res = await client.getProfileAuthed<CharactersResponse & PlugSetsResponse>(
      m.membershipType,
      m.membershipId,
      [DestinyComponentType.Characters, ...extra]
    );
    const characters = Object.entries(res.characters?.data || {}).sort((a, b) =>
      b[1].dateLastPlayed.localeCompare(a[1].dateLastPlayed)
    );
    const label = (id: string) => {
      const c = res.characters?.data?.[id];
      return c ? `${className(c.classType)} (${id})` : `character ${id}`;
    };
    const pick = (characterId?: string) => {
      const id = characterId ?? characters[0]?.[0];
      if (!id || !res.characters?.data?.[id]) {
        throw new ActionError(
          characterId
            ? `Character ${characterId} not found on this account.`
            : 'No characters found on this account.'
        );
      }
      return id;
    };
    return { res, label, pick };
  }

  const getItem = (m: DestinyMembership, instanceId: string) =>
    client.getItemAuthed<ItemDetailResponse>(
      m.membershipType,
      m.membershipId,
      instanceId,
      ITEM_COMPONENTS
    );

  /**
   * The item to inspect/modify: an instance ID, or a subclass by name ("Prismatic",
   * "Shadebinder"), or the equipped subclass when neither is given.
   */
  async function resolveTarget(
    m: DestinyMembership,
    args: { itemInstanceId?: string; subclass?: string; characterId?: string }
  ) {
    const profile = await loadProfile(m, [
      DestinyComponentType.CharacterEquipment,
      DestinyComponentType.CharacterInventories,
      DestinyComponentType.ItemSockets, // also returns the profile/character plug sets
    ]);
    let instanceId = args.itemInstanceId;
    let characterId = args.characterId ? profile.pick(args.characterId) : undefined;
    let subclasses: DestinyItemComponent[] = [];

    if (!instanceId) {
      characterId = profile.pick(args.characterId);
      const equipped = profile.res.characterEquipment?.data?.[characterId]?.items || [];
      const inventory = profile.res.characterInventories?.data?.[characterId]?.items || [];
      subclasses = [...equipped, ...inventory].filter((i) => i.bucketHash === SUBCLASS_BUCKET);
      const wanted = args.subclass ? normalizeName(args.subclass) : undefined;
      const match = wanted
        ? subclasses.find((s) => normalizeName(itemName(s.itemHash)).includes(wanted))
        : equipped.find((i) => i.bucketHash === SUBCLASS_BUCKET);
      if (!match?.itemInstanceId) {
        throw new ActionError(
          `No subclass matching "${args.subclass}" on your ${profile.label(characterId)}. Subclasses: ${subclasses.map((s) => itemName(s.itemHash)).join(', ')}`
        );
      }
      instanceId = match.itemInstanceId;
    }

    const detail = await getItem(m, instanceId);
    const item = detail.item?.data;
    if (!item) {
      throw new ActionError(`Item ${instanceId} not found on this account.`);
    }
    // Plug sets and actions use the owning character (vault items: the chosen/most recent one)
    characterId = detail.characterId || characterId || profile.pick();
    const views = buildSocketViews(
      item.itemHash,
      detail,
      [
        profile.res.profilePlugSets?.data?.plugs,
        profile.res.characterPlugSets?.data?.[characterId]?.plugs,
      ],
      manifest
    );
    return { instanceId, item, detail, views, characterId, profile, subclasses };
  }

  server.tool(
    'get_item_sockets',
    'Show the swappable sockets of YOUR item or subclass (via Bungie OAuth): current plug and the options you have unlocked. ' +
      'Covers subclass super/abilities/aspects/fragments, armor mods, weapon perks, shaders and ornaments. ' +
      'Give itemInstanceId (from get_inventory) or a subclass name; with neither, shows the equipped subclass.',
    {
      itemInstanceId: z.string().optional().describe('Item instance ID (weapon/armor/subclass)'),
      subclass: z
        .string()
        .optional()
        .describe('Subclass name instead of an ID, e.g. "Prismatic", "Shadebinder", "Dawnblade"'),
      characterId: CharacterIdParam,
      socketIndex: z.number().int().optional().describe('Only this socket, with all its options'),
      filter: z.string().optional().describe('Only options whose name contains this'),
      maxOptions: z
        .number()
        .int()
        .min(1)
        .max(500)
        .default(30)
        .describe('Max options listed per socket'),
      membershipType: MembershipTypeParam,
    },
    async (args) => {
      try {
        const { membership } = await resolveMembership(args.membershipType);
        const t = await resolveTarget(membership, args);
        let out = formatSocketViews(`${itemName(t.item.itemHash)} (${t.instanceId})`, t.views, {
          maxOptions: args.socketIndex !== undefined ? 500 : args.maxOptions,
          socketIndex: args.socketIndex,
          filter: args.filter,
        });
        out += `\n**Location:** ${describePlace(itemPlace(t.detail), t.profile.label)}\n`;
        const others = t.subclasses.filter((s) => s.itemInstanceId !== t.instanceId);
        if (others.length > 0) {
          out += `**Other subclasses:** ${others.map((s) => `${itemName(s.itemHash)} (${s.itemInstanceId})`).join(', ')}\n`;
        }
        out += options.write
          ? '\n_Swap with insert_plug (plug name, optional socketIndex). Changes need the character in orbit, a social space, or offline._\n'
          : '\n_Read-only: set ENABLE_WRITE_TOOLS=true to enable insert_plug._\n';
        return text(out);
      } catch (error) {
        return errorResult('Error reading sockets', error);
      }
    }
  );

  server.tool(
    'get_loadouts',
    "List YOUR character's in-game loadout slots (via Bungie OAuth): index, name and items in each.",
    { characterId: CharacterIdParam, membershipType: MembershipTypeParam },
    async ({ characterId, membershipType }) => {
      try {
        const { membership } = await resolveMembership(membershipType);
        const { res, label, pick } = await loadProfile(membership, [
          DestinyComponentType.CharacterLoadouts,
          DestinyComponentType.CharacterEquipment,
          DestinyComponentType.CharacterInventories,
          DestinyComponentType.ProfileInventories,
        ]);
        const id = pick(characterId);
        const hashes = new Map<string, number>();
        const all = [
          ...Object.values(res.characterEquipment?.data || {}).flatMap((c) => c.items),
          ...Object.values(res.characterInventories?.data || {}).flatMap((c) => c.items),
          ...(res.profileInventory?.data?.items || []),
        ];
        all.forEach((i) => i.itemInstanceId && hashes.set(i.itemInstanceId, i.itemHash));
        const loadouts = summarizeLoadouts(
          res.characterLoadouts?.data?.[id]?.loadouts || [],
          (instanceId) => hashes.get(instanceId),
          manifest
        );
        let out = formatLoadouts(label(id), loadouts);
        if (options.write) {
          out += '\n_Equip one with equip_loadout (loadoutIndex)._\n';
        }
        return text(out);
      } catch (error) {
        return errorResult('Error reading loadouts', error);
      }
    }
  );

  if (!options.write) {
    return;
  }

  // -------------------------------------------------------------------------
  // Account-changing tools
  // -------------------------------------------------------------------------

  const WRITE_NOTE = ' CHANGES YOUR ACCOUNT (reversible in game).';
  // Bungie's profile/item reads are cached; observed 10-50 s before a change shows up
  const done = (message: string) =>
    text(
      `${message}\n\n_Done on Bungie's side. Reads (get_inventory, get_item_sockets, ...) can take up to a minute to show it._`
    );

  server.tool(
    'transfer_item',
    'Move YOUR item to the vault or to one of your characters (via Bungie OAuth). Character to character goes through the vault automatically. Equipped items must be unequipped first.' +
      WRITE_NOTE,
    {
      itemInstanceId: z.string().describe('Item instance ID (from get_inventory)'),
      to: z.string().describe('"vault" or a destination characterId'),
      membershipType: MembershipTypeParam,
    },
    async ({ itemInstanceId, to, membershipType }) => {
      try {
        const { membership } = await resolveMembership(membershipType);
        const { res, label, pick } = await loadProfile(membership, [
          DestinyComponentType.CharacterInventories,
        ]);
        const target = to.toLowerCase() === 'vault' ? 'vault' : pick(to);
        const detail = await getItem(membership, itemInstanceId);
        const place = itemPlace(detail);
        const item = detail.item!.data!;
        const steps = planTransfer(place, target);
        const name = itemName(item.itemHash);
        const where = target === 'vault' ? 'the vault' : `your ${label(target)}`;
        if (steps.length === 0) {
          return text(`${name} is already in ${where}.`);
        }
        if (target !== 'vault') {
          const full = slotFullMessage(
            manifest.getItem(item.itemHash)?.bucketTypeHash,
            res.characterInventories?.data?.[target]?.items || [],
            slotName(manifest.getItem(item.itemHash)?.bucketTypeHash),
            label(target)
          );
          if (full) {
            throw new ActionError(`Can't move ${name}: ${full}`);
          }
        }
        for (const step of steps) {
          await client.transferItem({
            itemReferenceHash: item.itemHash,
            stackSize: 1,
            transferToVault: step.transferToVault,
            itemId: itemInstanceId,
            characterId: step.characterId,
            membershipType: membership.membershipType,
          });
        }
        return done(`Moved ${name} from ${describePlace(place, label)} to ${where}.`);
      } catch (error) {
        return errorResult('Transfer failed', error);
      }
    }
  );

  server.tool(
    'equip_items',
    'Equip YOUR items on a character (via Bungie OAuth): weapons, armor, ghost, subclass, etc. Items in the vault or on another character are moved there first. ' +
      'Only works while the character is in orbit, a social space, or offline.' +
      WRITE_NOTE,
    {
      itemInstanceIds: z
        .array(z.string())
        .min(1)
        .max(12)
        .describe('Item instance IDs to equip (one per slot)'),
      characterId: CharacterIdParam,
      membershipType: MembershipTypeParam,
    },
    async ({ itemInstanceIds, characterId, membershipType }) => {
      try {
        const { membership } = await resolveMembership(membershipType);
        const { res, label, pick } = await loadProfile(membership, [
          DestinyComponentType.CharacterInventories,
          DestinyComponentType.CharacterEquipment,
        ]);
        const id = pick(characterId);
        const lines: string[] = [];
        const names = new Map<string, string>();

        // 1. Look everything up and plan; nothing is sent to Bungie until all checks pass
        const plans: Array<{
          request: { instanceId: string; itemHash: number };
          place: ReturnType<typeof itemPlace>;
          steps: ReturnType<typeof planTransfer>;
        }> = [];
        for (const instanceId of itemInstanceIds) {
          const detail = await getItem(membership, instanceId);
          const item = detail.item?.data;
          if (!item) {
            throw new ActionError(`Item ${instanceId} not found on this account.`);
          }
          names.set(instanceId, itemName(item.itemHash));
          const place = itemPlace(detail);
          const steps =
            place.kind === 'equipped' && place.characterId === id ? [] : planTransfer(place, id);
          plans.push({ request: { instanceId, itemHash: item.itemHash }, place, steps });
        }

        const conflict = exoticConflictMessage(
          (res.characterEquipment?.data?.[id]?.items || []).map((i) => ({
            itemHash: i.itemHash,
            bucketHash: i.bucketHash,
          })),
          plans.map((p) => p.request),
          manifest,
          slotName
        );
        if (conflict) {
          throw new ActionError(conflict);
        }

        const inventory = res.characterInventories?.data?.[id]?.items || [];
        const incoming = new Map<number, number>();
        for (const p of plans.filter((x) => x.steps.length > 0)) {
          const slot = manifest.getItem(p.request.itemHash)?.bucketTypeHash;
          const full = slotFullMessage(
            slot,
            inventory,
            slotName(slot),
            label(id),
            incoming.get(slot ?? 0) || 0
          );
          if (full) {
            throw new ActionError(
              `Can't bring ${names.get(p.request.instanceId)} over: ${full} Nothing was changed.`
            );
          }
          incoming.set(slot ?? 0, (incoming.get(slot ?? 0) || 0) + 1);
        }

        // 2. Move what isn't on the character yet, then equip (non-exotics first)
        for (const p of plans) {
          for (const step of p.steps) {
            await client.transferItem({
              itemReferenceHash: p.request.itemHash,
              stackSize: 1,
              transferToVault: step.transferToVault,
              itemId: p.request.instanceId,
              characterId: step.characterId,
              membershipType: membership.membershipType,
            });
          }
          if (p.steps.length > 0) {
            lines.push(
              `- Moved ${names.get(p.request.instanceId)} from ${describePlace(p.place, label)}`
            );
          }
        }
        const result = await client.equipItems({
          itemIds: orderForEquip(
            plans.map((p) => p.request),
            manifest
          ).map((r) => r.instanceId),
          characterId: id,
          membershipType: membership.membershipType,
        });
        for (const r of result.equipResults || []) {
          lines.push(
            `- ${names.get(r.itemInstanceId) || r.itemInstanceId}: ${equipStatusText(r.equipStatus)}`
          );
        }
        return done(`# Equip on your ${label(id)}\n\n${lines.join('\n')}`);
      } catch (error) {
        return errorResult('Equip failed', error);
      }
    }
  );

  server.tool(
    'set_item_lock',
    'Lock or unlock YOUR item (via Bungie OAuth), like the in-game lock that protects it from dismantling.' +
      WRITE_NOTE,
    {
      itemInstanceId: z.string().describe('Item instance ID'),
      locked: z.boolean().describe('true = lock, false = unlock'),
      membershipType: MembershipTypeParam,
    },
    async ({ itemInstanceId, locked, membershipType }) => {
      try {
        const { membership } = await resolveMembership(membershipType);
        const { pick } = await loadProfile(membership);
        const detail = await getItem(membership, itemInstanceId);
        const item = detail.item?.data;
        if (!item) {
          throw new ActionError(`Item ${itemInstanceId} not found on this account.`);
        }
        await client.setItemLockState({
          state: locked,
          itemId: itemInstanceId,
          characterId: detail.characterId || pick(),
          membershipType: membership.membershipType,
        });
        return done(`${itemName(item.itemHash)} is now ${locked ? 'locked' : 'unlocked'}.`);
      } catch (error) {
        return errorResult('Lock change failed', error);
      }
    }
  );

  server.tool(
    'pull_from_postmaster',
    "Pull items from YOUR character's postmaster (lost items) into their inventory (via Bungie OAuth). Default: everything; or give itemInstanceIds." +
      WRITE_NOTE,
    {
      characterId: CharacterIdParam,
      itemInstanceIds: z
        .array(z.string())
        .optional()
        .describe('Only these items (default: all postmaster items)'),
      membershipType: MembershipTypeParam,
    },
    async ({ characterId, itemInstanceIds, membershipType }) => {
      try {
        const { membership } = await resolveMembership(membershipType);
        const { res, label, pick } = await loadProfile(membership, [
          DestinyComponentType.CharacterInventories,
        ]);
        const id = pick(characterId);
        const wanted = itemInstanceIds ? new Set(itemInstanceIds) : undefined;
        const items = (res.characterInventories?.data?.[id]?.items || []).filter(
          (i) =>
            i.bucketHash === POSTMASTER_BUCKET &&
            (!wanted || (i.itemInstanceId && wanted.has(i.itemInstanceId)))
        );
        if (items.length === 0) {
          return text(`Nothing to pull from the postmaster on your ${label(id)}.`);
        }
        const lines: string[] = [];
        for (const i of items) {
          const name = `${itemName(i.itemHash)}${i.quantity > 1 ? ` x${i.quantity}` : ''}`;
          try {
            await client.pullFromPostmaster({
              itemReferenceHash: i.itemHash,
              stackSize: i.quantity,
              itemId: i.itemInstanceId || '0',
              characterId: id,
              membershipType: membership.membershipType,
            });
            lines.push(`- ${name}: pulled`);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            lines.push(`- ${name}: failed (${redactSecrets(message)})`);
          }
        }
        return text(`# Postmaster on your ${label(id)}\n\n${lines.join('\n')}\n`);
      } catch (error) {
        return errorResult('Postmaster pull failed', error);
      }
    }
  );

  server.tool(
    'insert_plug',
    'Swap a plug on YOUR subclass or gear (via Bungie OAuth): subclass super, grenade/melee/class ability, aspects, fragments; armor mods; weapon perks already unlocked on the item; shaders; ornaments. ' +
      'Only free swaps (no materials). Give the plug name; socketIndex picks which slot when it fits several (an empty one is used otherwise). ' +
      'Target: itemInstanceId, or subclass name, or (neither) the equipped subclass. Needs the character in orbit, a social space, or offline.' +
      WRITE_NOTE,
    {
      plug: z.string().describe('Plug name (e.g. "Whisper of Chains", "Bleak Watcher") or hash'),
      itemInstanceId: z.string().optional().describe('Item instance ID (weapon/armor/subclass)'),
      subclass: z.string().optional().describe('Subclass name, e.g. "Prismatic", "Shadebinder"'),
      socketIndex: z.number().int().optional().describe('Socket to change (see get_item_sockets)'),
      characterId: CharacterIdParam,
      membershipType: MembershipTypeParam,
    },
    async (args) => {
      try {
        const { membership } = await resolveMembership(args.membershipType);
        const t = await resolveTarget(membership, args);
        const choice = choosePlug(t.views, args.plug, args.socketIndex);
        const name = itemName(t.item.itemHash);
        const slot = (s: SocketView) => `socket ${s.index} (${titleCase(s.category)})`;
        if (choice.alreadyInserted) {
          return text(`${choice.plug.name} is already in ${slot(choice.socket)} on ${name}.`);
        }
        await client.insertSocketPlugFree({
          plug: {
            socketIndex: choice.socket.index,
            socketArrayType: 0,
            plugItemHash: choice.plug.hash,
          },
          itemId: t.instanceId,
          characterId: t.characterId,
          membershipType: membership.membershipType,
        });
        return done(
          `${name}, ${slot(choice.socket)}: ${choice.socket.current?.name || 'empty'} → ${choice.plug.name}`
        );
      } catch (error) {
        return errorResult('Plug swap failed', error);
      }
    }
  );

  server.tool(
    'equip_loadout',
    'Equip one of YOUR in-game loadouts (via Bungie OAuth) by index (see get_loadouts). Needs the character in orbit, a social space, or offline.' +
      WRITE_NOTE,
    {
      loadoutIndex: z
        .number()
        .int()
        .min(0)
        .describe('Loadout slot index (0-based, from get_loadouts)'),
      characterId: CharacterIdParam,
      membershipType: MembershipTypeParam,
    },
    async ({ loadoutIndex, characterId, membershipType }) => {
      try {
        const { membership } = await resolveMembership(membershipType);
        const { label, pick } = await loadProfile(membership);
        const id = pick(characterId);
        await client.equipLoadout({
          loadoutIndex,
          characterId: id,
          membershipType: membership.membershipType,
        });
        return done(`Equipped loadout ${loadoutIndex} on your ${label(id)}.`);
      } catch (error) {
        return errorResult('Loadout equip failed', error);
      }
    }
  );
}
