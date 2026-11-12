import { mkdir, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { discoverEnetVehicle, readStandardTelemetry } from '@fdl-forge/vehicle';
import { formatVehicleSnapshot } from './format-vehicle-snapshot';

const TESTER_ADDRESS = 0xf4;
const ECU_CANDIDATES = new Map<number, string>([
  [0x10, 'gateway'],
  [0x12, 'engine'],
  [0x18, 'transmission'],
  [0x30, 'stability-control'],
  [0x40, 'body-domain-controller'],
  [0x60, 'legacy-head-unit'],
  [0x63, 'head-unit'],
  [0x72, 'instrument-cluster'],
  [0x78, 'instrument-cluster-alternate'],
]);

const NAMED_IDENTITY_DIDS = new Map<number, string>([
  [0x1700, 'odometerVariant'],
  [0x558e, 'odometerEngine'],
  [0xd10d, 'odometerPrimary'],
  [0xda23, 'odometerTransmission'],
  [0xf187, 'sparePartNumber'],
  [0xf188, 'softwareNumber'],
  [0xf189, 'softwareVersion'],
  [0xf18a, 'supplierId'],
  [0xf18b, 'manufacturingDate'],
  [0xf18c, 'serialNumber'],
  [0xf190, 'vin'],
  [0xf191, 'hardwareNumber'],
  [0xf197, 'systemName'],
  [0xf19e, 'ecuName'],
]);

const deepScan = process.argv.includes('--deep');
const IDENTITY_DIDS = deepScan
  ? new Map(
      Array.from({ length: 0x80 }, (_, offset) => {
        const did = 0xf180 + offset;
        return [
          did,
          NAMED_IDENTITY_DIDS.get(did) ??
            `did_${did.toString(16).toUpperCase()}`,
        ] as const;
      }),
    )
  : NAMED_IDENTITY_DIDS;

interface UdsResult {
  requestHex: string;
  responseHex?: string;
  negativeResponseCode?: string;
  timedOut?: boolean;
}

interface EcuDump {
  address: string;
  label: string;
  responsive: boolean;
  identity: Record<string, { text?: string; hex: string }>;
  requests: Record<string, UdsResult>;
}

function hsfzFrame(target: number, payload: Buffer): Buffer {
  const frame = Buffer.alloc(8 + payload.length);
  frame.writeUInt32BE(payload.length + 2, 0);
  frame.writeUInt16BE(0x0001, 4);
  frame[6] = TESTER_ADDRESS;
  frame[7] = target;
  payload.copy(frame, 8);
  return frame;
}

function printable(bytes: Buffer): string | undefined {
  const value = [...bytes]
    .map((byte) =>
      byte >= 0x20 && byte <= 0x7e ? String.fromCharCode(byte) : ' ',
    )
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
  return value && /[A-Za-z0-9]/.test(value) ? value : undefined;
}

class ReadOnlyHsfzClient {
  private socket?: net.Socket;
  private buffered = Buffer.alloc(0);
  private frames: Array<{ source: number; payload: Buffer }> = [];
  private waiter?: () => void;

  async connect(host: string): Promise<void> {
    this.socket = net.createConnection({ host, port: 6801 });
    this.socket.on('data', (chunk) => this.onData(chunk));
    await new Promise<void>((resolve, reject) => {
      this.socket!.once('connect', resolve);
      this.socket!.once('error', reject);
    });
  }

  close(): void {
    this.socket?.destroy();
  }

  private onData(chunk: Buffer): void {
    this.buffered = Buffer.concat([this.buffered, chunk]);
    while (this.buffered.length >= 6) {
      const length = this.buffered.readUInt32BE(0) + 6;
      if (this.buffered.length < length) return;
      const frame = this.buffered.subarray(0, length);
      this.buffered = this.buffered.subarray(length);
      if (frame.readUInt16BE(4) !== 0x0001 || frame.length < 9) continue;
      this.frames.push({ source: frame[6]!, payload: frame.subarray(8) });
      this.waiter?.();
    }
  }

  async request(
    target: number,
    payload: Buffer,
    timeoutMs = 650,
  ): Promise<UdsResult> {
    if (!this.socket) throw new Error('HSFZ client is not connected');
    const requestHex = payload.toString('hex').toUpperCase();
    this.socket.write(hsfzFrame(target, payload));
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const index = this.frames.findIndex((frame) => frame.source === target);
      if (index >= 0) {
        const response = this.frames.splice(index, 1)[0]!.payload;
        if (response[0] === 0x7f && response[2] === 0x78) continue;
        return {
          requestHex,
          responseHex: response.toString('hex').toUpperCase(),
          negativeResponseCode:
            response[0] === 0x7f && response[2] !== undefined
              ? `0x${response[2].toString(16).padStart(2, '0').toUpperCase()}`
              : undefined,
        };
      }
      await new Promise<void>((resolve) => {
        const remaining = Math.max(1, deadline - Date.now());
        const timer = setTimeout(resolve, remaining);
        this.waiter = () => {
          clearTimeout(timer);
          this.waiter = undefined;
          resolve();
        };
      });
    }
    return { requestHex, timedOut: true };
  }
}

async function readEcus(host: string): Promise<EcuDump[]> {
  const client = new ReadOnlyHsfzClient();
  await client.connect(host);
  const dumps: EcuDump[] = [];
  try {
    for (const [address, label] of ECU_CANDIDATES) {
      const alive = await client.request(address, Buffer.from([0x3e, 0x00]));
      const responsive = alive.responseHex?.startsWith('7E') ?? false;
      const dump: EcuDump = {
        address: `0x${address.toString(16).padStart(2, '0').toUpperCase()}`,
        label,
        responsive,
        identity: {},
        requests: { testerPresent: alive },
      };
      if (responsive) {
        for (const [did, name] of IDENTITY_DIDS) {
          const result = await client.request(
            address,
            Buffer.from([0x22, did >> 8, did & 0xff]),
          );
          dump.requests[name] = result;
          if (result.responseHex?.startsWith('62')) {
            const response = Buffer.from(result.responseHex, 'hex');
            const value = response.subarray(3);
            dump.identity[name] = {
              text: printable(value),
              hex: value.toString('hex').toUpperCase(),
            };
          }
        }
      }
      dumps.push(dump);
    }
  } finally {
    client.close();
  }
  return dumps;
}

function timestampForPath(date: Date): string {
  return date.toISOString().replace(/[:.]/g, '-');
}

async function main(): Promise<void> {
  console.log('Discovering BMW over ENET...');
  const startedAt = new Date();
  const vehicle = await discoverEnetVehicle();
  console.log(`Found ${vehicle.vin} at ${vehicle.host} (${vehicle.protocol})`);

  console.log('Reading standard live telemetry...');
  let telemetry: Awaited<ReturnType<typeof readStandardTelemetry>> | undefined;
  let telemetryError: string | undefined;
  try {
    telemetry = await readStandardTelemetry(vehicle.host);
  } catch (error) {
    telemetryError = error instanceof Error ? error.message : String(error);
  }

  console.log('Probing known ECU addresses and reading identity DIDs...');
  const ecus = await readEcus(vehicle.host);
  const responsive = ecus.filter((ecu) => ecu.responsive);
  const snapshot = {
    schemaVersion: 1,
    capturedAt: startedAt.toISOString(),
    scan: {
      depth: deepScan ? 'deep-identification' : 'standard-identification',
      ecuAddresses: [...ECU_CANDIDATES.keys()].map(
        (address) => `0x${address.toString(16).padStart(2, '0').toUpperCase()}`,
      ),
      didRange: deepScan ? '0xF180-0xF1FF' : 'named identity DIDs only',
    },
    safety: {
      mode: 'read-only',
      udsServicesSent: ['0x3E TesterPresent', '0x22 ReadDataByIdentifier'],
      explicitlyNotSent: [
        'session changes',
        'security access',
        'writes',
        'routine control',
        'resets',
        'coding',
        'programming',
      ],
    },
    vehicle,
    telemetry,
    telemetryError,
    ecus,
    unavailable: {
      fa: 'Requires a validated BMW job/programming-data stack',
      svt: 'Requires a validated BMW job/programming-data stack',
      cafd: 'Requires ECU inventory plus matching legitimately sourced BMW data',
      ncd: 'Live coding-data reads remain disabled until identity and backup validation are implemented',
    },
  };

  const dumpRoot = path.resolve('dumps');
  const outputDirectory = path.join(
    dumpRoot,
    `${timestampForPath(startedAt)}${deepScan ? '-deep' : ''}`,
  );
  await mkdir(dumpRoot, { recursive: true });
  await mkdir(outputDirectory, { recursive: false });
  await writeFile(
    path.join(outputDirectory, 'vehicle-snapshot.json'),
    `${JSON.stringify(snapshot, null, 2)}\n`,
    { flag: 'wx', mode: 0o600 },
  );
  await writeFile(
    path.join(outputDirectory, 'report.md'),
    formatVehicleSnapshot(snapshot),
    { flag: 'wx', mode: 0o600 },
  );
  const summary = [
    'FDL Forge read-only vehicle dump',
    `Captured: ${startedAt.toISOString()}`,
    `VIN: ${vehicle.vin}`,
    `Gateway: ${vehicle.host}`,
    `Local address: ${vehicle.localAddress}`,
    `Protocol: ${vehicle.protocol}`,
    `Scan depth: ${deepScan ? 'all UDS identification DIDs 0xF180-0xF1FF' : 'named UDS identification DIDs'}`,
    `Responsive known ECUs: ${responsive.length}`,
    ...responsive.map((ecu) => `- ${ecu.address} ${ecu.label}`),
    '',
    'FA/SVT/CAFD/NCD were not read; see vehicle-snapshot.json for reasons.',
  ].join('\n');
  await writeFile(path.join(outputDirectory, 'summary.txt'), `${summary}\n`, {
    flag: 'wx',
    mode: 0o600,
  });
  console.log(`Dump written to ${outputDirectory}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
