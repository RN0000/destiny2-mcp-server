/**
 * Seasonal artifact: account-wide level/points (component 104, profileProgression) plus the
 * per-character tiers with unlocked and active perks (component 202, characterProgressions).
 */
import type { CachedArtifact } from './manifest-cache.js';
import type { ManifestLookup } from './inventory.js';

export interface ArtifactLookup extends ManifestLookup {
  getArtifact?(hash: number): CachedArtifact | undefined;
}

export interface ProgressionComponent {
  level?: number;
  levelCap?: number;
  progressToNextLevel?: number;
  nextLevelAt?: number;
  currentProgress?: number;
}

/** profileProgression.data.seasonalArtifact */
export interface ProfileArtifact {
  artifactHash: number;
  pointsAcquired?: number;
  powerBonus?: number;
  pointProgression?: ProgressionComponent;
  powerBonusProgression?: ProgressionComponent;
}

/** characterProgressions.data[id].seasonalArtifact */
export interface CharacterArtifact {
  artifactHash: number;
  pointsUsed?: number;
  resetCount?: number;
  tiers?: Array<{
    tierHash: number;
    isUnlocked?: boolean;
    pointsToUnlock?: number;
    items: Array<{ itemHash: number; isActive?: boolean; isVisible?: boolean }>;
  }>;
}

export interface ArtifactPerk {
  itemHash: number;
  name: string;
  description: string;
  active: boolean;
}

export interface ArtifactTier {
  title: string;
  unlocked: boolean;
  pointsToUnlock: number;
  perks: ArtifactPerk[];
}

export interface ResolvedArtifact {
  name: string;
  description: string;
  level?: number;
  levelCap?: number;
  progressToNextLevel?: number;
  nextLevelAt?: number;
  pointsAcquired: number;
  pointsUsed: number;
  powerBonus: number;
  resetCount: number;
  tiers: ArtifactTier[];
  activePerks: ArtifactPerk[];
}

export function resolveArtifact(
  profile: ProfileArtifact | undefined,
  character: CharacterArtifact | undefined,
  manifest: ArtifactLookup
): ResolvedArtifact | null {
  const hash = character?.artifactHash ?? profile?.artifactHash;
  if (!hash) {
    return null;
  }
  const def = manifest.getArtifact?.(hash);
  const tiers: ArtifactTier[] = (character?.tiers || []).map((t, i) => ({
    title: def?.tiers[String(t.tierHash)] || `Tier ${i + 1}`,
    unlocked: Boolean(t.isUnlocked),
    pointsToUnlock: t.pointsToUnlock ?? 0,
    perks: t.items
      .filter((item) => item.isVisible !== false)
      .map((item) => {
        const itemDef = manifest.getItem(item.itemHash);
        return {
          itemHash: item.itemHash,
          name: itemDef?.name || `Perk ${item.itemHash}`,
          description: itemDef?.description || '',
          active: Boolean(item.isActive),
        };
      }),
  }));
  const p = profile?.pointProgression;
  return {
    name: def?.name || 'Seasonal Artifact',
    description: def?.description || '',
    level: p?.level,
    levelCap: p?.levelCap,
    progressToNextLevel: p?.progressToNextLevel,
    nextLevelAt: p?.nextLevelAt,
    pointsAcquired: profile?.pointsAcquired ?? 0,
    pointsUsed: character?.pointsUsed ?? 0,
    powerBonus: profile?.powerBonus ?? 0,
    resetCount: character?.resetCount ?? 0,
    tiers,
    activePerks: tiers.flatMap((t) => t.perks.filter((perk) => perk.active)),
  };
}

function perkLine(perk: ArtifactPerk, withDescription: boolean): string {
  const name = perk.active ? `**${perk.name}** (active)` : perk.name;
  // Bungie descriptions contain paragraph breaks; keep each perk on one list line
  const description = perk.description.replace(/\s*\n+\s*/g, ' ').trim();
  return withDescription && description ? `- ${name}: ${description}` : `- ${name}`;
}

export function formatArtifact(
  a: ResolvedArtifact,
  options: { characterLabel: string; activeOnly?: boolean; descriptions?: boolean }
): string {
  const descriptions = options.descriptions ?? true;
  let out = `# ${a.name}\n\n`;
  if (a.description) {
    out += `_${a.description}_\n\n`;
  }
  out += `**Character:** ${options.characterLabel}\n`;
  if (a.level !== undefined) {
    out += `**Artifact level:** ${a.level}${a.levelCap ? `/${a.levelCap}` : ''}`;
    if (a.nextLevelAt && a.levelCap !== undefined && (a.level ?? 0) < a.levelCap) {
      out += ` (${a.progressToNextLevel ?? 0}/${a.nextLevelAt} XP to next)`;
    }
    out += '\n';
  }
  const available = Math.max(0, a.pointsAcquired - a.pointsUsed);
  out += `**Unlock points:** ${a.pointsUsed} used of ${a.pointsAcquired} earned (${available} available)\n`;
  if (a.powerBonus) {
    out += `**Power bonus:** +${a.powerBonus}\n`;
  }
  if (a.resetCount) {
    out += `**Resets:** ${a.resetCount}\n`;
  }

  out += `\n## Active perks (${a.activePerks.length})\n`;
  out +=
    a.activePerks.length > 0
      ? a.activePerks.map((perk) => perkLine({ ...perk, active: false }, descriptions)).join('\n') +
        '\n'
      : '_None selected on this character._\n';

  if (!options.activeOnly) {
    for (const tier of a.tiers) {
      const state = tier.unlocked
        ? 'unlocked'
        : `locked - unlocks after spending ${tier.pointsToUnlock} point(s)`;
      out += `\n## ${tier.title} (${state})\n`;
      out += tier.perks.map((perk) => perkLine(perk, descriptions)).join('\n') + '\n';
    }
  }
  return out;
}
