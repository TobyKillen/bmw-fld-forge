import dgram from 'node:dgram';
import net from 'node:net';
import { networkInterfaces } from 'node:os';

const HSFZ_DISCOVERY = Buffer.from('000000000011', 'hex');
const HEAD_UNIT_ADDRESS = 0x63;
const TESTER_ADDRESS = 0xf4;

// ISO 14229 identification DIDs. Reading them does not change ECU state.
const IDENTITY_DIDS = new Map<number, string>([
  [0xf180, 'bootSoftwareId'],
  [0xf181, 'applicationSoftwareId'],
  [0xf187, 'bmwPartNumber'],
  [0xf188, 'ecuSoftwareNumber'],
  [0xf189, 'ecuSoftwareVersion'],
  [0xf18a, 'systemSupplierId'],
  [0xf18b, 'manufacturingDate'],
  [0xf18c, 'serialNumber'],
  [0xf191, 'ecuHardwareNumber'],
  [0xf197, 'systemName'],
  [0xf19e, 'ecuName'],
]);

type Identification = Record<string, string>;

function linkLocalAddresses(): string[] {
  return Object.values(networkInterfaces())
    .flatMap((addresses) => addresses ?? [])
    .filter(
      (address) =>
        address.family === 'IPv4' &&
        !address.internal &&
        address.address.startsWith('169.254.'),
    )
    .map((address) => address.address);
}

function parseDiscovery(message: Buffer): { vin: string } | undefined {
  const text = message.toString('ascii');
  const marker = text.indexOf('BMWVIN');
  if (marker < 0) return undefined;
  const vin = text.slice(marker + 6, marker + 23);
  return /^[A-HJ-NPR-Z0-9]{17}$/.test(vin) ? { vin } : undefined;
}

async function discoverVehicle(timeoutMs = 3_000): Promise<{
  host: string;
  localAddress: string;
  vin: string;
}> {
  const addresses = linkLocalAddresses();
  if (!addresses.length)
    throw new Error('No active 169.254.x.x ENET interface was found.');

  const attempts = addresses.map(
    (localAddress) =>
      new Promise<
        { host: string; localAddress: string; vin: string } | undefined
      >((resolve, reject) => {
        const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
        let settled = false;
        const finish = (result?: {
          host: string;
          localAddress: string;
          vin: string;
        }) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          socket.close();
          resolve(result);
        };
        const timer = setTimeout(() => finish(), timeoutMs);
        socket.on('error', (error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          socket.close();
          reject(error);
        });
        socket.on('message', (message, remote) => {
          const identity = parseDiscovery(message);
          if (identity)
            finish({ host: remote.address, localAddress, vin: identity.vin });
        });
        socket.bind(0, localAddress, () => {
          socket.setBroadcast(true);
          socket.send(HSFZ_DISCOVERY, 6811, '169.254.255.255');
        });
      }),
  );
  const results = await Promise.all(attempts);
  const vehicle = results.find((result) => result !== undefined);
  if (!vehicle) throw new Error('No BMW answered ENET discovery on UDP 6811.');
  return vehicle;
}

function hsfzFrame(payload: Buffer): Buffer {
  const frame = Buffer.alloc(8 + payload.length);
  frame.writeUInt32BE(payload.length + 2, 0);
  frame.writeUInt16BE(0x0001, 4);
  frame[6] = TESTER_ADDRESS;
  frame[7] = HEAD_UNIT_ADDRESS;
  payload.copy(frame, 8);
  return frame;
}

function printable(bytes: Buffer): string {
  const ascii = [...bytes]
    .map((byte) =>
      byte >= 0x20 && byte <= 0x7e ? String.fromCharCode(byte) : ' ',
    )
    .join('')
    .trim();
  if (ascii && /[A-Za-z0-9]/.test(ascii)) return ascii.replace(/\s+/g, ' ');
  return bytes.toString('hex').toUpperCase();
}

async function readHeadUnitIdentity(
  host: string,
  timeoutMs = 4_000,
): Promise<Identification> {
  const pending = new Set(IDENTITY_DIDS.keys());
  const found: Identification = {};
  const socket = net.createConnection({ host, port: 6801, timeout: timeoutMs });
  let buffered = Buffer.alloc(0);

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(found);
    };
    const timer = setTimeout(finish, timeoutMs);
    socket.on('connect', () => {
      for (const did of pending)
        socket.write(
          hsfzFrame(Buffer.from([0x22, (did >> 8) & 0xff, did & 0xff])),
        );
    });
    socket.on('data', (chunk) => {
      buffered = Buffer.concat([buffered, chunk]);
      while (buffered.length >= 6) {
        const frameLength = buffered.readUInt32BE(0) + 6;
        if (buffered.length < frameLength) break;
        const frame = buffered.subarray(0, frameLength);
        buffered = buffered.subarray(frameLength);
        if (frame.readUInt16BE(4) !== 0x0001 || frame[6] !== HEAD_UNIT_ADDRESS)
          continue;
        const payload = frame.subarray(8);
        if (payload[0] === 0x62 && payload.length >= 4) {
          const did = payload.readUInt16BE(1);
          const name = IDENTITY_DIDS.get(did);
          if (name) found[name] = printable(payload.subarray(3));
          pending.delete(did);
        } else if (payload[0] === 0x7f && payload[1] === 0x22) {
          // A negative response is expected for unsupported identity fields.
        }
        if (!pending.size) finish();
      }
    });
    socket.on('timeout', finish);
    socket.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
  });
}

export function classifyIdrive(identity: Identification): {
  generation: string;
  confidence: 'high' | 'medium' | 'unknown';
  reason: string;
} {
  const evidence = Object.values(identity).join(' ').toUpperCase();
  if (/MGU.?22|HU.?H5/.test(evidence))
    return {
      generation: 'BMW Operating System 8.5 (iDrive 8.5)',
      confidence: 'high',
      reason: 'The head-unit identity identifies MGU22 / HU-H5 hardware.',
    };
  if (/MGU.?21|HU.?H4/.test(evidence))
    return {
      generation: 'BMW Operating System 8 (iDrive 8)',
      confidence: 'high',
      reason: 'The head-unit identity identifies MGU21 / HU-H4 hardware.',
    };
  if (/MGU.?18|HU.?H3|HU.?MGU|\bMGU\b/.test(evidence))
    return {
      generation: 'BMW Operating System 7 (iDrive 7)',
      confidence: 'medium',
      reason: 'The head unit identifies as the original MGU / HU-H3 family.',
    };
  if (/NBT.?EVO|HU.?NBT2/.test(evidence))
    return {
      generation: 'iDrive 5 or 6 (NBT Evo)',
      confidence: 'medium',
      reason:
        'The head unit identifies as NBT Evo; UI/software level separates 5 from 6.',
    };
  return {
    generation: 'Could not determine automatically',
    confidence: 'unknown',
    reason:
      Object.keys(identity).length > 0
        ? 'The ECU answered, but its standard identity fields contain part numbers rather than a head-unit family name.'
        : 'The head unit did not expose the requested standard identity fields.',
  };
}

async function main() {
  console.log('Discovering BMW over ENET (read-only)...');
  const vehicle = await discoverVehicle();
  console.log(`Vehicle: ${vehicle.vin}`);
  console.log(`Gateway: ${vehicle.host} via ${vehicle.localAddress}`);
  console.log('Reading head-unit identity at diagnostic address 0x63...');
  const identity = await readHeadUnitIdentity(vehicle.host);
  const result = classifyIdrive(identity);
  console.log('\nHead-unit identity:');
  if (Object.keys(identity).length)
    for (const [name, value] of Object.entries(identity))
      console.log(`  ${name}: ${value}`);
  else console.log('  No supported identity fields returned');
  console.log(`\nResult: ${result.generation}`);
  console.log(`Confidence: ${result.confidence}`);
  console.log(`Reason: ${result.reason}`);
  if (result.confidence === 'unknown') {
    console.log(
      'Manual check: in iDrive open System settings > Regulatory notes > Head unit and look for MGU, MGU21, or MGU22.',
    );
  }
}

if (import.meta.url === `file://${process.argv[1]}`)
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
