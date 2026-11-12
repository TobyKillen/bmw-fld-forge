import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

interface RequestResult {
  requestHex: string;
  responseHex?: string;
  negativeResponseCode?: string;
  timedOut?: boolean;
}

interface SnapshotEcu {
  address: string;
  label: string;
  responsive: boolean;
  identity: Record<string, { text?: string; hex: string }>;
  requests: Record<string, RequestResult>;
}

interface VehicleSnapshotFile {
  capturedAt: string;
  scan?: { depth?: string; didRange?: string };
  safety: {
    mode: string;
    udsServicesSent: string[];
    explicitlyNotSent: string[];
  };
  vehicle: {
    vin: string;
    protocol: string;
    host: string;
    localAddress: string;
    latencyMs: number;
  };
  telemetry?: Record<string, unknown>;
  telemetryError?: string;
  ecus: SnapshotEcu[];
  unavailable: Record<string, string>;
}

const FIELD_NAMES: Record<string, string> = {
  odometerVariant: 'Odometer variant',
  odometerEngine: 'DME odometer',
  odometerPrimary: 'Primary odometer record',
  odometerTransmission: 'Transmission odometer',
  did_F186: 'Active diagnostic session',
  sparePartNumber: 'Spare part number',
  softwareNumber: 'Software number',
  softwareVersion: 'Software version',
  supplierId: 'Supplier ID',
  manufacturingDate: 'Manufacturing date (raw)',
  serialNumber: 'Serial number',
  vin: 'VIN',
  hardwareNumber: 'Hardware number',
  systemName: 'System name',
  ecuName: 'ECU name',
};

const TELEMETRY_NAMES: Record<string, string> = {
  capturedAt: 'Captured',
  sourceAddress: 'Source ECU',
  rpm: 'Engine speed',
  coolantTempC: 'Coolant temperature',
  oilTempC: 'Oil temperature',
  speedKph: 'Vehicle speed',
  controlModuleVoltageV: 'Module voltage',
  fuelLevelPercent: 'Fuel level',
};

const NRC_NAMES: Record<string, string> = {
  '0x11': 'Service not supported',
  '0x12': 'Sub-function not supported',
  '0x13': 'Invalid length or format',
  '0x22': 'Conditions not correct',
  '0x31': 'Request out of range / DID unsupported',
  '0x33': 'Security access denied',
  '0x7E': 'Sub-function unavailable in current session',
  '0x7F': 'Service unavailable in current session',
};

function escapeCell(value: unknown): string {
  return String(value ?? '—')
    .replaceAll('|', '\\|')
    .replaceAll('\n', '<br>');
}

function displayValue(key: string, value: unknown): string {
  if (value === undefined || value === null) return '—';
  if (typeof value === 'number') {
    if (key === 'coolantTempC' || key === 'oilTempC') return `${value} °C`;
    if (key === 'speedKph') return `${value} km/h`;
    if (key === 'controlModuleVoltageV') return `${value} V`;
    if (key === 'fuelLevelPercent') return `${value.toFixed(1)}%`;
    if (key === 'rpm') return `${value} RPM`;
  }
  return String(value);
}

function decodedIdentityValue(
  key: string,
  value: { text?: string; hex: string },
): string {
  if (key === 'odometerPrimary' && value.hex.length >= 8) {
    const first = Number.parseInt(value.hex.slice(0, 8), 16);
    const second =
      value.hex.length >= 16
        ? Number.parseInt(value.hex.slice(8, 16), 16)
        : undefined;
    return second === undefined
      ? `${first.toLocaleString('en-GB')} km`
      : `${first.toLocaleString('en-GB')} km (duplicate: ${second.toLocaleString('en-GB')} km)`;
  }
  if (key === 'odometerVariant' || key === 'odometerEngine')
    return `${Number.parseInt(value.hex, 16).toLocaleString('en-GB')} km`;
  if (key === 'odometerTransmission')
    return `${(Number.parseInt(value.hex, 16) * 8).toLocaleString('en-GB')} km (8 km resolution)`;
  if (key === 'did_F186' && value.hex === '01') return 'Default session';
  if (key === 'manufacturingDate' && /^\d{6}$/.test(value.hex))
    return `20${value.hex.slice(0, 2)}-${value.hex.slice(2, 4)}-${value.hex.slice(4, 6)}`;
  if (key === 'vin' && /^0+$/.test(value.hex)) return 'Not stored (all zeroes)';
  return value.text ?? '—';
}

function requestCounts(ecu: SnapshotEcu) {
  const requests = Object.values(ecu.requests);
  return {
    positive: requests.filter((request) =>
      request.responseHex?.startsWith('62'),
    ).length,
    negative: requests.filter((request) => request.negativeResponseCode).length,
    timeout: requests.filter((request) => request.timedOut).length,
  };
}

function negativeSummary(ecu: SnapshotEcu): string[] {
  const counts = new Map<string, number>();
  for (const request of Object.values(ecu.requests)) {
    if (request.negativeResponseCode)
      counts.set(
        request.negativeResponseCode,
        (counts.get(request.negativeResponseCode) ?? 0) + 1,
      );
  }
  return [...counts.entries()].map(
    ([code, count]) =>
      `- \`${code}\` — ${NRC_NAMES[code] ?? 'Unknown response code'}: ${count}`,
  );
}

export function formatVehicleSnapshot(snapshot: VehicleSnapshotFile): string {
  const lines: string[] = [
    '# BMW read-only vehicle snapshot',
    '',
    '> This report is a readable view of `vehicle-snapshot.json`. The JSON file remains the authoritative raw capture.',
    '',
    '## Overview',
    '',
    '| Field | Value |',
    '| --- | --- |',
    `| Captured | ${escapeCell(snapshot.capturedAt)} |`,
    `| VIN | \`${escapeCell(snapshot.vehicle.vin)}\` |`,
    `| Protocol | ${escapeCell(snapshot.vehicle.protocol.toUpperCase())} |`,
    `| Gateway | \`${escapeCell(snapshot.vehicle.host)}\` |`,
    `| Laptop address | \`${escapeCell(snapshot.vehicle.localAddress)}\` |`,
    `| Discovery latency | ${escapeCell(snapshot.vehicle.latencyMs)} ms |`,
    `| Scan depth | ${escapeCell(snapshot.scan?.depth ?? 'standard')} |`,
    `| DID scope | ${escapeCell(snapshot.scan?.didRange ?? 'named identity DIDs')} |`,
    '',
    '## Telemetry',
    '',
  ];

  if (snapshot.telemetry) {
    lines.push('| Measurement | Value |', '| --- | --- |');
    for (const [key, value] of Object.entries(snapshot.telemetry))
      lines.push(
        `| ${escapeCell(TELEMETRY_NAMES[key] ?? key)} | ${escapeCell(displayValue(key, value))} |`,
      );
  } else {
    lines.push(
      `Telemetry unavailable: ${snapshot.telemetryError ?? 'unknown reason'}`,
    );
  }

  lines.push(
    '',
    '## ECU overview',
    '',
    '| Address | Provisional label | Status | Positive | Negative | Timeouts |',
    '| --- | --- | --- | ---: | ---: | ---: |',
  );
  for (const ecu of snapshot.ecus) {
    const counts = requestCounts(ecu);
    lines.push(
      `| \`${ecu.address}\` | ${escapeCell(ecu.label)} | ${ecu.responsive ? 'Responsive' : 'No response'} | ${counts.positive} | ${counts.negative} | ${counts.timeout} |`,
    );
  }

  for (const ecu of snapshot.ecus.filter((candidate) => candidate.responsive)) {
    lines.push(
      '',
      `## ${ecu.address} — ${ecu.label}`,
      '',
      '### Identity fields',
      '',
    );
    const identities = Object.entries(ecu.identity);
    if (!identities.length) lines.push('No positive identity responses.');
    else {
      lines.push(
        '| DID/field | Decoded value | Raw hex |',
        '| --- | --- | --- |',
      );
      for (const [key, value] of identities)
        lines.push(
          `| ${escapeCell(FIELD_NAMES[key] ?? key.replace('did_', 'DID 0x'))} | ${escapeCell(decodedIdentityValue(key, value))} | \`${value.hex}\` |`,
        );
    }
    const negative = negativeSummary(ecu);
    if (negative.length)
      lines.push(
        '',
        '<details>',
        '<summary>Rejected/unsupported requests</summary>',
        '',
        ...negative,
        '',
        '</details>',
      );
  }

  lines.push(
    '',
    '## Safety boundary',
    '',
    `Mode: **${escapeCell(snapshot.safety.mode)}**`,
    '',
    `Services sent: ${snapshot.safety.udsServicesSent.map((value) => `\`${value}\``).join(', ')}`,
    '',
    `Not sent: ${snapshot.safety.explicitlyNotSent.join(', ')}.`,
    '',
    '## Data not available',
    '',
    '| Data | Reason |',
    '| --- | --- |',
  );
  for (const [name, reason] of Object.entries(snapshot.unavailable))
    lines.push(`| ${name.toUpperCase()} | ${escapeCell(reason)} |`);
  lines.push('');
  return `${lines.join('\n')}\n`;
}

async function findSnapshots(): Promise<string[]> {
  const dumpRoot = path.resolve('dumps');
  const entries = await readdir(dumpRoot, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(dumpRoot, entry.name, 'vehicle-snapshot.json'));
}

async function main(): Promise<void> {
  const requested = process.argv.slice(2);
  const files = requested.length
    ? requested.map((file) => path.resolve(file))
    : await findSnapshots();
  for (const file of files) {
    const snapshot = JSON.parse(
      await readFile(file, 'utf8'),
    ) as VehicleSnapshotFile;
    const output = path.join(path.dirname(file), 'report.md');
    await writeFile(output, formatVehicleSnapshot(snapshot), { mode: 0o600 });
    console.log(`Wrote ${output}`);
  }
}

if (fileURLToPath(import.meta.url) === path.resolve(process.argv[1] ?? ''))
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
