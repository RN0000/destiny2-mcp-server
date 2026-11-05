/**
 * Quests/bounties: objectives from instanced (itemComponents) and uninstanced
 * (characterUninstancedItemComponents) items, quest-line steps, string variables,
 * filters and formatting.
 */
import { describe, it, expect } from 'vitest';
import {
  collectQuests,
  fillStringVariables,
  filterQuests,
  formatQuests,
  type QuestsResponse,
} from '../src/services/quests.js';
import type { ManifestLookup } from '../src/services/inventory.js';
import type { CachedItemDefinition } from '../src/services/manifest-cache.js';
import type { DestinyItemComponent } from '../src/types/index.js';

const def = (hash: number, name: string, extra: Partial<CachedItemDefinition>) =>
  ({
    hash,
    name,
    description: '',
    itemType: 0,
    itemSubType: 0,
    tierType: 0,
    ...extra,
  }) as CachedItemDefinition;
const defs = [
  def(1, 'REVISION 7.2.2', {
    itemType: 12,
    itemTypeDisplayName: 'Quest Step',
    description: 'Calibrate data while using\nLorentz Driver.',
    questLine: ['REVISION 7.2.2', 2, 3, 'Banshee-44 has spare jump drive components.'],
  }),
  def(2, 'From Zero…', {
    itemType: 12,
    itemTypeDisplayName: 'Quest Step',
    description: 'Defeat Shadow Legionary Trask.',
    questLine: ['Legacy: Shadowkeep', 3, 4, ''],
  }),
  def(3, 'Hacker’s Paradise', { itemType: 26, itemTypeDisplayName: 'Daily Bounty' }),
  def(4, 'Tools of the Trade', { itemType: 26, itemTypeDisplayName: 'Weekly Bounty' }),
  def(5, 'Kinetic Weapon', { itemType: 3 }),
];
const objectives: Record<number, [string, number, number]> = {
  11: ['Calibration data generated', 1, 1],
  12: ['Guardians defeated', 1, 1],
  13: ['Hidden counter', 8, 8],
  21: ['Defeated Trask', 6, 6],
  31: ['Waves cleared', 1, 1],
  41: ['{var:999} Points', 6, 6],
};
const manifest: ManifestLookup = {
  getItem: (h) => defs.find((d) => d.hash === h),
  getObjective: (h) =>
    objectives[h]
      ? {
          description: objectives[h][0],
          inProgressValueStyle: objectives[h][1],
          completedValueStyle: objectives[h][2],
        }
      : undefined,
};

const item = (itemHash: number, extra: Partial<DestinyItemComponent> = {}) =>
  ({ itemHash, quantity: 1, bucketHash: 1345459588, state: 0, ...extra }) as DestinyItemComponent;

const res: QuestsResponse = {
  characterInventories: {
    data: {
      A: {
        items: [
          item(1, { state: 2 }), // tracked, uninstanced
          item(2, { itemInstanceId: '200' }), // instanced quest step
          item(3, { itemInstanceId: '300', expirationDate: '2026-11-07T12:00:00Z' }),
          item(4),
          item(5, { bucketHash: 1498876634 }), // a weapon: ignored
        ],
      },
      B: { items: [item(3, { itemInstanceId: '301' })] },
    },
  },
  characterUninstancedItemComponents: {
    A: {
      objectives: {
        data: {
          '1': {
            objectives: [
              { objectiveHash: 11, progress: 200, completionValue: 200, complete: true },
              { objectiveHash: 12, progress: 0, completionValue: 50, complete: false },
              { objectiveHash: 13, progress: 5, completionValue: 9, visible: false },
            ],
          },
          '4': { objectives: [{ objectiveHash: 41, progress: 0, completionValue: 1 }] },
        },
      },
    },
  },
  itemComponents: {
    objectives: {
      data: {
        '200': { objectives: [{ objectiveHash: 21, progress: 0, completionValue: 1 }] },
        '300': {
          objectives: [{ objectiveHash: 31, progress: 10, completionValue: 10, complete: true }],
        },
        '301': { objectives: [{ objectiveHash: 31, progress: 3, completionValue: 10 }] },
      },
    },
  },
  profileStringVariables: { data: { integerValuesByHash: { '999': 300000 } } },
};

const entries = collectQuests(res, ['A'], manifest);
const byName = (n: string) => entries.find((e) => e.name === n)!;

describe('collectQuests', () => {
  it('collects quest steps and bounties, ignoring other items', () => {
    expect(entries.map((e) => `${e.kind}:${e.name}`)).toEqual([
      'quest:REVISION 7.2.2',
      'quest:From Zero…',
      'bounty:Hacker’s Paradise',
      'bounty:Tools of the Trade',
    ]);
  });

  it('reads uninstanced progress by item hash and hides invisible objectives', () => {
    const q = byName('REVISION 7.2.2');
    expect(q.objectives).toEqual([
      { label: 'Calibration data generated', value: '200/200 (complete)', complete: true },
      { label: 'Guardians defeated', value: '0/50', complete: false },
    ]);
    expect(q).toMatchObject({ tracked: true, step: 2, steps: 3, complete: false, typeName: '' });
    expect(q.description).toBe('Calibrate data while using Lorentz Driver.');
  });

  it('reads instanced progress by instance id and shows single-step counters as checkboxes', () => {
    expect(byName('From Zero…').objectives[0].value).toBe('not complete');
    expect(byName('Hacker’s Paradise')).toMatchObject({ complete: true, typeName: 'Daily Bounty' });
  });

  it('fills {var:hash} placeholders from string variables', () => {
    expect(byName('Tools of the Trade').objectives[0].label).toBe('300000 Points');
    expect(fillStringVariables('{var:1} Points', {})).toBe('Points');
  });

  it('keeps characters apart', () => {
    const both = collectQuests(res, ['A', 'B'], manifest).filter((e) => e.itemHash === 3);
    expect(both.map((e) => [e.characterId, e.complete])).toEqual([
      ['A', true],
      ['B', false],
    ]);
  });
});

describe('filterQuests', () => {
  const names = (f: Parameters<typeof filterQuests>[1]) =>
    filterQuests(entries, f).map((e) => e.name);

  it('filters by kind and status', () => {
    expect(names({ kind: 'bounties' })).toEqual(['Hacker’s Paradise', 'Tools of the Trade']);
    expect(names({ status: 'complete' })).toEqual(['Hacker’s Paradise']);
    expect(names({ kind: 'quests', status: 'in_progress' })).toEqual([
      'REVISION 7.2.2',
      'From Zero…',
    ]);
  });

  it('matches name, quest line, or step text', () => {
    expect(names({ name: 'shadowkeep' })).toEqual(['From Zero…']);
    expect(names({ name: 'lorentz' })).toEqual(['REVISION 7.2.2']);
  });
});

describe('formatQuests', () => {
  const now = Date.parse('2026-11-06T09:30:00Z');

  it('shows quest line, step, objectives and bounty expiry, tracked first', () => {
    const text = formatQuests(entries, { title: 'Quests', details: false, limit: 50, now });
    expect(text).toContain(
      '**2 quest step(s), 2 bounty/order(s)** (1 with all objectives complete)'
    );
    expect(text).toContain(
      '### REVISION 7.2.2 (tracked)\n_step 2 of 3_\nCalibrate data while using Lorentz Driver.\n- Calibration data generated: 200/200 (complete)\n- Guardians defeated: 0/50\n'
    );
    expect(text).toContain('### Legacy: Shadowkeep › From Zero…\n_step 3 of 4_');
    expect(text).toContain(
      '- **Hacker’s Paradise** (Daily Bounty): Waves cleared 10/10 (complete) · **ready to turn in** · expires in 1d 2h'
    );
    expect(text).not.toContain('Banshee-44');
  });

  it('details add the quest-line description; limit truncates', () => {
    const detailed = formatQuests(entries, { title: 'Q', details: true, limit: 50, now });
    expect(detailed).toContain('Banshee-44 has spare jump drive components.');
    const short = formatQuests(entries, { title: 'Q', details: false, limit: 1, now });
    expect(short).toContain('_3 more not shown.');
  });

  it('groups by character when several are included', () => {
    const all = collectQuests(res, ['A', 'B'], manifest).filter((e) => e.kind === 'bounty');
    const text = formatQuests(all, {
      title: 'Q',
      details: false,
      limit: 50,
      now,
      characterLabel: (id) => `Char ${id}`,
    });
    expect(text.indexOf('**Char A**')).toBeLessThan(text.indexOf('**Char B**'));
  });
});
