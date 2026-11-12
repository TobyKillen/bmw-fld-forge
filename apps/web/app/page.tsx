'use client';

import { useCallback, useEffect, useState } from 'react';
import type {
  BridgeEvent,
  CodingBackup,
  CodingFeature,
  CompatibilityResult,
  VehicleLiveStatus,
  VehicleSnapshot,
  VehicleTelemetry,
} from '@fdl-forge/shared';

const API = process.env.NEXT_PUBLIC_BRIDGE_URL ?? 'http://127.0.0.1:8787';
type FeatureView = {
  feature: CodingFeature;
  compatibility: CompatibilityResult;
};
type EventRow = { type: string; at: Date };
type TelemetryPoint = VehicleTelemetry & { capturedMs: number };
const historyLimit = 90;

const signals = [
  { key: 'rpm', label: 'Engine speed', unit: 'rpm', source: 'DME', digits: 0 },
  {
    key: 'oilTempC',
    label: 'Oil temperature',
    unit: '°C',
    source: 'DME',
    digits: 0,
  },
  {
    key: 'coolantTempC',
    label: 'Coolant temperature',
    unit: '°C',
    source: 'DME',
    digits: 0,
  },
  {
    key: 'speedKph',
    label: 'Vehicle speed',
    unit: 'km/h',
    source: 'DME',
    digits: 0,
  },
  {
    key: 'controlModuleVoltageV',
    label: 'Module voltage',
    unit: 'V',
    source: 'DME',
    digits: 2,
  },
  {
    key: 'fuelLevelPercent',
    label: 'Fuel level',
    unit: '%',
    source: 'DME',
    digits: 0,
  },
] as const;

export default function Home() {
  const [vehicle, setVehicle] = useState<VehicleSnapshot>({
    connected: false,
    vin: '',
    ecus: [],
  });
  const [live, setLive] = useState<VehicleLiveStatus>({
    connected: false,
    consecutiveMisses: 0,
  });
  const [telemetry, setTelemetry] = useState<VehicleTelemetry>();
  const [telemetryHistory, setTelemetryHistory] = useState<TelemetryPoint[]>([]);
  const [features, setFeatures] = useState<FeatureView[]>([]);
  const [backups, setBackups] = useState<CodingBackup[]>([]);
  const [events, setEvents] = useState<EventRow[]>([]);
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const refresh = useCallback(async () => {
    const [vehicleResponse, featureResponse, backupResponse, statusResponse] =
      await Promise.all([
        fetch(`${API}/api/vehicle`),
        fetch(`${API}/api/features`),
        fetch(`${API}/api/backups`),
        fetch(`${API}/api/status`),
      ]);
    setVehicle(await vehicleResponse.json());
    setFeatures(await featureResponse.json());
    setBackups(await backupResponse.json());
    const status = await statusResponse.json();
    setLive(status.live);
    setTelemetry(status.telemetry);
    if (status.telemetry) {
      const point = { ...status.telemetry, capturedMs: Date.parse(status.telemetry.capturedAt) };
      setTelemetryHistory((current) => appendTelemetry(current, point));
    }
  }, []);

  useEffect(() => {
    refresh().catch(() =>
      setError('Local bridge is unavailable. Start it with npm run dev.'),
    );
    fetch(`${API}/api/session`)
      .then((response) => response.json())
      .then((session) => setToken(session.token))
      .catch(() => {});
    const socket = new WebSocket(API.replace(/^http/, 'ws') + '/api/events');
    socket.onmessage = (message) => {
      const event = JSON.parse(message.data) as BridgeEvent;
      if (event.type === 'vehicle.live') setLive(event.status);
      if (event.type === 'vehicle.telemetry') {
        setTelemetry(event.telemetry);
        const point = { ...event.telemetry, capturedMs: Date.parse(event.telemetry.capturedAt) };
        setTelemetryHistory((current) => appendTelemetry(current, point));
      }
      setEvents((current) =>
        [{ type: event.type, at: new Date() }, ...current].slice(0, 12),
      );
      if (event.type !== 'vehicle.live') refresh().catch(() => {});
    };
    return () => socket.close();
  }, [refresh]);

  async function command(path: 'connect' | 'disconnect') {
    setBusy(true);
    setError('');
    try {
      const response = await fetch(`${API}/api/${path}`, {
        method: 'POST',
        headers: { 'x-fdl-forge-session': token },
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? `Unable to ${path}`);
      await refresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : `Unable to ${path}`);
    } finally {
      setBusy(false);
    }
  }

  const redactedVin = vehicle.vin
    ? `${vehicle.vin.slice(0, 3)}••••••••••${vehicle.vin.slice(-4)}`
    : 'Not detected';
  const lastSeen = live.lastSeenAt
    ? new Date(live.lastSeenAt).toLocaleTimeString()
    : 'Never';

  return (
    <div className="appShell">
      <header className="topbar">
        <a className="brand" href="#overview">
          <span>FDL</span> Forge
        </a>
        <nav aria-label="Dashboard sections">
          <a href="#overview">Overview</a>
          <a href="#live-data">Live data</a>
          <a href="#ecus">ECUs</a>
          <a href="#coding">Coding</a>
          <a href="#backups">Backups</a>
          <a href="#activity">Activity</a>
        </nav>
        <div className={`connectionPill ${live.connected ? 'online' : ''}`}>
          <i />
          {live.connected ? 'Vehicle online' : 'Disconnected'}
        </div>
      </header>

      <main>
        <section className="pageIntro" id="overview">
          <div>
            <p className="eyebrow">LOCAL · READ-ONLY</p>
            <h1>Vehicle dashboard</h1>
            <p>
              Live ENET connection, identity, telemetry readiness and coding
              workspace.
            </p>
          </div>
          <div className="actions">
            {vehicle.connected ? (
              <button
                className="secondary"
                disabled={busy}
                onClick={() => command('disconnect')}
              >
                Disconnect
              </button>
            ) : (
              <button
                disabled={busy || !token}
                onClick={() => command('connect')}
              >
                {busy ? 'Discovering…' : 'Connect vehicle'}
              </button>
            )}
          </div>
        </section>
        {error && (
          <div className="alert" role="alert">
            {error}
          </div>
        )}

        <section className="statusGrid" aria-label="Vehicle connection summary">
          <article>
            <span>Vehicle</span>
            <strong>
              {vehicle.connected ? 'BMW detected' : 'Not connected'}
            </strong>
            <small>{redactedVin}</small>
          </article>
          <article>
            <span>Gateway</span>
            <strong>{live.gatewayHost ?? '—'}</strong>
            <small>{live.protocol?.toUpperCase() ?? 'Waiting for ENET'}</small>
          </article>
          <article>
            <span>Link latency</span>
            <strong>
              {live.latencyMs === undefined ? '—' : `${live.latencyMs} ms`}
            </strong>
            <small>Last response {lastSeen}</small>
          </article>
          <article>
            <span>Diagnostic depth</span>
            <strong>Discovery only</strong>
            <small>ECU jobs not validated</small>
          </article>
        </section>

        <section className="dashboardSection" id="live-data">
          <div className="sectionTitle">
            <div>
              <p className="eyebrow">SIGNALS</p>
              <h2>Live data</h2>
            </div>
            <span className="sectionNote">No values are simulated</span>
          </div>
          <div className="signalGrid">
            {signals.map((signal) => {
              const value = telemetry?.[signal.key];
              const points = telemetryHistory
                .map((sample) => ({ at: sample.capturedMs, value: sample[signal.key] }))
                .filter((point): point is { at: number; value: number } =>
                  Number.isFinite(point.at) && point.value !== undefined && Number.isFinite(point.value),
                );
              return (
                <article className="signalCard" key={signal.label}>
                  <div>
                    <span>{signal.label}</span>
                    <small>{signal.source}</small>
                  </div>
                  <strong>
                    {value === undefined ? '—' : value.toFixed(signal.digits)}{' '}
                    <em>{signal.unit}</em>
                  </strong>
                  <div className="signalChart" aria-label={`${signal.label} over time`}>
                    <TimeSeriesChart points={points} label={signal.label} unit={signal.unit} />
                    <div className="chartAxis"><span>{points[0] ? new Date(points[0].at).toLocaleTimeString() : '—'}</span><span>Last 3 min</span><span>{points.length ? 'Now' : '—'}</span></div>
                  </div>
                  <p className={value === undefined ? '' : 'reading'}>
                    {value === undefined
                      ? 'Waiting for standard PID'
                      : `Live · source ${telemetry?.sourceAddress}`}
                  </p>
                </article>
              );
            })}
          </div>
          <div className="infoBanner">
            <b>
              {telemetry
                ? 'Standard OBD telemetry is live.'
                : 'Gateway heartbeat is live.'}
            </b>{' '}
            {telemetry
              ? `Last DME sample ${new Date(telemetry.capturedAt).toLocaleTimeString()}.`
              : 'Waiting for the DME to answer its advertised read-only PIDs.'}
          </div>
        </section>

        <section className="dashboardSection" id="ecus">
          <div className="sectionTitle">
            <div>
              <p className="eyebrow">INVENTORY</p>
              <h2>Electronic control units</h2>
            </div>
            <span className="count">{vehicle.ecus.length} discovered</span>
          </div>
          {vehicle.ecus.length ? (
            <div className="ecuTable">
              {vehicle.ecus.map((ecu) => (
                <article key={ecu.logicalName}>
                  <div>
                    <strong>{ecu.logicalName}</strong>
                    <small>
                      {ecu.variant ?? 'Variant unavailable'} ·{' '}
                      {ecu.address ?? 'Address unavailable'}
                    </small>
                  </div>
                  <code>
                    {ecu.cafds
                      .map((c) => `CAFD_${c.id}_${c.version ?? '?'}`)
                      .join(', ') || 'No CAFD reported'}
                  </code>
                  <span className="tag">READ ONLY</span>
                </article>
              ))}
            </div>
          ) : (
            <div className="emptyState">
              <b>Gateway found; ECU inventory unavailable</b>
              <p>
                Enumeration is waiting for the validated EdiabasX diagnostic-job
                integration.
              </p>
            </div>
          )}
        </section>

        <section className="dashboardSection" id="coding">
          <div className="sectionTitle">
            <div>
              <p className="eyebrow">DEFINITIONS</p>
              <h2>Coding workspace</h2>
            </div>
            <span className="sectionNote">Preview only</span>
          </div>
          <div className="featureGrid">
            {features.map(({ feature, compatibility }) => (
              <article key={feature.id}>
                <div className="featureHead">
                  <span className={`state ${compatibility.status}`}>
                    {compatibility.status}
                  </span>
                  <span className="tag">
                    {feature.source?.confidence ?? 'unknown'}
                  </span>
                </div>
                <h3>{feature.name}</h3>
                <p>{feature.description}</p>
                <dl>
                  <div>
                    <dt>ECU</dt>
                    <dd>{feature.compatibility.ecu}</dd>
                  </div>
                  <div>
                    <dt>CAFD</dt>
                    <dd>{feature.compatibility.cafdId}</dd>
                  </div>
                  <div>
                    <dt>Function</dt>
                    <dd>{feature.operations[0]?.function}</dd>
                  </div>
                </dl>
                <button className="secondary" disabled>
                  Unavailable until exact match
                </button>
              </article>
            ))}
          </div>
        </section>

        <section className="dashboardSection splitSection">
          <div id="backups">
            <div className="sectionTitle">
              <div>
                <p className="eyebrow">RECOVERY</p>
                <h2>Backups</h2>
              </div>
              <span className="count">{backups.length}</span>
            </div>
            {backups.length ? (
              <div className="backupList">
                {backups.slice(0, 5).map((backup) => (
                  <article key={backup.id}>
                    <div>
                      <strong>{backup.ecu}</strong>
                      <small>
                        {new Date(backup.createdAt).toLocaleString()}
                      </small>
                    </div>
                    <code>{backup.sha256.slice(0, 12)}…</code>
                  </article>
                ))}
              </div>
            ) : (
              <div className="emptyState compact">
                <b>No backups yet</b>
                <p>Live NCD reads remain disabled.</p>
              </div>
            )}
          </div>
          <div id="activity">
            <div className="sectionTitle">
              <div>
                <p className="eyebrow">BRIDGE</p>
                <h2>Activity</h2>
              </div>
              <span className="liveLabel">
                <i />
                LIVE
              </span>
            </div>
            <div className="activityList">
              {events.length ? (
                events.map((event, index) => (
                  <div key={`${event.at.getTime()}-${index}`}>
                    <time>{event.at.toLocaleTimeString()}</time>
                    <code>{event.type}</code>
                  </div>
                ))
              ) : (
                <div className="emptyState compact">
                  <b>No events this session</b>
                  <p>Connect the vehicle to begin.</p>
                </div>
              )}
            </div>
          </div>
        </section>
      </main>

      <footer>
        <div>
          <a className="brand" href="#overview">
            <span>FDL</span> Forge
          </a>
          <p>Local-first BMW diagnostic and coding workspace.</p>
        </div>
        <div>
          <b>Safety state</b>
          <span>Read-only · localhost bridge · no raw browser diagnostics</span>
        </div>
        <div>
          <b>Runtime</b>
          <span>127.0.0.1:3100 · bridge 127.0.0.1:8787</span>
        </div>
      </footer>
    </div>
  );
}

function appendTelemetry(current: TelemetryPoint[], point: TelemetryPoint) {
  if (!Number.isFinite(point.capturedMs)) return current;
  if (current.some((sample) => sample.capturedAt === point.capturedAt)) return current;
  return [...current, point].slice(-historyLimit);
}

function TimeSeriesChart({
  points,
  label,
  unit,
}: {
  points: { at: number; value: number }[];
  label: string;
  unit: string;
}) {
  const width = 320;
  const height = 76;
  const shown = points.filter((point) => point.at >= Date.now() - 3 * 60_000);
  const firstPoint = shown[0];
  const last = shown[shown.length - 1];
  if (!firstPoint || !last) return <div className="chartEmpty">Waiting for samples</div>;
  const min = Math.min(...shown.map((point) => point.value));
  const max = Math.max(...shown.map((point) => point.value));
  const range = max - min || Math.max(Math.abs(max) * 0.04, 1);
  const first = firstPoint.at;
  const span = Math.max(last.at - first, 1);
  const coords = shown.map((point) => ({
    x: 2 + ((point.at - first) / span) * (width - 4),
    y: height - 7 - ((point.value - min) / range) * (height - 14),
  }));
  const path = coords.map((point, index) => `${index ? 'L' : 'M'} ${point.x} ${point.y}`).join(' ');
  const lastCoord = coords[coords.length - 1];
  if (!lastCoord) return <div className="chartEmpty">Waiting for samples</div>;
  return (
    <svg className="timeSeries" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`${label}: ${shown.length} samples over time, latest ${last.value} ${unit}`}>
      <line x1="0" y1={height / 2} x2={width} y2={height / 2} className="chartGridline" />
      {shown.length > 1 && <path d={path} className="chartLine" />}
      <circle cx={lastCoord.x} cy={lastCoord.y} r="3" className="chartDot" />
    </svg>
  );
}
