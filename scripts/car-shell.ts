import { mkdir, open } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import {
  discoverEnetVehicle,
  readStandardTelemetry,
  type EnetDiscoveryResult,
} from '@fdl-forge/vehicle';

const TESTER_ADDRESS = 0xf4;
const KNOWN_ECUS = new Map<number, string>([
  [0x10, 'gateway'],
  [0x12, 'engine/DME'],
  [0x18, 'transmission'],
  [0x30, 'stability control'],
  [0x40, 'body domain controller'],
  [0x60, 'primary odometer source (provisional module label)'],
  [0x63, 'head unit'],
  [0x78, 'instrument cluster candidate'],
]);

const DID_NAMES = new Map<number, string>([
  [0x1700, 'odometer variant'],
  [0x558e, 'DME odometer'],
  [0xd10d, 'primary odometer'],
  [0xda23, 'transmission odometer'],
  [0xf186, 'active diagnostic session'],
  [0xf187, 'spare part number'],
  [0xf188, 'software number'],
  [0xf189, 'software version'],
  [0xf18a, 'supplier ID'],
  [0xf18b, 'manufacturing date'],
  [0xf18c, 'serial number'],
  [0xf190, 'VIN'],
  [0xf191, 'hardware number'],
  [0xf197, 'system name'],
  [0xf19e, 'ECU name'],
]);

type LogWriter = (event: Record<string, unknown>) => Promise<void>;

function hsfzFrame(target: number, payload: Buffer): Buffer {
  const frame = Buffer.alloc(8 + payload.length);
  frame.writeUInt32BE(payload.length + 2, 0);
  frame.writeUInt16BE(0x0001, 4);
  frame[6] = TESTER_ADDRESS;
  frame[7] = target;
  payload.copy(frame, 8);
  return frame;
}

function hexByte(value: number): string {
  return `0x${value.toString(16).padStart(2, '0').toUpperCase()}`;
}

function printable(bytes: Buffer): string | undefined {
  const text = [...bytes]
    .map((byte) =>
      byte >= 0x20 && byte <= 0x7e ? String.fromCharCode(byte) : ' ',
    )
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
  return text && /[A-Za-z0-9]/.test(text) ? text : undefined;
}

function parseHex(input: string, label: string, maximum: number): number {
  const normalized = input.replace(/^0x/i, '');
  if (!/^[0-9a-f]+$/i.test(normalized))
    throw new Error(`${label} must be hexadecimal`);
  const value = Number.parseInt(normalized, 16);
  if (value > maximum) throw new Error(`${label} is out of range`);
  return value;
}

class ReadOnlyConnection {
  private socket?: net.Socket;
  private buffered = Buffer.alloc(0);
  private frames: Array<{ source: number; payload: Buffer }> = [];
  private waiter?: () => void;

  constructor(private readonly log: LogWriter) {}

  async connect(host: string): Promise<void> {
    this.socket = net.createConnection({ host, port: 6801 });
    this.socket.on('data', (chunk) => this.onData(chunk));
    this.socket.on('error', (error) => {
      void this.log({ type: 'transport.error', message: error.message });
    });
    await new Promise<void>((resolve, reject) => {
      this.socket!.once('connect', resolve);
      this.socket!.once('error', reject);
    });
    await this.log({ type: 'transport.connected', host, port: 6801 });
  }

  close(): void {
    this.socket?.destroy();
    this.socket = undefined;
    this.buffered = Buffer.alloc(0);
    this.frames = [];
    this.waiter = undefined;
  }

  private onData(chunk: Buffer): void {
    this.buffered = Buffer.concat([this.buffered, chunk]);
    while (this.buffered.length >= 6) {
      const length = this.buffered.readUInt32BE(0) + 6;
      if (this.buffered.length < length) return;
      const frame = this.buffered.subarray(0, length);
      this.buffered = this.buffered.subarray(length);
      const frameType = frame.readUInt16BE(4);
      if (frameType !== 0x0001 || frame.length < 9) continue;
      const source = frame[6]!;
      const payload = frame.subarray(8);
      this.frames.push({ source, payload });
      void this.log({
        type: 'uds.rx',
        source: hexByte(source),
        target: hexByte(frame[7]!),
        payloadHex: payload.toString('hex').toUpperCase(),
      });
      this.waiter?.();
    }
  }

  async request(
    target: number,
    payload: Buffer,
    timeoutMs = 1_000,
  ): Promise<Buffer | undefined> {
    if (!this.socket) throw new Error('Not connected');
    if (payload[0] !== 0x22 && payload[0] !== 0x3e)
      throw new Error('Read-only shell permits only UDS 0x22 and 0x3E');
    await this.log({
      type: 'uds.tx',
      source: hexByte(TESTER_ADDRESS),
      target: hexByte(target),
      payloadHex: payload.toString('hex').toUpperCase(),
    });
    this.socket.write(hsfzFrame(target, payload));
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const index = this.frames.findIndex((frame) => frame.source === target);
      if (index >= 0) {
        const response = this.frames.splice(index, 1)[0]!.payload;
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
    await this.log({ type: 'uds.timeout', target: hexByte(target) });
    return undefined;
  }
}

function showHelp(): void {
  console.log(`
Commands:
  help                     Show this help
  vehicle                  Show discovered vehicle and gateway
  telemetry                Read standard RPM/temperature/speed/voltage/fuel data
  ecus                     List known responsive ECU candidates from prior scans
  probe <address>          Send read-only TesterPresent (example: probe 63)
  did <address> <did>      Read one DID with UDS 0x22 (example: did 63 F190)
  known-dids               List useful known read-only DIDs
  log                      Show the current JSONL log path
  quit                     Disconnect and exit

There is deliberately no raw-send, write, reset, routine, security or coding command.
`);
}

function describeResponse(response: Buffer | undefined): string {
  if (!response) return 'No response (timeout)';
  const hex = response.toString('hex').toUpperCase();
  if (response[0] === 0x7f)
    return `Negative response: service ${hexByte(response[1] ?? 0)}, NRC ${hexByte(response[2] ?? 0)} (raw ${hex})`;
  const text = printable(response.subarray(3));
  return `Positive response: ${hex}${text ? ` | text: ${text}` : ''}`;
}

async function makeLogger(): Promise<{
  log: LogWriter;
  logPath: string;
  close: () => Promise<void>;
}> {
  const directory = path.resolve('logs', 'vehicle-shell');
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

async function main(): Promise<void> {
  const logger = await makeLogger();
  let vehicle: EnetDiscoveryResult | undefined;
  const connection = new ReadOnlyConnection(logger.log);
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    console.log('Discovering BMW over ENET...');
    vehicle = await discoverEnetVehicle();
    await logger.log({ type: 'vehicle.discovered', vehicle });
    await connection.connect(vehicle.host);
    console.log(
      `Connected read-only to ${vehicle.vin} at ${vehicle.host} via ${vehicle.protocol.toUpperCase()}.`,
    );
    console.log(`Logging to ${logger.logPath}`);
    showHelp();

    while (true) {
      const line = (await rl.question('bmw-ro> ')).trim();
      if (!line) continue;
      await logger.log({ type: 'shell.command', command: line });
      const [command, ...args] = line.split(/\s+/);
      try {
        if (command === 'quit' || command === 'exit') break;
        if (command === 'help') showHelp();
        else if (command === 'vehicle') console.log(vehicle);
        else if (command === 'log') console.log(logger.logPath);
        else if (command === 'ecus')
          for (const [address, name] of KNOWN_ECUS)
            console.log(`${hexByte(address)}  ${name}`);
        else if (command === 'known-dids')
          for (const [did, name] of DID_NAMES)
            console.log(
              `0x${did.toString(16).padStart(4, '0').toUpperCase()}  ${name}`,
            );
        else if (command === 'telemetry') {
          connection.close();
          const telemetry = await readStandardTelemetry(vehicle.host);
          await logger.log({ type: 'telemetry', telemetry });
          console.log(telemetry);
          if (
            telemetry.controlModuleVoltageV !== undefined &&
            telemetry.controlModuleVoltageV < 10
          )
            console.warn(
              `Low module voltage (${telemetry.controlModuleVoltageV} V): do not code or program the car without a regulated support supply.`,
            );
          await connection.connect(vehicle.host);
        } else if (command === 'probe') {
          if (args.length !== 1) throw new Error('Usage: probe <address>');
          const address = parseHex(args[0]!, 'Address', 0xff);
          console.log(
            describeResponse(
              await connection.request(address, Buffer.from([0x3e, 0x00])),
            ),
          );
        } else if (command === 'did') {
          if (args.length !== 2) throw new Error('Usage: did <address> <did>');
          const address = parseHex(args[0]!, 'Address', 0xff);
          const did = parseHex(args[1]!, 'DID', 0xffff);
          const response = await connection.request(
            address,
            Buffer.from([0x22, did >> 8, did & 0xff]),
          );
          console.log(describeResponse(response));
        } else console.log(`Unknown command: ${command}. Type help.`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await logger.log({ type: 'shell.error', command: line, message });
        console.error(message);
      }
    }
  } finally {
    connection.close();
    rl.close();
    await logger.log({ type: 'shell.closed' });
    await logger.close();
    console.log(`Log saved to ${logger.logPath}`);
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
