import { randomBytes } from 'node:crypto';
import path from 'node:path';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import { BackupService } from '@fdl-forge/backups';
import {
  communityFeatures,
  getFeature,
  matchFeature,
} from '@fdl-forge/definitions';
import type { BridgeEvent } from '@fdl-forge/shared';
import { EnetReadOnlyProvider, type VehicleProvider } from '@fdl-forge/vehicle';
export interface BridgeOptions {
  provider?: VehicleProvider;
  backupRoot?: string;
  allowedOrigins?: string[];
}
export async function createBridge(options: BridgeOptions = {}) {
  const provider = options.provider ?? new EnetReadOnlyProvider();
  const backups = new BackupService(
    options.backupRoot ?? path.resolve('backups'),
  );
  const token = randomBytes(24).toString('hex');
  const clients = new Set<{ send(data: string): void }>();
  let heartbeat: NodeJS.Timeout | undefined;
  const app = Fastify({ logger: { redact: ['req.headers.authorization'] } });
  await app.register(cors, {
    origin: options.allowedOrigins ?? [
      'http://127.0.0.1:3100',
      'http://localhost:3100',
      'http://127.0.0.1:3001',
      'http://localhost:3001',
      'http://127.0.0.1:3000',
      'http://localhost:3000',
    ],
    methods: ['GET', 'POST'],
  });
  await app.register(websocket);
  const emit = (event: BridgeEvent) => {
    const data = JSON.stringify(event);
    for (const client of clients) client.send(data);
  };
  app.addHook('onRequest', async (req, reply) => {
    if (req.method === 'POST' && req.headers['x-fdl-forge-session'] !== token)
      return reply.code(403).send({ error: 'Invalid FDL Forge session token' });
  });
  app.get('/api/session', async () => ({ token, mode: provider.mode }));
  app.get('/api/events', { websocket: true }, (socket) => {
    clients.add(socket);
    socket.on('close', () => clients.delete(socket));
  });
  app.post('/api/connect', async () => {
    await provider.connect();
    emit({ type: 'connection.changed', connected: true });
    const vehicle = await provider.getIdentity();
    emit({ type: 'vehicle.detected', vehicle });
    for (const ecu of await provider.getEcus())
      emit({ type: 'ecu.discovered', ecu });
    const live = provider.getLiveStatus();
    emit({ type: 'vehicle.live', status: live });
    const telemetry = provider.getTelemetry();
    if (telemetry) emit({ type: 'vehicle.telemetry', telemetry });
    if (!heartbeat) {
      heartbeat = setInterval(async () => {
        const status = await provider.refreshLiveStatus();
        emit({ type: 'vehicle.live', status });
        const currentTelemetry = provider.getTelemetry();
        if (currentTelemetry)
          emit({ type: 'vehicle.telemetry', telemetry: currentTelemetry });
      }, 2_000);
      heartbeat.unref();
    }
    return { connected: true, live, telemetry };
  });
  app.post('/api/disconnect', async () => {
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = undefined;
    await provider.disconnect();
    emit({ type: 'connection.changed', connected: false });
    return { connected: false };
  });
  app.get('/api/status', async () => ({
    connected: provider.isConnected(),
    mode: provider.mode,
    live: provider.getLiveStatus(),
    telemetry: provider.getTelemetry(),
  }));
  app.addHook('onClose', async () => {
    if (heartbeat) clearInterval(heartbeat);
  });
  app.get('/api/vehicle', async () => {
    if (!provider.isConnected()) return { connected: false, ecus: [] };
    return {
      ...(await provider.getIdentity()),
      connected: true,
      ecus: await provider.getEcus(),
    };
  });
  app.get('/api/ecus', async () =>
    provider.isConnected() ? provider.getEcus() : [],
  );
  app.get<{ Params: { ecu: string } }>('/api/ecus/:ecu', async (req, reply) => {
    const ecu = (await provider.getEcus()).find(
      (x) => x.logicalName === req.params.ecu,
    );
    return ecu ?? reply.code(404).send({ error: 'ECU not found' });
  });
  app.get('/api/features', async () => {
    if (!provider.isConnected())
      return communityFeatures.map((feature) => ({
        feature,
        compatibility: {
          status: 'unknown',
          reasons: ['Vehicle is disconnected'],
        },
      }));
    const vehicle = await provider.getIdentity(),
      ecus = await provider.getEcus();
    return communityFeatures.map((feature) => ({
      feature,
      compatibility: matchFeature(feature, vehicle, ecus),
    }));
  });
  app.get<{ Params: { id: string } }>(
    '/api/features/:id',
    async (req, reply) => {
      const feature = getFeature(req.params.id);
      if (!feature) return reply.code(404).send({ error: 'Feature not found' });
      const compatibility = provider.isConnected()
        ? matchFeature(
            feature,
            await provider.getIdentity(),
            await provider.getEcus(),
          )
        : { status: 'unknown', reasons: ['Vehicle is disconnected'] };
      return { feature, compatibility };
    },
  );
  app.post<{ Params: { ecu: string } }>(
    '/api/ecus/:ecu/coding/read',
    async (req) => {
      emit({ type: 'coding.read.started', ecu: req.params.ecu });
      const identity = await provider.getIdentity();
      const read = await provider.readCoding(req.params.ecu);
      const backup = await backups.create(
        identity,
        req.params.ecu,
        read.cafdId,
        read.cafdVersion,
        read.blob.bytes,
      );
      emit({ type: 'coding.read.completed', ecu: req.params.ecu });
      return { backup, byteLength: read.blob.bytes.length };
    },
  );
  app.get('/api/backups', async () => backups.list());
  app.post('/api/features/:id/preview', async (_req, reply) =>
    reply.code(409).send({
      error:
        'Preview disabled: community definitions lack verified CAFD storage metadata',
    }),
  );
  app.setErrorHandler((error, _req, reply) => {
    app.log.error({ err: error }, 'request.failed');
    reply.code(500).send({
      error: error instanceof Error ? error.message : 'Unknown bridge error',
    });
  });
  return { app, provider, token };
}
