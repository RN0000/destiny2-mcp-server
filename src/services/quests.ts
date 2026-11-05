/**
 * Quests and bounties in a character's inventory with their current objective progress.
 *
 * Progress lives in two places (component 301, ItemObjectives):
 * - instanced items: itemComponents.objectives.data[itemInstanceId]
 * - uninstanced items (most quest steps): characterUninstancedItemComponents[characterId]
 *   .objectives.data[itemHash]
 */
import type { DestinyItemComponent } from '../types/index.js';
import {
  formatObjectiveValue,
  ItemState,
  type ManifestLookup,
  type PlugObjective,
} from './inventory.js';
import { normalizeName } from './vendors.js';

/** Inventory buckets that hold quests, bounties and orders */
export const QUEST_BUCKETS = new Set([1345459588, 1801258597, 635141261]);
const ITEM_TYPE_QUEST_STEP = 12;
const ITEM_TYPE_QUEST = 15;
const ITEM_TYPE_BOUNTY = 26;

type ObjectiveSet = { objectives?: PlugObjective[] };

export interface QuestsResponse {
  characterInventories?: { data?: Record<string, { items: DestinyItemComponent[] }> };
  characterUninstancedItemComponents?: Record<
    string,
    { objectives?: { data?: Record<string, ObjectiveSet> } }
  >;
  itemComponents?: { objectives?: { data?: Record<string, ObjectiveSet> } };
  /** Component 1200: values for {var:hash} placeholders in objective/description text */
  profileStringVariables?: { data?: { integerValuesByHash?: Record<string, number> } };
  characterStringVariables?: {
    data?: Record<string, { integerValuesByHash?: Record<string, number> }>;
  };
}

/** Replace "{var:123}" with the account/character value (dropped if unknown) */
export function fillStringVariables(text: string, values: Record<string, number>): string {
  return text
    .replace(/\{var:(\d+)\}/g, (_, hash: string) =>
      values[hash] !== undefined ? String(values[hash]) : ''
    )
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * Single-step objectives (completionValue 1) often use a plain counter style, which reads
 * as "0"; show them as a checkbox instead.
 */
function objectiveValue(o: PlugObjective, formatted: string): string {
  if ((o.completionValue ?? 0) <= 1 && /^\d+$/.test(formatted)) {
    return o.complete ? 'complete' : 'not complete';
  }
  return formatted;
}

export type QuestKind = 'quest' | 'bounty';

export interface QuestObjective {
  label: string;
  value: string;
  complete: boolean;
}

export interface QuestEntry {
  itemHash: number;
  instanceId?: string;
  characterId: string;
  kind: QuestKind;
  name: string;
  typeName: string;
  description: string;
  questLine?: string;
  step?: number;
  steps?: number;
  questLineDescription?: string;
  objectives: QuestObjective[];
  /** Every visible objective is done (ready to turn in / advance) */
  complete: boolean;
  tracked: boolean;
  expirationDate?: string;
}

function oneLine(text: string): string {
  return text.replace(/\s*\n+\s*/g, ' ').trim();
}

export function collectQuests(
  res: QuestsResponse,
  characterIds: string[],
  manifest: ManifestLookup
): QuestEntry[] {
  const entries: QuestEntry[] = [];
  for (const characterId of characterIds) {
    const uninstanced = res.characterUninstancedItemComponents?.[characterId]?.objectives?.data;
    const vars = {
      ...(res.profileStringVariables?.data?.integerValuesByHash || {}),
      ...(res.characterStringVariables?.data?.[characterId]?.integerValuesByHash || {}),
    };
    const fill = (text: string) => fillStringVariables(oneLine(text), vars);
    for (const item of res.characterInventories?.data?.[characterId]?.items || []) {
      const def = manifest.getItem(item.itemHash);
      if (!def) {
        continue;
      }
      const set = item.itemInstanceId
        ? res.itemComponents?.objectives?.data?.[item.itemInstanceId]
        : uninstanced?.[String(item.itemHash)];
      const raw = set?.objectives || [];
      const isQuest =
        def.itemType === ITEM_TYPE_QUEST_STEP ||
        def.itemType === ITEM_TYPE_QUEST ||
        def.questLine !== undefined;
      const isBounty = def.itemType === ITEM_TYPE_BOUNTY;
      // Other items in the quest buckets only count if they track progress
      if (!isQuest && !isBounty && !(QUEST_BUCKETS.has(item.bucketHash) && raw.length > 0)) {
        continue;
      }

      const objectives: QuestObjective[] = [];
      for (const o of raw) {
        if (o.visible === false) {
          continue;
        }
        const objective = manifest.getObjective?.(o.objectiveHash);
        const value = formatObjectiveValue(o, objective);
        if (value === null) {
          continue;
        }
        objectives.push({
          label: fill(objective?.description || '') || 'Progress',
          value: objectiveValue(o, value),
          complete: Boolean(o.complete),
        });
      }

      const [line, step, steps, lineDescription] = def.questLine || [];
      entries.push({
        itemHash: item.itemHash,
        instanceId: item.itemInstanceId,
        characterId,
        kind: isBounty ? 'bounty' : 'quest',
        name: def.name,
        // "Quest Step" on every quest adds nothing; keep specific types ("Daily Bounty")
        typeName: def.itemTypeDisplayName === 'Quest Step' ? '' : def.itemTypeDisplayName || '',
        description: fill(def.description || ''),
        questLine: line,
        step: step || undefined,
        steps: steps || undefined,
        questLineDescription: lineDescription ? fill(lineDescription) : undefined,
        objectives,
        complete: objectives.length > 0 && objectives.every((o) => o.complete),
        tracked: (item.state & ItemState.Tracked) !== 0,
        expirationDate: item.expirationDate,
      });
    }
  }
  return entries;
}

export interface QuestFilter {
  kind?: 'all' | 'quests' | 'bounties';
  status?: 'all' | 'in_progress' | 'complete';
  name?: string;
}

export function filterQuests(entries: QuestEntry[], filter: QuestFilter): QuestEntry[] {
  const name = filter.name ? normalizeName(filter.name) : undefined;
  return entries.filter((e) => {
    if (filter.kind === 'quests' && e.kind !== 'quest') {
      return false;
    }
    if (filter.kind === 'bounties' && e.kind !== 'bounty') {
      return false;
    }
    if (filter.status === 'complete' && !e.complete) {
      return false;
    }
    if (filter.status === 'in_progress' && e.complete) {
      return false;
    }
    if (
      name &&
      !normalizeName(e.name).includes(name) &&
      !normalizeName(e.questLine || '').includes(name) &&
      // Catalyst quests etc. name the weapon only in the step text
      !normalizeName(e.description).includes(name)
    ) {
      return false;
    }
    return true;
  });
}

function expiry(date: string | undefined, now: number): string {
  if (!date) {
    return '';
  }
  const ms = Date.parse(date) - now;
  if (Number.isNaN(ms)) {
    return '';
  }
  if (ms <= 0) {
    return ' · expired';
  }
  const hours = Math.floor(ms / 3_600_000);
  return hours >= 24
    ? ` · expires in ${Math.floor(hours / 24)}d ${hours % 24}h`
    : ` · expires in ${hours}h ${Math.floor((ms % 3_600_000) / 60_000)}m`;
}

const truncate = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;

export function formatQuest(e: QuestEntry, details: boolean): string {
  const title =
    e.questLine && normalizeName(e.questLine) !== normalizeName(e.name)
      ? `${e.questLine} › ${e.name}`
      : e.questLine || e.name;
  let out = `### ${title}${e.tracked ? ' (tracked)' : ''}\n`;
  const meta: string[] = [];
  if (e.step && e.steps) {
    meta.push(`step ${e.step} of ${e.steps}`);
  }
  if (e.typeName) {
    meta.push(e.typeName);
  }
  if (e.complete) {
    meta.push('**all objectives complete**');
  }
  if (meta.length > 0) {
    out += `_${meta.join(' · ')}_\n`;
  }
  if (details && e.questLineDescription && e.questLineDescription !== e.description) {
    out += `${e.questLineDescription}\n`;
  }
  if (e.description) {
    out += `${details ? e.description : truncate(e.description, 220)}\n`;
  }
  for (const o of e.objectives) {
    out += `- ${o.label}: ${o.value}\n`;
  }
  if (details && e.instanceId) {
    out += `- instance ${e.instanceId}\n`;
  }
  return out;
}

export function formatBounty(e: QuestEntry, now: number): string {
  const progress = e.objectives.map((o) => `${o.label} ${o.value}`).join('; ');
  const kind = e.typeName ? ` (${e.typeName})` : '';
  const done = e.complete ? ' · **ready to turn in**' : '';
  return `- **${e.name}**${kind}${progress ? `: ${progress}` : ''}${done}${expiry(e.expirationDate, now)}\n`;
}

export function formatQuests(
  entries: QuestEntry[],
  options: {
    title: string;
    details: boolean;
    limit: number;
    now?: number;
    characterLabel?: (id: string) => string;
  }
): string {
  const now = options.now ?? Date.now();
  const quests = entries.filter((e) => e.kind === 'quest');
  const bounties = entries.filter((e) => e.kind === 'bounty');
  const ready = entries.filter((e) => e.complete).length;
  let out = `# ${options.title}\n\n`;
  out += `**${quests.length} quest step(s), ${bounties.length} bounty/order(s)**`;
  out += ready > 0 ? ` (${ready} with all objectives complete)\n` : '\n';
  if (entries.length === 0) {
    return out + '\n_Nothing matches._\n';
  }

  // Tracked first, then in-progress, then complete; game order otherwise
  const order = (e: QuestEntry) => (e.tracked ? 0 : e.complete ? 2 : 1);
  const byCharacter = new Set(entries.map((e) => e.characterId)).size > 1;
  let shown = 0;
  const section = (heading: string, list: QuestEntry[], render: (e: QuestEntry) => string) => {
    if (list.length === 0 || shown >= options.limit) {
      return;
    }
    out += `\n## ${heading}\n`;
    let lastCharacter = '';
    for (const e of [...list].sort((a, b) =>
      byCharacter
        ? a.characterId.localeCompare(b.characterId) || order(a) - order(b)
        : order(a) - order(b)
    )) {
      if (shown >= options.limit) {
        break;
      }
      if (byCharacter && e.characterId !== lastCharacter && options.characterLabel) {
        out += `\n**${options.characterLabel(e.characterId)}**\n`;
        lastCharacter = e.characterId;
      }
      out += render(e);
      shown++;
    }
  };
  section('Quests', quests, (e) => `\n${formatQuest(e, options.details)}`);
  section('Bounties & orders', bounties, (e) => formatBounty(e, now));
  if (entries.length > shown) {
    out += `\n_${entries.length - shown} more not shown. Narrow with kind, status or name, or raise limit._\n`;
  }
  return out;
}
