# jitter

[![CI](https://github.com/M-2000-0/jitter/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/M-2000-0/jitter/actions/workflows/ci.yml)

An HTTP proxy that injects latency, 5xx responses, truncated bodies, connection resets, and duplicate deliveries from a declarative scenario, to test whether your client actually retries correctly.

**The failure it prevents:** retry logic that is only tested against a happy server. Duplicate charges, lost writes, and retry storms all live in the gap between "the request failed" and "did the server process it?"

## Usage

```ts
import { startProxy } from './src/proxy.ts';

const proxy = await startProxy(
  'http://127.0.0.1:8080',
  [
    { match: { pathPrefix: '/charge' }, faults: [{ type: 'status', code: 503 }], times: 1 },
    { match: { method: 'POST' }, faults: [{ type: 'delay', ms: 300 }] },
  ],
  { seed: 42 },
);

// proxy.url is http://127.0.0.1:<ephemeral port>
await fetch(proxy.url + '/charge', { method: 'POST' });

await proxy.close();
```

## API

`startProxy(target, scenario, options?) → Promise<{ url, port, close }>`

- `target`: base URL of the real upstream (callers replace that URL with `proxy.url`).
- `scenario`: array of rules — `{ match: { method?, pathPrefix? }, faults: Fault[], times?: number }`. A rule with `times` is eligible for that many matches, then is skipped.
- `options.seed`: seed for the internal mulberry32 PRNG (default `1`). When several rules match one request, the PRNG picks which rule applies, so a fixed seed plus an identical request sequence reproduces the same fault decisions. `times` counters are per proxy instance.

Faults in a rule run in declaration order:

| Fault | Effect |
| --- | --- |
| `{ type: 'delay', ms }` | Wait `ms` before forwarding. |
| `{ type: 'status', code, body? }` | Respond with that status and body; upstream is never contacted. |
| `{ type: 'truncate', bytes }` | Forward upstream status and headers (including the full `Content-Length`), send only `bytes` of body, then destroy the client socket. |
| `{ type: 'reset' }` | Destroy the client socket before any response is written. |
| `{ type: 'duplicate' }` | Send the same request upstream twice and relay the first response, so the upstream sees two requests for one client call. |

When no rule matches, the proxy forwards method, path, headers, and body to the target and streams the response back unchanged. Scenarios are plain JSON-compatible data, but there is no scenario file loader: rules are passed to `startProxy` directly. There is no client-wrapping assertion mode; tests observe proxy behaviour with a normal HTTP client.

## Tests

`node --test` (Node 24, no dependencies). Seven tests: pass-through, delay, status override (with `times`), truncate, reset, duplicate, and seeded determinism across 40 requests. Upstream and proxy both bind port 0 on 127.0.0.1.

Status: passing — 7 tests on CI ([run history](https://github.com/M-2000-0/jitter/actions)).

---

Part of a ten-repo systems portfolio — [M-2000-0](https://github.com/M-2000-0). MIT licensed.
