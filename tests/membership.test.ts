import { describe, it, expect } from 'vitest';
import {
  pickPrimaryMembership,
  formatBungieName,
  type DestinyMembership,
} from '../src/auth/membership.js';

const steam: DestinyMembership = {
  membershipType: 3,
  membershipId: '4611686018400000003',
  displayName: 'Guardian',
  crossSaveOverride: 3,
  bungieGlobalDisplayName: 'Guardian',
  bungieGlobalDisplayNameCode: 42,
};
const xbox: DestinyMembership = {
  membershipType: 1,
  membershipId: '4611686018400000001',
  displayName: 'Guardian',
  crossSaveOverride: 3,
};

describe('pickPrimaryMembership', () => {
  it('returns undefined without memberships', () => {
    expect(pickPrimaryMembership({ destinyMemberships: [] })).toBeUndefined();
  });

  it('prefers primaryMembershipId', () => {
    const m = pickPrimaryMembership({
      destinyMemberships: [xbox, steam],
      primaryMembershipId: steam.membershipId,
    });
    expect(m?.membershipType).toBe(3);
  });

  it('falls back to the Cross Save primary (crossSaveOverride === membershipType)', () => {
    expect(pickPrimaryMembership({ destinyMemberships: [xbox, steam] })?.membershipType).toBe(3);
  });

  it('redirects an overridden platform to the Cross Save primary', () => {
    expect(pickPrimaryMembership({ destinyMemberships: [xbox, steam] }, 1)?.membershipType).toBe(3);
  });

  it('honours an explicit platform without Cross Save', () => {
    const psn = { ...xbox, membershipType: 2, membershipId: '2', crossSaveOverride: 0 };
    const pc = { ...steam, crossSaveOverride: 0 };
    expect(pickPrimaryMembership({ destinyMemberships: [pc, psn] }, 2)?.membershipId).toBe('2');
    expect(pickPrimaryMembership({ destinyMemberships: [pc, psn] })?.membershipType).toBe(3);
  });

  it('formats Bungie names with a 4 digit code', () => {
    expect(formatBungieName(steam)).toBe('Guardian#0042');
    expect(formatBungieName(xbox)).toBe('Guardian');
  });
});
