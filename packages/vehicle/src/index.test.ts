import { describe, expect, it } from 'vitest';
import {
  parseDoipVehicleIdentification,
  parseHsfzDiscoveryResponse,
} from './index';

describe('read-only ENET discovery parsers', () => {
  it('extracts a VIN from an HSFZ identification response', () => {
    const response = Buffer.from(
      '000000320011DIAGADR10BMWMACAABBCCDDEEFFBMWVINWBA5U7C00MFA12345',
      'ascii',
    );
    expect(parseHsfzDiscoveryResponse(response)).toEqual({
      vin: 'WBA5U7C00MFA12345',
      protocol: 'hsfz',
    });
  });

  it('extracts a VIN from a DoIP vehicle-identification response', () => {
    const vin = Buffer.from('WBA5U7C00MFA12345', 'ascii');
    const response = Buffer.alloc(25);
    response.set([0x02, 0xfd, 0x00, 0x04, 0x00, 0x00, 0x00, 0x11]);
    response.set(vin, 8);
    expect(parseDoipVehicleIdentification(response)).toEqual({
      vin: vin.toString(),
      protocol: 'doip',
    });
  });

  it('rejects malformed identification payloads', () => {
    expect(
      parseHsfzDiscoveryResponse(Buffer.from('BMWVININVALID')),
    ).toBeUndefined();
    expect(parseDoipVehicleIdentification(Buffer.alloc(25))).toBeUndefined();
  });
});
