import { mkdir, open } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import {
  discoverEnetVehicle,
  readStandardTelemetry,
  type VehicleTelemetry,
} from '@fdl-forge/vehicle';

const DME_ADDRESS = 0x12;
const TESTER_ADDRESS = 0xf4;
const DID_COMMAND_PERCENT = 0x62fd;
const DID_OUTPUT_PERCENT = 0x64fd;
const EXPECTED_POSITIVE_SERVICE = 0x6f;

type Action = 'status' | 'open' | 'close' | 'oem';
type LogWriter = (event: Record<string, unknown>) => Promise<void>;

const COMMANDS: Record<Exclude<Action, 'status'>, Buffer> = {
  open: Buffer.from([0x2f, 0x60, 0xfd, 0x03, 0x03, 0xe8]),
  close: Buffer.from([0x2f, 0x60, 0xfd, 0x03, 0x23, 0x28]),
  oem: Buffer.from([0x2f, 0x60, 0xfd, 0x00]),
};

function usage(): never {
  console.log(`
Usage:
  npm run exhaust:flap -- status
  npm run exhaust:flap -- open  --confirm-parked
  npm run exhaust:flap -- close --confirm-parked
  npm run exhaust:flap -- oem   --confirm-parked

Open/close are temporary DME actuator-test commands, normally released after
about 20 seconds. Run only while stationary, in Park, with the parking brake on.
Keep clear of the hot exhaust and moving flap actuator.
`);
  process.exit(0);
}

function parseArguments(): { action: Action; confirmedParked: boolean } {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) usage();
  const action = args.find((arg) => !arg.startsWith('--')) as
    Action | undefined;
  if (!action || !['status', 'open', 'close', 'oem'].includes(action)) usage();
  const unknown = args.filter(
    (arg) => arg !== action && arg !== '--confirm-parked',
  );
  if (unknown.length) throw new Error(`Unknown option: ${unknown.join(', ')}`);
  return { action, confirmedParked: args.includes('--confirm-parked') };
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

function hex(payload: Buffer): string {
  return payload.toString('hex').toUpperCase();
}

function decodeNegative(response: Buffer): string {
  const codes: Record<number, string> = {
    0x22: 'conditions not correct',
    0x31: 'request out of range / unsupported',
    0x33: 'security access denied',
    0x7e: 'service unavailable in this session',
    0x7f: 'service unavailable in this session',
  };
  const code = response[2] ?? 0;
  return `${codes[code] ?? 'negative response'} (NRC 0x${code.toString(16).padStart(2, '0').toUpperCase()})`;
}

class DmeConnection {
  private socket?: net.Socket;
  private buffered = Buffer.alloc(0);
  private frames: Buffer[] = [];
  private waiter?: () => void;

  constructor(private readonly log: LogWriter) {}

  async connect(host: string): Promise<void> {
    this.socket = net.createConnection({ host, port: 6801 });
    this.socket.on('data', (chunk) => this.onData(chunk));
    await new Promise<void>((resolve, reject) => {
      this.socket!.once('connect', resolve);
      this.socket!.once('error', reject);
    });
    await this.log({ type: 'transport.connected', host, port: 6801 });
  }

  close(): void {
    this.socket?.destroy();
    this.socket = undefined;
  }

  private onData(chunk: Buffer): void {
    this.buffered = Buffer.concat([this.buffered, chunk]);
    while (this.buffered.length >= 6) {
      const frameLength = this.buffered.readUInt32BE(0) + 6;
      if (this.buffered.length < frameLength) return;
      const frame = this.buffered.subarray(0, frameLength);
      this.buffered = this.buffered.subarray(frameLength);
      if (
        frame.readUInt16BE(4) !== 0x0001 ||
        frame.length < 9 ||
        frame[6] !== DME_ADDRESS
      )
        continue;
      const payload = frame.subarray(8);
      this.frames.push(payload);
      void this.log({
        type: 'uds.rx',
        source: '0x12',
        payloadHex: hex(payload),
      });
      this.waiter?.();
    }
  }

  async request(payload: Buffer, timeoutMs = 1_500): Promise<Buffer> {
    if (!this.socket) throw new Error('Not connected');
    await this.log({
      type: 'uds.tx',
      target: '0x12',
      payloadHex: hex(payload),
    });
    this.socket.write(hsfzFrame(DME_ADDRESS, payload));
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const response = this.frames.shift();
      if (response) {
        if (response[0] === 0x7f && response[2] === 0x78) continue;
        return response;
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.max(1, deadline - Date.now()));
        this.waiter = () => {
          clearTimeout(timer);
          this.waiter = undefined;
          resolve();
        };
      });
    }
    throw new Error(`DME timed out for request ${hex(payload)}`);
  }
}

async function makeLogger(): Promise<{
  log: LogWriter;
  logPath: string;
  close: () => Promise<void>;
}> {
  const directory = path.resolve('logs', 'exhaust-flap');
  await mkdir(directory, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const logPath = path.join(directory, `${stamp}.jsonl`);
  const file = await open(logPath, 'wx', 0o600);
  const log: LogWriter = async (event) => {
    await file.appendFile(
      `${JSON.stringify({ timestamp: new Date().toISOString(), ...event })}\n`,
    );
  };
  return { log, logPath, close: () => file.close() };
}

function requirePositiveRead(response: Buffer, did: number): Buffer {
  if (response[0] === 0x7f) throw new Error(decodeNegative(response));
  if (response[0] !== 0x62 || response.readUInt16BE(1) !== did)
    throw new Error(`Unexpected DME response: ${hex(response)}`);
  return response.subarray(3);
}

function percentFromDid(value: Buffer): string {
  if (value.length < 2) return `raw ${hex(value)}`;
  return `${(value.readUInt16BE(0) / 100).toFixed(2)}%`;
}

async function readFlap(connection: DmeConnection): Promise<void> {
  const commanded = requirePositiveRead(
    await connection.request(Buffer.from([0x22, 0x62, 0xfd])),
    DID_COMMAND_PERCENT,
  );
  const output = requirePositiveRead(
    await connection.request(Buffer.from([0x22, 0x64, 0xfd])),
    DID_OUTPUT_PERCENT,
  );
  console.log(`Tester command: ${percentFromDid(commanded)}`);
  console.log(`DME output:     ${percentFromDid(output)}`);
}

async function main(): Promise<void> {
  const { action, confirmedParked } = parseArguments();
  if (action !== 'status' && !confirmedParked)
    throw new Error(
      'Actuation requires --confirm-parked (Park, parking brake on, stationary)',
    );

  const logger = await makeLogger();
  const connection = new DmeConnection(logger.log);
  try {
    const vehicle = await discoverEnetVehicle();
    let telemetry: VehicleTelemetry | undefined;
    let telemetryError: string | undefined;
    try {
      telemetry = await readStandardTelemetry(vehicle.host);
    } catch (error) {
      telemetryError = error instanceof Error ? error.message : String(error);
    }
    await logger.log({
      type: 'preflight',
      action,
      vehicle,
      telemetry,
      telemetryError,
    });
    console.log(`Vehicle: ${vehicle.vin} via ${vehicle.host}`);
    if (telemetry)
      console.log(
        `Speed: ${telemetry.speedKph ?? 'unknown'} km/h | RPM: ${telemetry.rpm ?? 'unknown'} | Voltage: ${telemetry.controlModuleVoltageV?.toFixed(2) ?? 'unknown'} V`,
      );
    else console.log(`Telemetry unavailable: ${telemetryError}`);
    if (action !== 'status' && !telemetry)
      throw new Error(
        `Stationary state could not be verified; refusing actuator control (${telemetryError})`,
      );

    await connection.connect(vehicle.host);
    // These two DIDs are the capability check for the electric flap on MG1/DME8.
    await readFlap(connection);
    if (action === 'status') return;
    if (!telemetry) throw new Error('Telemetry unavailable');
    if (telemetry.speedKph === undefined)
      throw new Error('Speed could not be verified; refusing actuator control');
    if (telemetry.speedKph !== 0)
      throw new Error('Vehicle is moving; refusing actuator control');
    if (
      telemetry.controlModuleVoltageV !== undefined &&
      telemetry.controlModuleVoltageV < 11.8
    )
      throw new Error('Control-module voltage is below 11.8 V');

    const response = await connection.request(COMMANDS[action]);
    if (response[0] === 0x7f) throw new Error(decodeNegative(response));
    if (
      response[0] !== EXPECTED_POSITIVE_SERVICE ||
      response[1] !== 0x60 ||
      response[2] !== 0xfd
    )
      throw new Error(`Unexpected actuation response: ${hex(response)}`);

    console.log(`Accepted: ${action.toUpperCase()} (${hex(response)})`);
    if (action !== 'oem')
      console.log('This one-shot override should expire in about 20 seconds.');
    await readFlap(connection);
  } finally {
    connection.close();
    console.log(`Log: ${logger.logPath}`);
    await logger.close();
  }
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? `Error: ${error.message}` : error);
  process.exitCode = 1;
});
