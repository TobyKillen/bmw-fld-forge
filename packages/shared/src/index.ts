export interface CafdIdentity {
  id: string;
  version?: string;
}
export interface VehicleIdentity {
  vin: string;
  platform?: string;
  model?: string;
  iLevel?: string;
  productionDate?: string;
  fuelType?: 'petrol' | 'diesel' | 'electric' | 'hybrid';
}
export interface EcuIdentity {
  logicalName: string;
  address?: string;
  variant?: string;
  sgbd?: string;
  cafds: CafdIdentity[];
}
export interface VehicleSnapshot extends VehicleIdentity {
  connected: boolean;
  ecus: EcuIdentity[];
}
export interface VehicleLiveStatus {
  connected: boolean;
  gatewayHost?: string;
  localAddress?: string;
  protocol?: 'hsfz' | 'doip';
  lastSeenAt?: string;
  latencyMs?: number;
  consecutiveMisses: number;
}
export interface VehicleTelemetry {
  capturedAt: string;
  sourceAddress: string;
  rpm?: number;
  coolantTempC?: number;
  oilTempC?: number;
  speedKph?: number;
  controlModuleVoltageV?: number;
  fuelLevelPercent?: number;
}
export interface CodingBlob {
  bytes: Uint8Array;
}
export interface DecodedEntry {
  group: string;
  function: string;
  symbolicValue?: string;
  rawValue: string;
}
export interface DecodedCoding {
  ecu: string;
  cafdId: string;
  cafdVersion?: string;
  entries: DecodedEntry[];
}
export interface VersionRange {
  min?: string;
  max?: string;
}
export interface FeatureCompatibility {
  platforms?: string[];
  ecu: string;
  cafdId: string;
  cafdVersion?: string | VersionRange;
  iLevel?: VersionRange;
}
export interface CodingOperation {
  group: string;
  function: string;
  storage?: { start: number; end: number; mask?: number };
  value: { symbolic?: string; raw?: string };
}
export interface DefinitionSource {
  name: string;
  url?: string;
  confidence: 'verified' | 'community' | 'experimental';
}
export interface CodingFeature {
  id: string;
  name: string;
  description?: string;
  compatibility: FeatureCompatibility;
  operations: CodingOperation[];
  risk: 'low' | 'medium' | 'high';
  source?: DefinitionSource;
  writable: boolean;
}
export type CompatibilityStatus = 'supported' | 'unsupported' | 'unknown';
export interface CompatibilityResult {
  status: CompatibilityStatus;
  reasons: string[];
  ecu?: EcuIdentity;
  cafd?: CafdIdentity;
}
export interface CodingBackup {
  id: string;
  vin: string;
  createdAt: string;
  platform?: string;
  iLevel?: string;
  ecu: string;
  cafdId: string;
  cafdVersion?: string;
  sha256: string;
  path: string;
}
export interface BinaryChange {
  offset: number;
  before: number;
  after: number;
  mask: number;
}
export interface SemanticChange {
  ecu: string;
  group: string;
  function: string;
  before?: string;
  after?: string;
}
export interface CodingDiff {
  binary: BinaryChange[];
  semantic: SemanticChange[];
}
export type BridgeEvent =
  | { type: 'connection.changed'; connected: boolean }
  | { type: 'vehicle.detected'; vehicle: VehicleIdentity }
  | { type: 'vehicle.live'; status: VehicleLiveStatus }
  | { type: 'vehicle.telemetry'; telemetry: VehicleTelemetry }
  | { type: 'ecu.discovered'; ecu: EcuIdentity }
  | { type: 'coding.read.started' | 'coding.read.completed'; ecu: string }
  | { type: 'error'; message: string };
export class UnsupportedVehicleError extends Error {}
export class UnsupportedCafdError extends Error {}
export class DefinitionMismatchError extends Error {}
export class BackupFailedError extends Error {}
export class UnexpectedDiffError extends Error {}
export class VehiclePreconditionError extends Error {}
export class CodingWriteError extends Error {}
export class CodingVerificationError extends Error {}
