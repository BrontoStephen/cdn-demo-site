/**
 * Bronto CDN Demo — k6 Traffic Generator
 *
 * Sends traffic through all three CDN providers simultaneously, generating
 * varied log entries (cache hits, misses, 4xx errors, different paths)
 * that flow into Bronto via each CDN's native log streaming mechanism.
 *
 * Usage:
 *   k6 run traffic-generator.js
 *
 * With custom hostnames:
 *   k6 run -e CF_HOST=cdn-cf.yourdomain.com \
 *          -e FASTLY_HOST=cdn-fastly.yourdomain.com \
 *          -e AKAMAI_HOST=cdn-akamai.yourdomain.com \
 *          traffic-generator.js
 *
 * Prerequisites:
 *   npm install -g k6
 *   (or: brew install k6 on macOS)
 *
 * CDN hostnames — update these to match your DNS config:
 *   cdn-cf.yourdomain.com      → CNAME to Cloudflare proxied domain
 *   cdn-fastly.yourdomain.com  → CNAME to your Fastly service domain
 *   cdn-akamai.yourdomain.com  → CNAME to your Akamai property hostname
 */

import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter, Rate } from 'k6/metrics';

// ── Configuration ────────────────────────────────────────────────────────────

const CF_HOST     = __ENV.CF_HOST     || 'cdn-cf.yourdomain.com';
const FASTLY_HOST = __ENV.FASTLY_HOST || 'cdn-fastly.yourdomain.com';
const AKAMAI_HOST = __ENV.AKAMAI_HOST || 'cdn-akamai.yourdomain.com';

// Traffic shape — adjust for your demo
export const options = {
  scenarios: {
    // Steady low-volume traffic across all three CDNs
    steady: {
      executor: 'constant-vus',
      vus: 6,          // 2 VUs per CDN
      duration: '5m',
    },
    // Brief burst to generate throughput spikes visible in Bronto
    burst: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '30s', target: 30 },
        { duration: '30s', target: 30 },
        { duration: '30s', target: 0 },
      ],
      startTime: '2m',  // fires 2 minutes into the run
    },
  },
  thresholds: {
    http_req_duration: ['p95<2000'],
    http_req_failed:   ['rate<0.15'],  // allow some 404s (intentional)
  },
};

// ── Custom metrics ────────────────────────────────────────────────────────────

const cfRequests     = new Counter('cloudflare_requests');
const fastlyRequests = new Counter('fastly_requests');
const akamaiRequests = new Counter('akamai_requests');
const cacheHits      = new Counter('cache_hits');
const cacheMisses    = new Counter('cache_misses');
const errorRate      = new Rate('error_rate');

// ── URL paths — varied to produce interesting log data ────────────────────────

const PATHS = [
  '/',                          // HTML — typically not cached
  '/products',                  // HTML
  '/about',                     // HTML
  '/cache-test',                // HTML
  '/api/status',                // JSON — long TTL, cache hits after warmup
  '/assets/style.css',          // CSS — static, strong cache
  '/assets/app.js',             // JS  — static, strong cache
  '/assets/hero.jpg',           // Image — large, strong cache
  '/assets/logo.svg',           // Image — small, strong cache
  '/assets/hero.jpg?bust=' + Math.random(), // Cache-busting query → MISS
  '/this-does-not-exist',       // Intentional 404
  '/products/item-999',         // Another 404 — tests error rate monitoring
];

// ── Helpers ───────────────────────────────────────────────────────────────────

function pickPath() {
  return PATHS[Math.floor(Math.random() * PATHS.length)];
}

function isCacheHit(res) {
  // Each CDN uses a different header/value to indicate a cache hit.
  // Check all three conventions.
  const cfStatus    = res.headers['Cf-Cache-Status']   || '';
  const fastlyState = res.headers['X-Cache']           || '';
  const akamaiCache = res.headers['X-Check-Cacheable'] || '';

  return cfStatus === 'HIT' ||
         fastlyState.includes('HIT') ||
         akamaiCache === 'yes';
}

function requestCDN(host, provider, counter) {
  const path = pickPath();
  const url  = `https://${host}${path}`;

  const res = http.get(url, {
    headers: {
      'User-Agent': 'BrontoCDNDemo/1.0 k6',
      'Accept':     'text/html,application/json,*/*',
    },
    tags: { provider, path },
  });

  counter.add(1);

  const hit = isCacheHit(res);
  if (hit)  cacheHits.add(1,   { provider });
  else      cacheMisses.add(1, { provider });

  const ok = check(res, {
    [`${provider} status is 2xx or 404`]: (r) =>
      (r.status >= 200 && r.status < 300) || r.status === 404,
  });

  errorRate.add(!ok, { provider });

  return res;
}

// ── Main VU function ──────────────────────────────────────────────────────────

export default function () {
  // Distribute VUs across providers. Each VU targets one provider based on its ID.
  const vuIndex = __VU % 3;

  if (vuIndex === 0) {
    requestCDN(CF_HOST,     'cloudflare', cfRequests);
  } else if (vuIndex === 1) {
    requestCDN(FASTLY_HOST, 'fastly',     fastlyRequests);
  } else {
    requestCDN(AKAMAI_HOST, 'akamai',     akamaiRequests);
  }

  sleep(Math.random() * 2 + 0.5); // 0.5–2.5s think time between requests
}

// ── Summary ───────────────────────────────────────────────────────────────────

export function handleSummary(data) {
  const req  = data.metrics.http_reqs?.values?.count || 0;
  const hits = data.metrics.cache_hits?.values?.count || 0;
  const misses = data.metrics.cache_misses?.values?.count || 0;
  const hitRate = req > 0 ? ((hits / (hits + misses)) * 100).toFixed(1) : 'n/a';

  console.log('\n── Bronto CDN Demo Traffic Summary ──');
  console.log(`Total requests : ${req}`);
  console.log(`Cloudflare     : ${data.metrics.cloudflare_requests?.values?.count || 0}`);
  console.log(`Fastly         : ${data.metrics.fastly_requests?.values?.count || 0}`);
  console.log(`Akamai         : ${data.metrics.akamai_requests?.values?.count || 0}`);
  console.log(`Cache hit rate : ${hitRate}%`);
  console.log('──────────────────────────────────────');
  console.log('Check Bronto for logs from all three providers.');

  return { stdout: '' }; // suppress default k6 JSON summary to stdout
}
