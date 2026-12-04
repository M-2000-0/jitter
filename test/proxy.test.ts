import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { startProxy } from '../src/proxy.ts';
import type { ProxyHandle, Scenario } from '../src/proxy.ts';

type Hit = { method: string; url: string; headers: IncomingHttpHeaders; body: string };

type Upstream = { url: string; hits: Hit[]; close: () => Promise<void> };

function listen(server: http.Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve(`http://127.0.0.1:${port}`);
    });
  });
}

async function startUpstream(): Promise<Upstream> {
  const hits: Hit[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString();
      hits.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });
      if ((req.url ?? '').startsWith('/big')) {
        res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '10000' });
        res.end('x'.repeat(10000));
        return;
      }
      const payload = JSON.stringify({ method: req.method, url: req.url, body, headers: req.headers });
      res.writeHead(201, {
        'content-type': 'application/json',
        'x-upstream': 'yes',
        'content-length': String(Buffer.byteLength(payload)),
      });
      res.end(payload);
    });
  });
  const url = await listen(server);
  return {
    url,
    hits,
    close: () =>
      new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}

type Result = {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
  complete: boolean;
  error: Error | null;
};

function call(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<Result> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      url,
      { method: init.method ?? 'GET', headers: init.headers, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        let error: Error | null = null;
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('error', (err: Error) => {
          error = err;
        });
        res.on('close', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
            complete: res.complete,
            error,
          });
        });
      },
    );
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('client timeout')));
    req.end(init.body);
  });
}

async function withProxy(
  t: { after: (fn: () => Promise<void>) => void },
  scenario: Scenario,
  options: { seed?: number } = {},
): Promise<{ proxy: ProxyHandle; upstream: Upstream }> {
  const upstream = await startUpstream();
  const proxy = await startProxy(upstream.url, scenario, options);
  t.after(async () => {
    await proxy.close();
    await upstream.close();
  });
  return { proxy, upstream };
}

test('pass-through forwards method, path, headers, body, status and response headers', async (t) => {
  const { proxy, upstream } = await withProxy(t, []);
  const res = await call(`${proxy.url}/echo?a=1`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain', 'x-client': 'abc' },
    body: 'hello proxy',
  });
  assert.equal(res.status, 201);
  assert.equal(res.headers['x-upstream'], 'yes');
  const echoed = JSON.parse(res.body.toString());
  assert.equal(echoed.method, 'POST');
  assert.equal(echoed.url, '/echo?a=1');
  assert.equal(echoed.body, 'hello proxy');
  assert.equal(echoed.headers['x-client'], 'abc');
  assert.equal(upstream.hits.length, 1);
});

test('delay holds the response for at least the configured duration', async (t) => {
  const { proxy, upstream } = await withProxy(t, [
    { match: { pathPrefix: '/slow' }, faults: [{ type: 'delay', ms: 150 }] },
  ]);
  const started = Date.now();
  const res = await call(`${proxy.url}/slow`);
  const elapsed = Date.now() - started;
  assert.equal(res.status, 201);
  assert.ok(elapsed >= 120, `expected >= 120ms, got ${elapsed}ms`);
  assert.equal(upstream.hits.length, 1);
});

test('status override responds without contacting upstream and honours times', async (t) => {
  const { proxy, upstream } = await withProxy(t, [
    { match: { pathPrefix: '/fail', method: 'get' }, faults: [{ type: 'status', code: 503, body: 'nope' }], times: 1 },
  ]);
  const first = await call(`${proxy.url}/fail`);
  assert.equal(first.status, 503);
  assert.equal(first.body.toString(), 'nope');
  assert.equal(upstream.hits.length, 0);

  const second = await call(`${proxy.url}/fail`);
  assert.equal(second.status, 201);
  assert.equal(upstream.hits.length, 1);
});

test('truncate delivers fewer bytes than upstream and closes prematurely', async (t) => {
  const { proxy } = await withProxy(t, [
    { match: { pathPrefix: '/big' }, faults: [{ type: 'truncate', bytes: 100 }] },
  ]);
  const res = await call(`${proxy.url}/big`);
  assert.ok(res.body.length < 10000, `expected < 10000 bytes, got ${res.body.length}`);
  assert.ok(res.error !== null || res.complete === false, 'expected a premature close');
  assert.equal(res.headers['content-length'], '10000', 'upstream content-length should be relayed unchanged');
});

test('reset destroys the client socket', async (t) => {
  const { proxy, upstream } = await withProxy(t, [
    { match: { pathPrefix: '/reset' }, faults: [{ type: 'reset' }] },
  ]);
  await assert.rejects(call(`${proxy.url}/reset`), (err: unknown) => err instanceof Error);
  assert.equal(upstream.hits.length, 0);
});

test('duplicate sends one client request upstream twice and relays the first response', async (t) => {
  const { proxy, upstream } = await withProxy(t, [
    { match: { pathPrefix: '/dup' }, faults: [{ type: 'duplicate' }] },
  ]);
  const res = await call(`${proxy.url}/dup`, { headers: { 'x-client': 'once' } });
  assert.equal(res.status, 201);
  const echoed = JSON.parse(res.body.toString());
  assert.equal(echoed.url, '/dup');
  assert.equal(upstream.hits.length, 2);
  assert.equal(upstream.hits[0].url, '/dup');
  assert.equal(upstream.hits[1].url, '/dup');
});

test('seed determinism: same seed replays the same fault decisions', async (t) => {
  const upstream = await startUpstream();
  t.after(async () => {
    await upstream.close();
  });
  const scenario: Scenario = [
    { match: { pathPrefix: '/r' }, faults: [{ type: 'status', code: 500, body: 'five-zero' }], times: 1000 },
    { match: { pathPrefix: '/r' }, faults: [{ type: 'status', code: 503, body: 'five-three' }], times: 1000 },
  ];
  const sequence = async (seed: number): Promise<number[]> => {
    const proxy = await startProxy(upstream.url, scenario, { seed });
    const codes: number[] = [];
    try {
      for (let i = 0; i < 40; i += 1) codes.push((await call(`${proxy.url}/r${i}`)).status);
    } finally {
      await proxy.close();
    }
    return codes;
  };
  const first = await sequence(7);
  const replay = await sequence(7);
  const other = await sequence(99);
  assert.deepEqual(first, replay);
  assert.notDeepEqual(first, other);
  assert.ok(new Set(first).size >= 2, 'both rules should be exercised');
});
