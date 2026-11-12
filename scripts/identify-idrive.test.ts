import { describe, expect, it } from 'vitest';
import { classifyIdrive } from './identify-idrive';

describe('iDrive classification', () => {
  it.each([
    ['MGU22', 'iDrive 8.5'],
    ['HU-H4', 'iDrive 8'],
    ['HU_MGU', 'iDrive 7'],
    ['HU_NBT2', 'iDrive 5 or 6'],
  ])('classifies %s', (hardware, expected) => {
    expect(
      classifyIdrive({ ecuHardwareNumber: hardware }).generation,
    ).toContain(expected);
  });

  it('does not guess from an opaque part number', () => {
    expect(classifyIdrive({ bmwPartNumber: '5A12345' }).confidence).toBe(
      'unknown',
    );
  });
});
