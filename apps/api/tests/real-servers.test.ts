import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createTestApp, setupAdmin, type TestApp } from './helpers';
import { exposition } from './fixtures';
import { startScheduler } from '../src/services/scheduler';

/** Situations a console meets on a real server that tidy fixtures hide. */
const RUNNING = 'a'.repeat(64);
const STOPPED = 'c'.repeat(64);
const listed = (Id: string, name: string, State: string) => ({
  Id,
  Names: [`/${name}`],
  Image: 'app',
  State,
  Status: State,
  Labels: {},
});

/** Mirrors moby daemon/stats.go: a one-shot reading carries no earlier CPU sample to compare with. */
function engineStats(url: URL) {
  const cpu = { cpu_usage: { total_usage: 400 }, system_cpu_usage: 4000, online_cpus: 2 };
  const earlier = { cpu_usage: { total_usage: 200 }, system_cpu_usage: 2000 };
  return {
    cpu_stats: cpu,
    precpu_stats: url.searchParams.get('one-shot') === 'true' ? { cpu_usage: { total_usage: 0 } } : earlier,
    memory_stats: { usage: 1000, stats: { inactive_file: 300 } },
  };
}

let server: Server;
let origin: string;
let t: TestApp;
let requests: string[];
let restartDelay = 0;
let release: (() => void) | null = null;

function answer(req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url ?? '/', 'http://local');
  requests.push(`${req.method} ${url.pathname}`);
  const json = (body: unknown) => res.end(JSON.stringify(body));
  const routes: Record<string, () => unknown> = {
    '/containers/json': () => json([listed(RUNNING, 'web', 'running'), listed(STOPPED, 'job', 'exited')]),
    [`/containers/${RUNNING}/json`]: () => json({ RestartCount: 1, Config: { Labels: {} } }),
    [`/containers/${STOPPED}/json`]: () => json({ RestartCount: 0, Config: { Labels: {} } }),
    [`/containers/${RUNNING}/stats`]: () => json(engineStats(url)),
    [`/containers/${RUNNING}/restart`]: () => setTimeout(() => res.writeHead(204).end(), restartDelay),
    '/metrics': () => res.end(exposition(1)),
    '/home': () => res.end('x'.repeat(200 * 1024)),
    '/moved': () => res.writeHead(302, { location: '/login' }).end(),
    '/broken': () => res.writeHead(500).end(),
    '/slow': () => (release = () => res.end('ok')),
  };
  (routes[url.pathname] ?? (() => res.end('ok')))();
}

beforeEach(async () => {
  requests = [];
  restartDelay = 0;
  release = null;
  server = createServer(answer);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No listener');
  origin = `http://127.0.0.1:${address.port}`;
  t = await createTestApp({ dockerEndpoint: origin, containerActionsEnabled: true });
});
afterEach(async () => {
  vi.useRealTimers();
  await t.ctx.alerts.idle();
  await t.app.close();
  t.ctx.db.close();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const memoryRule = (hostId: string, durationSeconds = 0) =>
  t.ctx.alerts.create({
    name: 'Memory',
    hostId,
    metric: 'memory_percent',
    operator: 'gt',
    threshold: 50,
    durationSeconds,
    enabled: true,
  });
const addHost = () =>
  t.ctx.hosts.create({ name: 'host', metricsUrl: `${origin}/metrics`, tags: [], isSample: false }).id;
const healthyMemory = () => exposition().replace('MemAvailable_bytes 400', 'MemAvailable_bytes 900');
const checkOf = (path: string) =>
  t.ctx.checks.create({ name: path, kind: 'http', target: `${origin}${path}`, port: null }).id;

describe('Docker Engine behaviour', () => {
  it('shows CPU and memory without file cache for running containers, and asks nothing of stopped ones', async () => {
    const [web, job] = await t.ctx.docker.list();
    expect(web).toMatchObject({ name: 'web', cpuPercent: 20, memoryBytes: 700, restartCount: 1 });
    expect(job).toMatchObject({ name: 'job', cpuPercent: null, memoryBytes: null, restartCount: 0 });
    expect(requests).not.toContain(`GET /containers/${STOPPED}/stats`);
  });
  it('reports success when a container uses most of its ten-second stop period', async () => {
    restartDelay = 5500;
    const admin = await setupAdmin(t.app);
    const response = await t.app.inject({
      method: 'POST',
      url: `/api/v1/containers/${RUNNING}/restart`,
      headers: admin.headers,
      payload: { confirm: true },
    });
    expect(response.statusCode).toBe(200);
    expect(t.ctx.audit.list({ limit: 1 })[0]).toMatchObject({ action: 'container.restart', outcome: 'success' });
  }, 15000);
});

describe('service checks against ordinary sites', () => {
  it('counts a large home page and a sign-in redirect as up, without following the redirect', async () => {
    expect((await t.ctx.checks.run(checkOf('/home'))).history[0]).toMatchObject({ ok: true, detail: 'HTTP 200' });
    expect((await t.ctx.checks.run(checkOf('/moved'))).history[0]).toMatchObject({
      ok: true,
      detail: 'HTTP 302, redirect not followed',
    });
    expect(requests).not.toContain('GET /login');
    expect((await t.ctx.checks.run(checkOf('/broken'))).history[0]).toMatchObject({ ok: false, detail: 'HTTP 500' });
  });
});

describe('background cycle', () => {
  it.each(['run', 'delete'] as const)(
    'still raises alerts when someone uses %s on a check mid-cycle',
    async (action) => {
      const rule = memoryRule(addHost());
      const id = checkOf('/slow');
      const manual = action === 'run' ? t.ctx.checks.run(id) : null;
      const failed = vi.fn();
      const stop = startScheduler(t.ctx, failed);
      if (action === 'delete') {
        await vi.waitFor(() => expect(release).not.toBeNull());
        t.ctx.checks.delete(id);
        release?.();
      }
      await vi.waitFor(() => expect(t.ctx.alerts.get(rule.id).state).toBe('firing'));
      release?.();
      await manual;
      await stop();
      expect(failed).not.toHaveBeenCalled();
    },
  );
  it('keeps evaluating alerts when one check cannot be saved, and reports the failure', async () => {
    const rule = memoryRule(addHost());
    checkOf('/home');
    vi.spyOn(t.ctx.checks, 'run').mockRejectedValue(new Error('disk I/O error'));
    const failed = vi.fn();
    const stop = startScheduler(t.ctx, failed);
    await vi.waitFor(() => expect(failed).toHaveBeenCalledTimes(1));
    await stop();
    expect(t.ctx.alerts.get(rule.id).state).toBe('firing');
    expect(t.ctx.components.find((c) => c.id === 'collector')?.check().state).toBe('degraded');
  });
});

describe('silences', () => {
  it('sends nothing when a silence for planned work ends on a rule that never fired', async () => {
    const host = addHost();
    t.ctx.hosts.ingest(host, healthyMemory());
    const rule = memoryRule(host);
    t.ctx.alerts.saveChannel({ name: 'phone', kind: 'webhook', url: `${origin}/notify`, token: '' });
    t.ctx.alerts.act(rule.id, 'silence', 60);
    t.clock.advance(61000);
    t.ctx.hosts.ingest(host, healthyMemory());
    t.ctx.alerts.evaluate();
    await t.ctx.alerts.idle();
    expect(t.ctx.alerts.get(rule.id).state).toBe('ok');
    expect(requests).not.toContain('POST /notify');
    expect(t.ctx.alerts.events()[0]?.message).toBe('Memory: silence ended');
  });
  it('still announces recovery when the incident was real, and waits the full duration for the next one', async () => {
    const host = addHost();
    const rule = memoryRule(host, 30);
    t.ctx.alerts.saveChannel({ name: 'phone', kind: 'webhook', url: `${origin}/notify`, token: '' });
    const reading = (text: string) => {
      t.ctx.hosts.ingest(host, text);
      t.ctx.alerts.evaluate();
      return t.ctx.alerts.get(rule.id).state;
    };
    expect(reading(exposition())).toBe('pending');
    t.clock.advance(30000);
    expect(reading(exposition())).toBe('firing');
    t.ctx.alerts.act(rule.id, 'silence', 60);
    t.clock.advance(30000);
    expect(reading(healthyMemory())).toBe('silenced');
    t.clock.advance(31000);
    expect(reading(exposition())).toBe('pending');
    t.clock.advance(5000);
    expect(reading(healthyMemory())).toBe('ok');
    await t.ctx.alerts.idle();
    expect(requests.filter((r) => r === 'POST /notify')).toHaveLength(2);
  });
});

describe('sign-in guessing', () => {
  it('locks the account when wrong passwords arrive together', async () => {
    await setupAdmin(t.app);
    const attempt = () =>
      t.app.inject({ method: 'POST', url: '/api/v1/login', payload: { username: 'admin', password: 'wrong guess' } });
    await Promise.all(Array.from({ length: 5 }, attempt));
    const user = t.ctx.users.findByUsername('admin');
    expect(user && t.ctx.users.isLocked(user)).toBe(true);
  });
});

describe('chart history', () => {
  it('draws no gap when readings land slightly early or late, and keeps real gaps', () => {
    const host = addHost();
    const start = t.clock.now().getTime();
    // 15-second cadence: slightly early at 14 s and 44 s, then nothing until 90 s.
    for (const second of [0, 14, 30, 44, 90]) {
      t.clock.advance(start + second * 1000 - t.clock.now().getTime());
      t.ctx.hosts.ingest(host, exposition());
    }
    const values = t.ctx.hosts.series(host, 'load1', '1h').points.slice(-7);
    expect(values.map(([, value]) => value)).toEqual([1.5, 1.5, 1.5, 1.5, null, null, 1.5]);
  });
});
