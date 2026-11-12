import { appendFile, chmod, mkdir, rename, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  discoverEnetVehicle,
  readStandardTelemetry,
  type EnetDiscoveryResult,
} from '@fdl-forge/vehicle';

const TESTER_ADDRESS = 0xf4;
const MINIMUM_START_VOLTAGE = 10;
const MINIMUM_CONTINUE_VOLTAGE = 10;
const VOLTAGE_CHECK_INTERVAL = 500;
const DEFAULT_RATE_PER_SECOND = 20;
const DEFAULT_ECUS = new Map<number, string>([
  [0x10, 'gateway'],
  [0x12, 'engine-DME'],
  [0x18, 'transmission'],
  [0x30, 'stability-control'],
  [0x40, 'body-domain-controller'],
  [0x60, 'primary-odometer-source'],
  [0x63, 'head-unit'],
  [0x78, 'instrument-cluster-candidate'],
]);

type ResultStatus = 'positive' | 'negative' | 'timeout';

interface ScanResult {
  status: ResultStatus;
  responseHex?: string;
  nrc?: number;
  durationMs: number;
}

interface ScanOptions {
  ecus: number[];
  ratePerSecond: number;
}

function hex(value: number, width: number): string {
  return value.toString(16).padStart(width, '0').toUpperCase();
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
  const text = [...bytes]
    .map((byte) =>
      byte >= 0x20 && byte <= 0x7e ? String.fromCharCode(byte) : ' ',
    )
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
  return text && /[A-Za-z0-9]/.test(text) ? text : undefined;
}

function parseAddress(value: string): number {
  const normalized = value.replace(/^0x/i, '');
  if (!/^[0-9a-f]{1,2}$/i.test(normalized))
    throw new Error(`Invalid ECU address: ${value}`);
  return Number.parseInt(normalized, 16);
}

function parseOptions(): ScanOptions {
  const args = process.argv.slice(2);
  const ecus: number[] = [];
  let ratePerSecond = DEFAULT_RATE_PER_SECOND;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--ecu') {
      const value = args[index + 1];
      if (!value) throw new Error('--ecu requires a hexadecimal address');
      ecus.push(parseAddress(value));
      index += 1;
    } else if (argument === '--rate') {
      const value = Number(args[index + 1]);
      if (!Number.isFinite(value) || value < 1 || value > 50)
        throw new Error('--rate must be between 1 and 50 requests/second');
      ratePerSecond = value;
      index += 1;
    } else if (argument === '--help') {
      console.log(`
Usage: npm run scan:dids -- [--ecu 63] [--rate 20]

Without --ecu, scans every previously confirmed responsive ECU.
Results resume automatically from dumps/did-scan/<VIN>/did-scan.sqlite.
Completed (positive, negative, or timeout) DIDs are never requested again.
`);
      process.exit(0);
    } else throw new Error(`Unknown argument: ${argument}`);
  }
  return {
    ecus: ecus.length ? [...new Set(ecus)] : [...DEFAULT_ECUS.keys()],
    ratePerSecond,
  };
}

class HsfzDidReader {
  private socket?: net.Socket;
  private buffered = Buffer.alloc(0);
  private frames: Array<{ source: number; payload: Buffer }> = [];
  private waiter?: () => void;

  async connect(host: string): Promise<void> {
    this.close();
    this.socket = net.createConnection({ host, port: 6801 });
    this.socket.on('data', (chunk) => this.onData(chunk));
    await new Promise<void>((resolve, reject) => {
      this.socket!.once('connect', resolve);
      this.socket!.once('error', reject);
    });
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
      const frameLength = this.buffered.readUInt32BE(0) + 6;
      if (this.buffered.length < frameLength) return;
      const frame = this.buffered.subarray(0, frameLength);
      this.buffered = this.buffered.subarray(frameLength);
      if (frame.readUInt16BE(4) !== 0x0001 || frame.length < 9) continue;
      this.frames.push({ source: frame[6]!, payload: frame.subarray(8) });
      this.waiter?.();
    }
  }

  async readDid(target: number, did: number): Promise<ScanResult> {
    if (!this.socket) throw new Error('Transport is disconnected');
    const started = performance.now();
    this.socket.write(
      hsfzFrame(target, Buffer.from([0x22, did >> 8, did & 0xff])),
    );
    const deadline = Date.now() + 1_500;
    while (Date.now() < deadline) {
      const index = this.frames.findIndex((frame) => frame.source === target);
      if (index >= 0) {
        const response = this.frames.splice(index, 1)[0]!.payload;
        if (response[0] === 0x7f && response[2] === 0x78) continue;
        const durationMs = Math.round(performance.now() - started);
        if (response[0] === 0x62)
          return {
            status: 'positive',
            responseHex: response.toString('hex').toUpperCase(),
            durationMs,
          };
        if (response[0] === 0x7f)
          return {
            status: 'negative',
            responseHex: response.toString('hex').toUpperCase(),
            nrc: response[2],
            durationMs,
          };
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
    return {
      status: 'timeout',
      durationMs: Math.round(performance.now() - started),
    };
  }
}

function initializeDatabase(database: DatabaseSync): void {
  database.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS scan_result (
      ecu INTEGER NOT NULL,
      did INTEGER NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('positive', 'negative', 'timeout')),
      response_hex TEXT,
      nrc INTEGER,
      printable_text TEXT,
      data_length INTEGER,
      duration_ms INTEGER NOT NULL,
      captured_at TEXT NOT NULL,
      PRIMARY KEY (ecu, did)
    );
    CREATE INDEX IF NOT EXISTS scan_result_status ON scan_result(status);
    CREATE TABLE IF NOT EXISTS scan_metadata (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
}

function resultData(result: ScanResult): Buffer | undefined {
  if (result.status !== 'positive' || !result.responseHex) return undefined;
  const response = Buffer.from(result.responseHex, 'hex');
  return response.length >= 3 ? response.subarray(3) : Buffer.alloc(0);
}

function databaseCounts(database: DatabaseSync, ecu: number) {
  const rows = database
    .prepare(
      'SELECT status, COUNT(*) AS count FROM scan_result WHERE ecu = ? GROUP BY status',
    )
    .all(ecu) as Array<{ status: ResultStatus; count: number }>;
  const counts = { positive: 0, negative: 0, timeout: 0 };
  for (const row of rows) counts[row.status] = Number(row.count);
  return counts;
}

async function writeReports(
  directory: string,
  database: DatabaseSync,
  vehicle: EnetDiscoveryResult,
  ecus: number[],
): Promise<void> {
  const positives = database
    .prepare(
      `SELECT ecu, did, response_hex AS responseHex, printable_text AS printableText,
              data_length AS dataLength, duration_ms AS durationMs, captured_at AS capturedAt
       FROM scan_result WHERE status = 'positive' ORDER BY ecu, did`,
    )
    .all() as Array<Record<string, unknown>>;
  const overview = ecus.map((ecu) => ({
    address: `0x${hex(ecu, 2)}`,
    label: DEFAULT_ECUS.get(ecu) ?? 'user-selected',
    ...databaseCounts(database, ecu),
  }));
  const report = {
    generatedAt: new Date().toISOString(),
    vehicle,
    didRange: '0x0000-0xFFFF',
    service: '0x22 ReadDataByIdentifier only',
    completedResultsAreSkippedOnResume: true,
    overview,
    positives,
  };
  const jsonTemporary = path.join(directory, 'positive-responses.json.tmp');
  await writeFile(jsonTemporary, `${JSON.stringify(report, null, 2)}\n`, {
    mode: 0o600,
  });
  await rename(jsonTemporary, path.join(directory, 'positive-responses.json'));

  const lines = [
    '# Resumable BMW DID scan',
    '',
    `Updated: ${report.generatedAt}`,
    '',
    `VIN: \`${vehicle.vin}\``,
    '',
    'Only UDS service `0x22 ReadDataByIdentifier` is used.',
    '',
    '| ECU | Provisional label | Positive | Negative | Timeout | Remaining |',
    '| --- | --- | ---: | ---: | ---: | ---: |',
    ...overview.map((ecu) => {
      const completed = ecu.positive + ecu.negative + ecu.timeout;
      return `| \`${ecu.address}\` | ${ecu.label} | ${ecu.positive} | ${ecu.negative} | ${ecu.timeout} | ${65_536 - completed} |`;
    }),
    '',
    `Positive responses discovered: **${positives.length}**`,
    '',
    '| ECU | DID | Bytes | Printable preview |',
    '| --- | --- | ---: | --- |',
    ...positives.map(
      (positive) =>
        `| \`0x${hex(Number(positive.ecu), 2)}\` | \`0x${hex(Number(positive.did), 4)}\` | ${positive.dataLength} | ${String(positive.printableText ?? '—').replaceAll('|', '\\|')} |`,
    ),
    '',
  ];
  const markdownTemporary = path.join(directory, 'progress.md.tmp');
  await writeFile(markdownTemporary, `${lines.join('\n')}\n`, { mode: 0o600 });
  await rename(markdownTemporary, path.join(directory, 'progress.md'));
}

async function readVoltage(host: string): Promise<number | undefined> {
  try {
    return (await readStandardTelemetry(host)).controlModuleVoltageV;
  } catch {
    return undefined;
  }
}

async function main(): Promise<void> {
  const options = parseOptions();
  console.log('Discovering BMW over ENET...');
  const vehicle = await discoverEnetVehicle();
  console.log(`Vehicle ${vehicle.vin} at ${vehicle.host}`);
  const initialVoltage = await readVoltage(vehicle.host);
  if (initialVoltage === undefined)
    throw new Error('Could not verify module voltage; scan was not started.');
  console.log(`Module voltage: ${initialVoltage.toFixed(2)} V`);
  if (initialVoltage < MINIMUM_START_VOLTAGE)
    throw new Error(
      `Voltage is below the ${MINIMUM_START_VOLTAGE.toFixed(1)} V start threshold. Connect a regulated support supply, wait for voltage to stabilize, then run the command again.`,
    );

  const directory = path.resolve('dumps', 'did-scan', vehicle.vin);
  await mkdir(directory, { recursive: true });
  const databasePath = path.join(directory, 'did-scan.sqlite');
  const eventLogPath = path.join(directory, 'events.jsonl');
  const database = new DatabaseSync(databasePath);
  initializeDatabase(database);
  await chmod(databasePath, 0o600);
  await appendFile(
    eventLogPath,
    `${JSON.stringify({ timestamp: new Date().toISOString(), type: 'scan.started', ecus: options.ecus.map((ecu) => `0x${hex(ecu, 2)}`), ratePerSecond: options.ratePerSecond, voltage: initialVoltage })}\n`,
    { mode: 0o600 },
  );
  await chmod(eventLogPath, 0o600);

  const insert = database.prepare(`
    INSERT OR IGNORE INTO scan_result
      (ecu, did, status, response_hex, nrc, printable_text, data_length, duration_ms, captured_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const reader = new HsfzDidReader();
  let stopping = false;
  process.once('SIGINT', () => {
    stopping = true;
    console.log(
      '\nStopping after the current request; progress is already saved...',
    );
  });
  const delayMs = Math.ceil(1_000 / options.ratePerSecond);
  let requestsSinceVoltageCheck = 0;

  try {
    await reader.connect(vehicle.host);
    for (const ecu of options.ecus) {
      const completedRows = database
        .prepare('SELECT did FROM scan_result WHERE ecu = ?')
        .all(ecu) as Array<{ did: number }>;
      const completed = new Set(completedRows.map((row) => Number(row.did)));
      console.log(
        `ECU 0x${hex(ecu, 2)} ${DEFAULT_ECUS.get(ecu) ?? ''}: ${completed.size}/65536 already complete`,
      );
      for (let did = 0; did <= 0xffff; did += 1) {
        if (stopping) break;
        if (completed.has(did)) continue;
        let result: ScanResult | undefined;
        for (let attempt = 1; attempt <= 3 && !result; attempt += 1) {
          try {
            result = await reader.readDid(ecu, did);
          } catch (error) {
            await appendFile(
              eventLogPath,
              `${JSON.stringify({ timestamp: new Date().toISOString(), type: 'transport.retry', ecu: `0x${hex(ecu, 2)}`, did: `0x${hex(did, 4)}`, attempt, error: error instanceof Error ? error.message : String(error) })}\n`,
            );
            reader.close();
            await new Promise((resolve) => setTimeout(resolve, 500));
            await reader.connect(vehicle.host);
          }
        }
        if (!result) throw new Error('Transport failed after three retries');
        const data = resultData(result);
        insert.run(
          ecu,
          did,
          result.status,
          result.responseHex ?? null,
          result.nrc ?? null,
          data ? (printable(data) ?? null) : null,
          data?.length ?? null,
          result.durationMs,
          new Date().toISOString(),
        );
        requestsSinceVoltageCheck += 1;
        if (result.status === 'positive') {
          const preview = data ? printable(data) : undefined;
          console.log(
            `+ ECU 0x${hex(ecu, 2)} DID 0x${hex(did, 4)}: ${data?.length ?? 0} bytes${preview ? ` | ${preview}` : ''}`,
          );
          await appendFile(
            eventLogPath,
            `${JSON.stringify({ timestamp: new Date().toISOString(), type: 'did.positive', ecu: `0x${hex(ecu, 2)}`, did: `0x${hex(did, 4)}`, responseHex: result.responseHex, printableText: preview })}\n`,
          );
        }
        if ((did + 1) % 250 === 0) {
          const counts = databaseCounts(database, ecu);
          console.log(
            `ECU 0x${hex(ecu, 2)} through 0x${hex(did, 4)}: +${counts.positive} -${counts.negative} timeout=${counts.timeout}`,
          );
          await writeReports(directory, database, vehicle, options.ecus);
        }
        if (requestsSinceVoltageCheck >= VOLTAGE_CHECK_INTERVAL) {
          reader.close();
          const voltage = await readVoltage(vehicle.host);
          await appendFile(
            eventLogPath,
            `${JSON.stringify({ timestamp: new Date().toISOString(), type: 'voltage.checked', voltage })}\n`,
          );
          if (voltage === undefined || voltage < MINIMUM_CONTINUE_VOLTAGE) {
            stopping = true;
            console.warn(
              `Stopping: module voltage is ${voltage?.toFixed(2) ?? 'unavailable'} V (minimum ${MINIMUM_CONTINUE_VOLTAGE.toFixed(1)} V).`,
            );
          } else {
            console.log(`Voltage check: ${voltage.toFixed(2)} V`);
            await reader.connect(vehicle.host);
          }
          requestsSinceVoltageCheck = 0;
        }
        const elapsed = result.durationMs;
        if (elapsed < delayMs)
          await new Promise((resolve) =>
            setTimeout(resolve, delayMs - elapsed),
          );
      }
      if (stopping) break;
    }
  } finally {
    reader.close();
    await writeReports(directory, database, vehicle, options.ecus);
    await appendFile(
      eventLogPath,
      `${JSON.stringify({ timestamp: new Date().toISOString(), type: 'scan.stopped', resumable: true })}\n`,
    );
    database.close();
    console.log(`Checkpoint database: ${databasePath}`);
    console.log(`Readable progress: ${path.join(directory, 'progress.md')}`);
    console.log(
      'Run the same command to resume without repeating completed DIDs.',
    );
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
