import dgram from 'node:dgram';
import net from 'node:net';
import { networkInterfaces } from 'node:os';
import type {
  CodingBlob,
  EcuIdentity,
  VehicleIdentity,
  VehicleLiveStatus,
  VehicleTelemetry,
} from '@fdl-forge/shared';

export interface VehicleProvider {
  readonly mode: 'real-readonly';
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  isConnected(): boolean;
  getIdentity(): Promise<VehicleIdentity>;
  getEcus(): Promise<EcuIdentity[]>;
  refreshLiveStatus(): Promise<VehicleLiveStatus>;
  getLiveStatus(): VehicleLiveStatus;
  getTelemetry(): VehicleTelemetry | undefined;
  readCoding(
    ecu: string,
  ): Promise<{ cafdId: string; cafdVersion?: string; blob: CodingBlob }>;
}

export interface EnetDiscoveryResult {
  host: string;
  localAddress: string;
  vin: string;
  protocol: 'hsfz' | 'doip';
  latencyMs: number;
}
const HSFZ_DISCOVERY = Buffer.from('000000000011', 'hex');
const DOIP_VEHICLE_IDENTIFICATION = Buffer.from('02fd000100000000', 'hex');
const VIN_PATTERN = /^[A-HJ-NPR-Z0-9]{17}$/;
const TESTER_ADDRESS = 0xf4;
const FUNCTIONAL_ADDRESS = 0xdf;
const EXPECTED_DME_ADDRESS = 0x12;

function hsfzDiagnosticFrame(target: number, payload: Uint8Array): Buffer {
  const frame = Buffer.alloc(8 + payload.length);
  frame.writeUInt32BE(payload.length + 2, 0);
  frame.writeUInt16BE(0x0001, 4);
  frame[6] = TESTER_ADDRESS;
  frame[7] = target;
  Buffer.from(payload).copy(frame, 8);
  return frame;
}

async function collectObdResponses(
  host: string,
  target: number,
  pids: number[],
  timeoutMs = 700,
): Promise<Map<string, Buffer>> {
  const responses = new Map<string, Buffer>();
  const socket = net.createConnection({ host, port: 6801, timeout: timeoutMs });
  let buffered = Buffer.alloc(0);
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(responses);
    };
    const timer = setTimeout(finish, timeoutMs);
    socket.on('connect', () => {
      for (const pid of pids)
        socket.write(hsfzDiagnosticFrame(target, Uint8Array.of(0x01, pid)));
    });
    socket.on('data', (chunk) => {
      buffered = Buffer.concat([buffered, chunk]);
      while (buffered.length >= 6) {
        const frameLength = buffered.readUInt32BE(0) + 6;
        if (buffered.length < frameLength) break;
        const frame = buffered.subarray(0, frameLength);
        buffered = buffered.subarray(frameLength);
        if (frame.readUInt16BE(4) !== 0x0001 || frame.length < 10) continue;
        const source = frame[6]!;
        const payload = frame.subarray(8);
        if (payload[0] !== 0x41 || payload[1] === undefined) continue;
        responses.set(`${source}:${payload[1]}`, payload);
        if (
          target !== FUNCTIONAL_ADDRESS &&
          pids.length === 1 &&
          source === target &&
          payload[1] === pids[0]
        )
          finish();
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

function pidSupported(support: Map<number, number>, pid: number): boolean {
  const base = Math.floor((pid - 1) / 32) * 32;
  const mask = support.get(base);
  if (mask === undefined) return false;
  const position = pid - base;
  return ((mask >>> (32 - position)) & 1) === 1;
}

export async function readStandardTelemetry(
  host: string,
): Promise<VehicleTelemetry> {
  const functional = await collectObdResponses(
    host,
    FUNCTIONAL_ADDRESS,
    [0x0c],
  );
  if (!functional.has(`${EXPECTED_DME_ADDRESS}:12`))
    throw new Error(
      'Expected DME address 0x12 did not answer the standard RPM query',
    );
  const supportResponses = new Map<string, Buffer>();
  for (const base of [0x00, 0x20, 0x40, 0x60]) {
    const response = await collectObdResponses(host, EXPECTED_DME_ADDRESS, [
      base,
    ]);
    for (const entry of response) supportResponses.set(...entry);
  }
  const support = new Map<number, number>();
  for (const base of [0x00, 0x20, 0x40, 0x60]) {
    const response = supportResponses.get(`${EXPECTED_DME_ADDRESS}:${base}`);
    if (response && response.length >= 6)
      support.set(base, response.readUInt32BE(2));
  }
  const desired = [0x0c, 0x05, 0x0d, 0x42, 0x2f, 0x5c].filter((pid) =>
    pidSupported(support, pid),
  );
  const responses = new Map<string, Buffer>();
  for (const pid of desired) {
    const response = await collectObdResponses(host, EXPECTED_DME_ADDRESS, [
      pid,
    ]);
    for (const entry of response) responses.set(...entry);
  }
  const data = (pid: number) =>
    responses.get(`${EXPECTED_DME_ADDRESS}:${pid}`)?.subarray(2);
  const rpm = data(0x0c),
    coolant = data(0x05),
    speed = data(0x0d),
    voltage = data(0x42),
    fuel = data(0x2f),
    oil = data(0x5c);
  return {
    capturedAt: new Date().toISOString(),
    sourceAddress: '0x12',
    rpm: rpm && rpm.length >= 2 ? rpm.readUInt16BE(0) / 4 : undefined,
    coolantTempC: coolant?.[0] === undefined ? undefined : coolant[0] - 40,
    speedKph: speed?.[0],
    controlModuleVoltageV:
      voltage && voltage.length >= 2
        ? voltage.readUInt16BE(0) / 1000
        : undefined,
    fuelLevelPercent:
      fuel?.[0] === undefined ? undefined : (fuel[0] * 100) / 255,
    oilTempC: oil?.[0] === undefined ? undefined : oil[0] - 40,
  };
}

export function parseHsfzDiscoveryResponse(
  bytes: Uint8Array,
): Pick<EnetDiscoveryResult, 'vin' | 'protocol'> | undefined {
  const text = Buffer.from(bytes).toString('ascii');
  const marker = text.indexOf('BMWVIN');
  if (marker < 0) return undefined;
  const vin = text.slice(marker + 6, marker + 23);
  return VIN_PATTERN.test(vin) ? { vin, protocol: 'hsfz' } : undefined;
}

export function parseDoipVehicleIdentification(
  bytes: Uint8Array,
): Pick<EnetDiscoveryResult, 'vin' | 'protocol'> | undefined {
  if (bytes.length < 25) return undefined;
  const buffer = Buffer.from(bytes);
  const versionValid = (buffer[0]! ^ buffer[1]!) === 0xff;
  if (
    !versionValid ||
    buffer.readUInt16BE(2) !== 0x0004 ||
    buffer.readUInt32BE(4) < 17
  )
    return undefined;
  const vin = buffer.subarray(8, 25).toString('ascii');
  return VIN_PATTERN.test(vin) ? { vin, protocol: 'doip' } : undefined;
}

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

async function discoverOnAddress(
  localAddress: string,
  timeoutMs: number,
): Promise<EnetDiscoveryResult | undefined> {
  const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  const startedAt = performance.now();
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (result?: EnetDiscoveryResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.close();
      resolve(result);
    };
    const timer = setTimeout(() => finish(), timeoutMs);
    socket.on('error', (error) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        socket.close();
        reject(error);
      }
    });
    socket.on('message', (message, remote) => {
      const parsed =
        parseHsfzDiscoveryResponse(message) ??
        parseDoipVehicleIdentification(message);
      if (parsed)
        finish({
          ...parsed,
          host: remote.address,
          localAddress,
          latencyMs: Math.round(performance.now() - startedAt),
        });
    });
    socket.bind(0, localAddress, () => {
      socket.setBroadcast(true);
      socket.send(HSFZ_DISCOVERY, 6811, '169.254.255.255');
      socket.send(DOIP_VEHICLE_IDENTIFICATION, 13400, '169.254.255.255');
    });
  });
}

export async function discoverEnetVehicle(
  timeoutMs = 3_000,
): Promise<EnetDiscoveryResult> {
  const addresses = linkLocalAddresses();
  if (!addresses.length)
    throw new Error(
      'No active link-local ENET interface found. Connect the ENET cable, switch ignition on without starting the engine, and wait for macOS to assign a 169.254.x.x address.',
    );
  const results = await Promise.all(
    addresses.map((address) => discoverOnAddress(address, timeoutMs)),
  );
  const vehicle = results.find((result) => result !== undefined);
  if (!vehicle)
    throw new Error(
      `No BMW ENET/DoIP vehicle responded on ${addresses.join(', ')}. Check cable seating and ignition state.`,
    );
  return vehicle;
}

export class EnetReadOnlyProvider implements VehicleProvider {
  readonly mode = 'real-readonly' as const;
  private discovery?: EnetDiscoveryResult;
  private liveStatus: VehicleLiveStatus = {
    connected: false,
    consecutiveMisses: 0,
  };
  private telemetry?: VehicleTelemetry;
  async connect() {
    this.discovery = await discoverEnetVehicle();
    await this.refreshLiveStatus();
  }
  async disconnect() {
    this.discovery = undefined;
    this.telemetry = undefined;
    this.liveStatus = { connected: false, consecutiveMisses: 0 };
  }
  isConnected() {
    return this.discovery !== undefined;
  }
  async getIdentity(): Promise<VehicleIdentity> {
    if (!this.discovery) throw new Error('ENET vehicle is not connected');
    return { vin: this.discovery.vin };
  }
  async getEcus(): Promise<EcuIdentity[]> {
    if (!this.discovery) throw new Error('ENET vehicle is not connected');
    return [];
  }
  getLiveStatus(): VehicleLiveStatus {
    return { ...this.liveStatus };
  }
  getTelemetry(): VehicleTelemetry | undefined {
    return this.telemetry ? { ...this.telemetry } : undefined;
  }
  async refreshLiveStatus(): Promise<VehicleLiveStatus> {
    if (!this.discovery) return this.getLiveStatus();
    try {
      const refreshed = await discoverEnetVehicle(1_500);
      if (refreshed.vin !== this.discovery.vin)
        throw new Error('A different VIN answered ENET discovery');
      this.discovery = refreshed;
      this.liveStatus = {
        connected: true,
        gatewayHost: refreshed.host,
        localAddress: refreshed.localAddress,
        protocol: refreshed.protocol,
        lastSeenAt: new Date().toISOString(),
        latencyMs: refreshed.latencyMs,
        consecutiveMisses: 0,
      };
      this.telemetry = await readStandardTelemetry(refreshed.host);
    } catch {
      const misses = this.liveStatus.consecutiveMisses + 1;
      this.liveStatus = {
        ...this.liveStatus,
        connected: misses < 3,
        consecutiveMisses: misses,
      };
    }
    return this.getLiveStatus();
  }
  async readCoding(): Promise<never> {
    throw new Error(
      'Live coding-data reads are disabled until ECU identity and BMW diagnostic job support are validated.',
    );
  }
}
