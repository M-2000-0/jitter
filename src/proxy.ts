import http from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export type Fault =
  | { type: 'delay'; ms: number }
  | { type: 'status'; code: number; body?: string }
  | { type: 'truncate'; bytes: number }
  | { type: 'reset' }
  | { type: 'duplicate' };

export type Rule = {
  match: { method?: string; pathPrefix?: string };
  faults: Fault[];
  times?: number;
};

export type Scenario = Rule[];

export type ProxyOptions = { seed?: number };

export type ProxyHandle = {
  url: string;
  port: number;
  close: () => Promise<void>;
};

/** mulberry32: tiny deterministic PRNG. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function outboundHeaders(base: URL, incoming: IncomingHttpHeaders, body: Buffer): OutgoingHttpHeaders {
  const headers: OutgoingHttpHeaders = { ...incoming };
  delete headers['transfer-encoding'];
  delete headers.connection;
  headers.host = base.host;
  if (body.length > 0) headers['content-length'] = String(body.length);
  else delete headers['content-length'];
  return headers;
}

function sendUpstream(
  dest: URL,
  method: string,
  headers: OutgoingHttpHeaders,
  body: Buffer,
): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      { protocol: dest.protocol, hostname: dest.hostname, port: dest.port, method, path: dest.pathname + dest.search, headers },
      (response) => resolve(response),
    );
    request.on('error', reject);
    request.end(body.length > 0 ? body : undefined);
  });
}

/** Relay an upstream response, optionally cutting it short and dropping the client socket. */
function relay(upstream: IncomingMessage, res: ServerResponse, truncateBytes?: number): Promise<void> {
  res.writeHead(upstream.statusCode ?? 502, upstream.headers);
  if (truncateBytes === undefined) {
    upstream.pipe(res);
    return new Promise((resolve) => {
      upstream.on('error', () => resolve());
      res.on('error', () => resolve());
      res.on('close', () => resolve());
    });
  }
  return new Promise((resolve) => {
    let remaining = truncateBytes;
    const cut = (): void => {
      upstream.destroy();
      res.socket?.destroy();
      resolve();
    };
    upstream.on('data', (chunk: Buffer) => {
      if (remaining <= 0) return;
      const slice = chunk.subarray(0, remaining);
      remaining -= slice.length;
      if (remaining === 0) res.write(slice, cut);
      else res.write(slice);
    });
    upstream.on('end', () => {
      res.end();
      resolve();
    });
    upstream.on('error', () => {
      res.socket?.destroy();
      resolve();
    });
  });
}

export function startProxy(target: string, scenario: Scenario, options: ProxyOptions = {}): Promise<ProxyHandle> {
  const base = new URL(target);
  const rng = mulberry32(options.seed ?? 1);
  const rules = scenario;
  const remaining = scenario.map((rule) => rule.times ?? Number.POSITIVE_INFINITY);

  /** Rules matching this request, chosen with the seeded PRNG so runs replay. */
  const selectRule = (path: string, method: string): Rule | null => {
    const candidates: number[] = [];
    rules.forEach((rule, index) => {
      if (remaining[index] <= 0) return;
      if (rule.match.method && rule.match.method.toUpperCase() !== method) return;
      if (rule.match.pathPrefix && !path.startsWith(rule.match.pathPrefix)) return;
      candidates.push(index);
    });
    if (candidates.length === 0) return null;
    const chosen = candidates[Math.floor(rng() * candidates.length)];
    if (Number.isFinite(remaining[chosen])) remaining[chosen] -= 1;
    return rules[chosen];
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method ?? 'GET').toUpperCase();
    const path = req.url ?? '/';
    const body = await readBody(req);
    const rule = selectRule(path.split('?')[0], method);
    let truncateBytes: number | undefined;
    let copies = 1;

    for (const fault of rule?.faults ?? []) {
      if (fault.type === 'delay') {
        await sleep(fault.ms);
      } else if (fault.type === 'status') {
        const text = fault.body ?? '';
        res.writeHead(fault.code, {
          'content-type': 'text/plain; charset=utf-8',
          'content-length': String(Buffer.byteLength(text)),
        });
        res.end(text);
        return;
      } else if (fault.type === 'reset') {
        res.socket?.destroy();
        return;
      } else if (fault.type === 'duplicate') {
        copies = 2;
      } else if (fault.type === 'truncate') {
        truncateBytes = fault.bytes;
      }
    }

    try {
      const dest = new URL(path, base);
      const headers = outboundHeaders(base, req.headers, body);
      const responses = await Promise.all(
        Array.from({ length: copies }, () => sendUpstream(dest, method, headers, body)),
      );
      for (const extra of responses.slice(1)) {
        extra.on('error', () => {});
        extra.resume();
      }
      await relay(responses[0], res, truncateBytes);
    } catch {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('upstream error');
    }
  };

  const server = http.createServer((req, res) => {
    handle(req, res).catch(() => {
      res.destroy();
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}`,
        port,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections();
            server.close(() => done());
          }),
      });
    });
  });
}
