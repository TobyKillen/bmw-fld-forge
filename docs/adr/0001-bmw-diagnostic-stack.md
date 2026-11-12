# ADR 0001: BMW diagnostic stack and EdiabasX boundary

- Status: Accepted for discovery and SAE current data only; diagnostic-job integration remains proposed
- Date: 2026-08-30

## Context

FDL Forge needs read-only ENET discovery and BMW diagnostic jobs before guarded coding can be considered. The browser must never own transport access. EdiabasX is an existing implementation worth evaluating, but this repository has not yet validated it against the target G20 or accepted its licensing obligations.

## Decision

The production runtime uses a minimal, read-only vehicle-identification discovery adapter for HSFZ UDP 6811 and DoIP UDP 13400. After the DME at address `0x12` answers a functional SAE RPM query and advertises its supported PID bitmap, the bridge polls only those declared SAE current-data PIDs over HSFZ TCP 6801. It does not enter an extended diagnostic session. We will not implement proprietary ECU job execution or a broader custom diagnostic stack until an isolated EdiabasX proof of concept answers the questions below. This is not approval to write to a car.

## Required proof of concept

Against a consented test vehicle, in read-only mode:

1. Confirm EdiabasX can establish ENET communication with the S18A gateway used by the target G20.
2. Determine whether it can enumerate ECU identities, or which BMW jobs and data files are needed to do so.
3. Run only identified read jobs for VIN, I-Level, ECU variant, CAFD identity/version, and coding payload retrieval.
4. Establish whether coding payload write support exists, but do not exercise it. Any future use must remain behind FDL Forge's validated transaction manager.
5. Inventory required PRG/GRP/ECU data files and establish whether users must provide legitimately sourced BMW data separately.
6. Review the exact EdiabasX repository/version license, dependencies, redistribution rules, notices, source-offer obligations, and compatibility with FDL Forge's intended distribution model with counsel if needed.

## Current answers

| Question | Current answer |
| --- | --- |
| ENET connection to target G20? | FDL Forge HSFZ discovery was proven against the target vehicle on 2026-08-30: a valid VIN response arrived from a link-local gateway and TCP 6811 accepted a connection. TCP 6801 timed out and TCP 13400 refused, so diagnostic-job transport remains unproven. EdiabasX integration has not yet been exercised. |
| ECU enumeration? | Unknown; likely job/data-file dependent, not assumed. |
| Required diagnostic jobs? | Unknown; inventory and binary result handling must be tested. |
| Read/write coding payloads? | Read capability must be proven first. Write capability is intentionally unused. |
| License obligations? | EdiabasX currently states PolyForm Noncommercial 1.0.0; commercial use requires a separate license. Exact package versions and transitive dependencies still require review before integration. |
| Remaining FDL Forge work? | Identity normalization, CAFD matching, codec/definition data, immutable backups, expected-diff validation, preconditions, audit, reread and verification remain ours. |

## Consequences

The application can evolve against stable provider contracts without claiming unsupported real-vehicle capability. Unsupported or incomplete identity data yields `unknown`/`unsupported`, never guessed compatibility. A future ADR revision will cite the tested upstream revision and evidence, then choose direct dependency, wrapper, vendoring, or custom transport.
