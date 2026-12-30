# BMW FDL Forge

BMW FDL Forge is an experimental, local-first toolkit for inspecting a BMW over an ENET cable. It combines a browser dashboard with focused command-line tools for vehicle discovery, standard telemetry, read-only UDS exploration, resumable DID scanning and a guarded exhaust-flap actuator test for supported Bosch MG1/DME8 vehicles.

This is an independent community project. It is not affiliated with, endorsed by or supported by BMW AG, BimmerCode, MG Flasher or any tuning vendor.

> [!WARNING]
> Diagnostic and actuator commands can affect a real vehicle. Use this software only on a vehicle you own or have explicit permission to diagnose. Keep the vehicle stationary in Park with the parking brake applied, maintain adequate battery voltage and remain clear of hot or moving components. You assume all risk.

## Project status

The project is early-stage research software, not a production coding suite.

Implemented:

- BMW ENET discovery over link-local Ethernet
- HSFZ transport to the vehicle gateway
- Standard DME telemetry: RPM, road speed, coolant and oil temperatures, module voltage and fuel level when advertised by the DME
- Local Next.js dashboard and Fastify bridge
- Read-only ECU identity snapshots
- Interactive read-only UDS shell restricted to `ReadDataByIdentifier` and `TesterPresent`
- Persistent, resumable 16-bit DID scanning backed by SQLite
- Human-readable snapshot and scan reports
- Guarded, temporary exhaust-flap actuator commands for a compatible electric flap
- Coding definition validation, diffing and immutable-backup foundations

Not implemented or deliberately disabled:

- General-purpose raw packet transmission from the web UI
- Live FDL/NCD coding reads or writes
- Firmware flashing or DME unlocking
- Security-access bypasses
- Key, immobilizer or mileage modification
- Fault clearing from the dashboard
- Safety-system or emissions-system defeat features

The community coding definitions included in this repository are marked `writable: false`. A matched definition is not authorization to write it to a car.

## Requirements

- Node.js 24 or newer
- npm 11 or newer
- A BMW-compatible ENET cable
- A supported vehicle with ENET diagnostics
- macOS or Linux is currently the best-tested host environment

No BMW diagnostic data files are distributed with this repository. If future EDIABAS integration requires proprietary BMW data, users must obtain it legitimately and it must remain outside this repository.

## Connecting the vehicle

1. Park safely, select Park and apply the parking brake.
2. Connect the ENET cable to the vehicle's OBD port and the laptop.
3. Switch the ignition on. Starting the engine is not normally necessary for read-only discovery, although it may be useful for live telemetry.
4. Wait for the wired interface to receive a link-local `169.254.x.x` address.
5. Disable VPN or firewall rules that block link-local broadcast traffic if discovery fails.

Do not manually configure a gateway or DNS server on the ENET interface. The vehicle and laptop communicate directly over the link-local network.

## Installation

```bash
git clone https://github.com/TobyKillen/bmw-fld-forge.git
cd bmw-fld-forge
npm ci
```

For local development:

```bash
npm run dev
```

Open `http://127.0.0.1:3100`. The bridge listens only on `127.0.0.1:8787`; it is not exposed to the LAN. Click **Connect vehicle** in the dashboard.

Run only the bridge with:

```bash
npm run bridge
```

## Command-line tools

### Vehicle snapshot

Read known identity DIDs from the configured ECU candidates and generate JSON, Markdown and text reports:

```bash
npm run dump:vehicle
```

Read the wider `0xF180`–`0xF1FF` identity range:

```bash
npm run dump:vehicle:full
```

Format an existing snapshot again:

```bash
npm run format:snapshot -- dumps/<snapshot>/vehicle-snapshot.json
```

### Identify the iDrive head unit

```bash
npm run identify:idrive
```

This queries standard identity fields at the configured head-unit diagnostic address. A missing response is reported as unsupported or unavailable; the tool does not guess a head-unit version.

### Read-only interactive shell

```bash
npm run car:shell
```

The shell supports vehicle information, standard telemetry, `TesterPresent` probes and individual DID reads. It deliberately rejects raw sends, writes, resets, routines, security access and coding commands.

Useful commands inside the shell:

```text
vehicle
telemetry
ecus
probe 12
did 12 F190
known-dids
log
quit
```

### Persistent DID scan

Scan all 65,536 DID values on the known responsive ECU set:

```bash
npm run scan:dids
```

Limit the scan to one ECU or lower the request rate:

```bash
npm run scan:dids -- --ecu 12 --rate 10
```

Each positive response, negative response and timeout is committed to SQLite as it is received. Restarting the same scan resumes from the first unfinished DID instead of repeating completed addresses. Press `Ctrl+C` once for a clean stop after the current request.

Full-range scanning is noisy and can take a long time. A positive response only proves that a DID exists and returned bytes; it does not establish the meaning, units or scaling of those bytes.

### Exhaust-flap status and temporary control

Check whether a compatible DME exposes the electric-flap measurement DIDs:

```bash
npm run exhaust:flap -- status
```

Send a one-shot command:

```bash
npm run exhaust:flap -- open --confirm-parked
npm run exhaust:flap -- close --confirm-parked
npm run exhaust:flap -- oem --confirm-parked
```

The script targets only the DME address used by this transport implementation, verifies electric-flap capability, requires a positively verified speed of zero, checks module voltage and validates the UDS response. Open and Close are temporary actuator-test overrides which the DME normally releases after about 20 seconds. OEM returns control immediately.

The implementation uses BMW's `InputOutputControlByIdentifier` service and the `EL_AGK` control identifier documented by independent community research:

| Action | UDS payload | Meaning |
| --- | --- | --- |
| Open | `2F 60 FD 03 03 E8` | Short-term adjustment to 10% |
| Close | `2F 60 FD 03 23 28` | Short-term adjustment to 90% |
| OEM | `2F 60 FD 00` | Return control to the ECU |

These values are not assumed to work on every DME variant. If the capability reads or positive-response validation fail, the script stops.

## Understanding UDS results

Common responses produced by the read-only tools:

| Result | Meaning |
| --- | --- |
| `62 …` | Positive `ReadDataByIdentifier` response; data was returned |
| `6F …` | Positive `InputOutputControlByIdentifier` response |
| `7F 22 31` | DID unsupported or request out of range |
| `7F 22 33` | Security access required |
| `7F 22 22` | Current vehicle conditions are unsuitable |
| `7F 22 7E/7F` | Service unavailable in the current diagnostic session |
| `7F 22 78` | Response pending; the ECU needs more time |
| Timeout | No usable response arrived before the deadline |

A positive response does not make arbitrary bytes self-describing. Correct interpretation still requires a trusted diagnostic definition for the precise ECU software variant.

## Data privacy

Generated diagnostic files can contain sensitive vehicle information, including:

- the full VIN
- laptop and gateway IP addresses
- timestamps and telemetry
- ECU serial, hardware and software identifiers
- fault or diagnostic data
- raw responses that may contain identifiers not yet recognized by the formatter

For that reason, `dumps/`, `logs/`, `backups/`, SQLite databases and environment files are excluded by `.gitignore`. Do not override those exclusions or attach unreviewed diagnostic archives to a GitHub issue. Redacting only the visible VIN field is insufficient because the VIN may also occur as ASCII encoded inside raw hexadecimal responses.

## Architecture

```text
Browser (localhost:3100)
        │ task-specific HTTP/WebSocket API
        ▼
Fastify bridge (localhost:8787)
        │ VehicleProvider
        ▼
ENET discovery / HSFZ transport
        │
        ▼
Vehicle gateway and ECUs
```

- `apps/web` — Next.js dashboard and ECU browser.
- `apps/bridge` — localhost-only Fastify API and the sole owner of dashboard vehicle access.
- `packages/vehicle` — provider contracts, ENET discovery and supported standard telemetry.
- `packages/shared` — transport-independent models, events and typed failures.
- `packages/definitions` — schema validation, provenance and strict compatibility matching.
- `packages/coding` — semantic/binary diff and expected-offset validation infrastructure.
- `packages/backups` — exclusive-create NCD storage with SHA-256 verification; live reads remain disabled.
- `scripts` — focused local diagnostic and reporting tools.
- `definitions/raw/community` — non-writable community examples retained with provenance.
- `docs/adr` — architecture decisions and safety boundaries.

The browser never receives a general UDS or CAN transmission endpoint. Mutating operations, when present as dedicated scripts, remain separate from the dashboard and have operation-specific preconditions.

## Development and validation

Run the complete validation pipeline:

```bash
npm run validate
```

Or run its stages separately:

```bash
npm run lint
npm run typecheck
npm test
npm run build
```

GitHub Actions runs the same validation on pushes and pull requests.

## Diagnostic safety model

The project follows these principles:

1. Discovery and reading are the default.
2. Unknown identity or compatibility is reported as unknown, never inferred.
3. The web application exposes task-specific operations rather than arbitrary payloads.
4. Any write path must have narrow scope, explicit intent and verifiable preconditions.
5. Coding work must eventually require an immutable backup, an expected semantic and binary diff, a write, a reread and verification.
6. Generated vehicle data stays local by default.

The longer-term diagnostic-stack boundary and EDIABAS research requirements are recorded in [ADR 0001](docs/adr/0001-bmw-diagnostic-stack.md).

## Troubleshooting

### Vehicle discovery times out

- Confirm the ENET adapter has link and a `169.254.x.x` address.
- Turn the ignition on and wake the head unit.
- Temporarily disconnect VPN software that captures local routes.
- Check that UDP discovery and TCP port 6801 are not blocked locally.
- Close other diagnostic applications that may be holding the connection.

### The DME does not answer telemetry

- Confirm the ignition state.
- Stop other scans or diagnostic sessions and try again.
- Some values are exposed only while the engine or relevant controller is awake.
- Unsupported PIDs are intentionally omitted rather than fabricated.

### An actuator command is refused

The tool refuses to continue if speed cannot be verified, speed is non-zero, voltage is low, the flap DIDs are absent or the DME returns a negative/unexpected response. Resolve the reported precondition; do not bypass it by editing the payload.

## Contributing

Start with [CONTRIBUTING.md](CONTRIBUTING.md), the [Code of Conduct](CODE_OF_CONDUCT.md) and the [security policy](SECURITY.md).

Keep contributions narrowly scoped and include tests for protocol parsing or binary transformations. Never commit proprietary BMW data, VINs, diagnostic dumps, credentials or copied commercial coding databases. New community definitions must include provenance and must remain non-writable until their storage metadata and compatibility rules have been independently verified.

When reporting a vehicle-specific issue, provide the minimum information needed and redact identifiers in both decoded text and raw hexadecimal data.

## Licence

Released under the [MIT License](LICENSE). It covers this repository's own code, not BMW software, diagnostic data or third-party tuning products.

## Legal and warranty notice

Vehicle diagnostics and coding may affect warranty coverage, regulatory compliance and roadworthiness. Laws vary by jurisdiction. This repository provides software and research notes without warranty. It does not grant rights to BMW software, diagnostic databases or third-party tuning products.
