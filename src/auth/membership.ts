/**
 * Picks the Destiny membership to use for the logged-in Bungie.net user.
 */

export interface DestinyMembership {
  membershipType: number;
  membershipId: string;
  displayName: string;
  crossSaveOverride: number;
  applicableMembershipTypes?: number[];
  bungieGlobalDisplayName?: string;
  bungieGlobalDisplayNameCode?: number;
}

export interface UserMembershipData {
  destinyMemberships: DestinyMembership[];
  primaryMembershipId?: string;
  bungieNetUser?: {
    membershipId: string;
    displayName?: string;
    uniqueName?: string;
    cachedBungieGlobalDisplayName?: string;
    cachedBungieGlobalDisplayNameCode?: number;
  };
}

/**
 * Selection order:
 * 1. Explicit membershipType requested by the caller
 * 2. primaryMembershipId (set when Cross Save is active)
 * 3. A membership whose crossSaveOverride points at itself (the Cross Save primary)
 * 4. The first membership
 */
export function pickPrimaryMembership(
  data: UserMembershipData,
  preferredMembershipType?: number
): DestinyMembership | undefined {
  const memberships = data.destinyMemberships || [];
  if (memberships.length === 0) {
    return undefined;
  }

  if (preferredMembershipType !== undefined) {
    const preferred = memberships.find((m) => m.membershipType === preferredMembershipType);
    if (preferred) {
      // With Cross Save, other platforms' memberships are overridden by the primary one
      if (preferred.crossSaveOverride && preferred.crossSaveOverride !== preferred.membershipType) {
        return (
          memberships.find((m) => m.membershipType === preferred.crossSaveOverride) ?? preferred
        );
      }
      return preferred;
    }
  }

  if (data.primaryMembershipId) {
    const primary = memberships.find((m) => m.membershipId === data.primaryMembershipId);
    if (primary) {
      return primary;
    }
  }

  const crossSavePrimary = memberships.find(
    (m) => m.crossSaveOverride !== 0 && m.crossSaveOverride === m.membershipType
  );
  return crossSavePrimary ?? memberships[0];
}

export function formatBungieName(m: DestinyMembership): string {
  if (m.bungieGlobalDisplayName) {
    const code = m.bungieGlobalDisplayNameCode;
    return code !== undefined
      ? `${m.bungieGlobalDisplayName}#${String(code).padStart(4, '0')}`
      : m.bungieGlobalDisplayName;
  }
  return m.displayName;
}
