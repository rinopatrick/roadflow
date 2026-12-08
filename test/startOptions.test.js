// New-city setup seam: one explicit options record drives terrain, rules and inventory.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { normaliseNewGameOptions } from '../src/startScreen.js';

describe('new-game options', () => {
  it('keeps a valid profile, numeric seed and difficulty together', () => {
    assert.deepEqual(
      normaliseNewGameOptions({ seedText: '42', profile: 'river', difficulty: 'hard' }),
      { seed: 42, profile: 'river', difficulty: 'hard' },
    );
  });

  it('falls back explicitly rather than inventing invalid profile or difficulty rules', () => {
    assert.deepEqual(
      normaliseNewGameOptions({ seedText: 'not-a-number', profile: 'moon', difficulty: 'lunatic', fallbackSeed: 7 }),
      { seed: 7, profile: 'plains', difficulty: 'normal' },
    );
  });
});
