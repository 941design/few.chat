// @vitest-environment node
/**
 * AC-VER-1: pins the library's storage stamp. `CURRENT_CODEC_VERSIONS` (engine state format, `ts-mls` pin) and
 * `ENVELOPE_FORMAT` are what every stored envelope is checked against; a different value makes every existing
 * store `storeIncompatible`. Bumping the library therefore needs this file edited on purpose.
 */
import { describe, expect, it } from 'vitest';
import { CURRENT_CODEC_VERSIONS, ENVELOPE_FORMAT } from '@941design/marmot/storage';

const EXPECTED_CODEC_VERSIONS = {
  engine: 'state.1',
  tsMls: '26afb1d69fd4c5a613b8319610a69e4f4239e5b5',
} as const;
const EXPECTED_ENVELOPE_FORMAT = 1;

const WARNING =
  'The library storage stamp changed. Changing CURRENT_CODEC_VERSIONS or ENVELOPE_FORMAT deprecates every group ' +
  'on every device (each existing store becomes incompatible and is wiped on the next start). Only update the ' +
  'expected values here if that is intended and the upgrade guards (stale-tab wipe guard, deprecation notice) ' +
  'cover the rollout.';

describe('AC-VER-1: library codec version pin', () => {
  it('CURRENT_CODEC_VERSIONS equals the committed expected value', () => {
    expect({ ...CURRENT_CODEC_VERSIONS }, WARNING).toEqual(EXPECTED_CODEC_VERSIONS);
  });

  it('ENVELOPE_FORMAT equals the committed expected value', () => {
    expect(ENVELOPE_FORMAT, WARNING).toBe(EXPECTED_ENVELOPE_FORMAT);
  });

  it('the failure message states that a change deprecates every group on every device', () => {
    expect(WARNING).toContain('deprecates every group on every device');
  });
});
