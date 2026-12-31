const SHADOW_ORIGIN = "https://api-staging.xrntkk.top";
const SIGNING_DOMAIN = "aegispot-edge-v1";
const INTERNAL_PREFIX = "x-aegispot-";
const TELEMETRY_HEADER = "x-aegispot-edge-telemetry";
const SIG_HEADER = "x-aegispot-edge-sig";
const BEACON_MODE = "async_edge_beacon";
const MIN_KEY_LENGTH = 32;
const KID_RE = /^[A-Za-z0-9_-]{1,16}$/;
// Inner tunnel / origin headers never exposed; the outer Pages edge mounts its own.
const FILTERED_RESPONSE_HEADERS = new Set([
  "alt-svc",
  "content-length",
  "nel",
  "report-to",
  "server",
  "x-powered-by",
]);
const NULL_BODY_STATUSES = new Set([204, 205, 304]);
// Cloudflare tunnel / origin failure statuses that fall back to the native Hugo 404.
const ORIGIN_FAILURE_STATUSES = new Set([502, 504, 520, 521, 522, 523, 524, 525, 526, 527, 530]);
// Platform-injected request headers excluded from the client header fingerprint.
const PLATFORM_HEADER_RE = /^(?:cf-|x-forwarded-|x-aegispot-)|^(?:cdn-loop|true-client-ip|x-real-ip)$/;

const EXACT_SHADOW_PATHS = new Set([
  "/.well-known/mcp.json",
  "/.well-known/openapi.json",
  "/.well-known/ai-plugin.json",
  "/.well-known/agent.json",
  "/.well-known/agent-card.json",
  "/openapi.json",
  "/swagger.json",
  "/api/swagger.json",
  "/v1/swagger.json",
  "/docs",
  "/swagger-ui",
  "/swagger-ui.html",
  "/redoc",
  "/v1/api-docs",
  "/v2/api-docs",
  "/api-docs",
  "/v1/models",
  "/v1/chat/completions",
  "/api/tags",
  "/config.json",
  "/appsettings.json",
  "/admin/config",
  "/debug/vars",
  "/mcp",
]);
const SHADOW_PREFIXES = [
  "/.git/",
  "/actuator/",
  "/api/v1/debug/",
  "/api/internal/",
  "/api/v1/internal/",
  "/api/v1/ops/",
  "/api/v1/client/",
  "/api/v1/audit/",
];
const V2_EXACT_SHADOW_PATHS = new Set(["/graphql", "/a2a", "/sse", "/llms.txt", "/llms-full.txt"]);
const V2_SHADOW_PREFIXES = ["/api/", "/v1/", "/.ci/", "/git/", "/simple/"];

function normalizePath(path) {
  return path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
}

// Static-domain binary / legacy VCS paths are answered at the edge with the native 404.
function isEdgeStaticBlockPath(path) {
  return path === "/.git/index" || path.startsWith("/.git/objects/") || path === "/.svn"
    || path.startsWith("/.svn/");
}

function isShadowPath(path, env = {}) {
  if (isEdgeStaticBlockPath(path)) return false;
  const normalized = normalizePath(path);
  if (EXACT_SHADOW_PATHS.has(path) || EXACT_SHADOW_PATHS.has(normalized)) return true;
  if (path.startsWith("/.env")) return true;
  if (path.startsWith("/mcp/")) return true;
  if (SHADOW_PREFIXES.some((prefix) => path.startsWith(prefix))) return true;
  for (const resource of ["/api/v1/services", "/api/v1/deployments", "/api/v1/projects"]) {
    if (path === resource || path.startsWith(resource + "/")) return true;
  }
  if (env.AEGISPOT_ROUTE_SET === "v1") {
    if (path.startsWith("/_t/cb/")) return true;
  } else {
    if (V2_EXACT_SHADOW_PATHS.has(path) || V2_EXACT_SHADOW_PATHS.has(normalized)) return true;
    if (V2_SHADOW_PREFIXES.some((prefix) => path.startsWith(prefix))) return true;
  }
  return false;
}

function hasInternalRequestHeaders(headers) {
  for (const name of headers.keys()) {
    if (name.toLowerCase().startsWith(INTERNAL_PREFIX)) return true;
  }
  return false;
}

function stripInternalRequestHeaders(headers) {
  for (const name of [...headers.keys()]) {
    if (name.toLowerCase().startsWith(INTERNAL_PREFIX)) headers.delete(name);
  }
}

function sanitizeAssetRequest(request) {
  if (!hasInternalRequestHeaders(request.headers)) return request;
  const cleaned = new Request(request);
  stripInternalRequestHeaders(cleaned.headers);
  return cleaned;
}

function responseHeaders(source, bodyWasRewritten, keepLength = false, status = 200) {
  const headers = new Headers();
  for (const [name, value] of source) {
    const lower = name.toLowerCase();
    if (lower === "content-length" && keepLength) {
      headers.append(name, value);
      continue;
    }
    if (FILTERED_RESPONSE_HEADERS.has(lower)) continue;
    if (lower.startsWith("cf-") || lower.startsWith(INTERNAL_PREFIX)) continue;
    if (bodyWasRewritten && lower === "etag") continue;
    headers.append(name, value);
  }
  const isHtml404 = status === 404
    && (headers.get("content-type") || "").toLowerCase().includes("text/html");
  if (!headers.has("cache-control") && status !== 304 && !isHtml404) {
    headers.set("cache-control", "no-store");
  }
  return headers;
}

// ---- WebCrypto HMAC-SHA256 signed edge telemetry ----

const keyCache = new Map();
const encoder = new TextEncoder();

function toHex(buffer) {
  return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function b64url(text) {
  const bytes = encoder.encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256Hex16(text) {
  return toHex(await crypto.subtle.digest("SHA-256", encoder.encode(text))).slice(0, 16);
}

function hmacKey(secret) {
  let pending = keyCache.get(secret);
  if (!pending) {
    pending = crypto.subtle.importKey(
      "raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
    );
    keyCache.set(secret, pending);
  }
  return pending;
}

function signingConfig(env) {
  const secret = env.AEGISPOT_EDGE_HMAC_KEY;
  if (typeof secret !== "string" || secret.length < MIN_KEY_LENGTH) return null;
  const kid = typeof env.AEGISPOT_EDGE_KID === "string" && KID_RE.test(env.AEGISPOT_EDGE_KID)
    ? env.AEGISPOT_EDGE_KID
    : "k1";
  return { secret, kid };
}

function newNonce() {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return toHex(bytes);
}

function normalizeAcceptEncoding(value) {
  if (!value) return "";
  const tokens = value.split(",").map((part) => part.split(";")[0].trim().toLowerCase()).filter(Boolean);
  return [...new Set(tokens)].sort().join(",");
}

function secChMask(headers) {
  let mask = 0;
  if (headers.has("sec-ch-ua")) mask |= 1;
  if (headers.has("sec-ch-ua-mobile") || headers.has("sec-ch-ua-platform")) mask |= 2;
  if (headers.has("sec-fetch-mode") || headers.has("sec-fetch-site") || headers.has("sec-fetch-dest")) mask |= 4;
  if (headers.has("accept-language")) mask |= 8;
  return mask;
}

function numberOrNull(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringOrNull(value) {
  return typeof value === "string" && value ? value.slice(0, 128) : null;
}

async function buildTelemetry(request, url, mode) {
  const cf = request.cf || {};
  const headers = request.headers;
  const names = [...headers.keys()].map((n) => n.toLowerCase()).filter((n) => !PLATFORM_HEADER_RE.test(n));
  const ip = headers.get("cf-connecting-ip");
  const bot = cf.botManagement || null;
  return {
    v: 1,
    mode,
    om: request.method.toUpperCase(),
    ip: ip || null,
    ip_ver: ip ? (ip.includes(":") ? 6 : 4) : null,
    site: url.host.toLowerCase(),
    ray: stringOrNull(headers.get("cf-ray")),
    colo: stringOrNull(cf.colo),
    asn: numberOrNull(cf.asn),
    aso: stringOrNull(cf.asOrganization),
    country: stringOrNull(cf.country),
    http_proto: stringOrNull(cf.httpProtocol),
    tls_ver: stringOrNull(cf.tlsVersion),
    tls_cipher: stringOrNull(cf.tlsCipher),
    tcp_rtt_ms: numberOrNull(cf.clientTcpRtt),
    hdr_count: names.length,
    hdr_seq_hash: names.length ? await sha256Hex16(names.join("\n")) : null,
    hdr_set_hash: names.length ? await sha256Hex16([...new Set(names)].sort().join("\n")) : null,
    ae_norm: normalizeAcceptEncoding(headers.get("accept-encoding")),
    sec_ch_mask: secChMask(headers),
    cf_bot: {
      score: bot ? numberOrNull(bot.score) : null,
      verified_bot: bot && typeof bot.verifiedBot === "boolean" ? bot.verifiedBot : null,
      ja3_hash: bot ? stringOrNull(bot.ja3Hash) : null,
      ja4: bot ? stringOrNull(bot.ja4) : null,
    },
  };
}

async function signTelemetry(config, method, host, rawPath, rawQuery, telemetry) {
  const ts = String(Date.now());
  const nonce = newNonce();
  const payload = b64url(JSON.stringify(telemetry));
  const message = [
    SIGNING_DOMAIN,
    config.kid,
    ts,
    nonce,
    method.toUpperCase(),
    host.toLowerCase(),
    await sha256Hex16(`${rawPath}?${rawQuery}`),
    payload,
  ].join("\n");
  const key = await hmacKey(config.secret);
  const sig = toHex(await crypto.subtle.sign("HMAC", key, encoder.encode(message)));
  return {
    telemetry: payload,
    signature: `v1,kid=${config.kid},ts=${ts},nonce=${nonce},sig=${sig}`,
  };
}

async function applySignedTelemetry(target, request, url, env, method, mode) {
  const config = signingConfig(env);
  if (!config) return false;
  try {
    const upstreamUrl = new URL(target.url);
    const telemetry = await buildTelemetry(request, url, mode);
    const signed = await signTelemetry(
      config, method, url.host, upstreamUrl.pathname, upstreamUrl.search.replace(/^\?/, ""), telemetry,
    );
    target.headers.set(TELEMETRY_HEADER, signed.telemetry);
    target.headers.set(SIG_HEADER, signed.signature);
    return true;
  } catch (_error) {
    // Signing failures degrade to unsigned forwarding; the origin then treats it as ordinary.
    return false;
  }
}

function applyForwardingHeaders(target, request, url, env) {
  stripInternalRequestHeaders(target.headers);
  const clientIp = request.headers.get("cf-connecting-ip");
  if (clientIp) {
    target.headers.set("x-forwarded-for", clientIp);
    target.headers.set("x-real-ip", clientIp);
    // Transitional legacy token, kept until AEGISPOT_ALLOW_LEGACY_EDGE_TOKEN is disabled.
    if (env.AEGISPOT_EDGE_TOKEN) {
      target.headers.set("x-aegispot-client-ip", clientIp);
      target.headers.set("x-aegispot-edge-token", env.AEGISPOT_EDGE_TOKEN);
    }
  }
  target.headers.set("x-forwarded-host", url.host);
  target.headers.set("x-forwarded-proto", "https");
}

async function postSignedEdgeBeacon(request, env, url) {
  try {
    if (!signingConfig(env)) return;
    const beacon = new Request(new URL(url.pathname + url.search, SHADOW_ORIGIN), {
      method: "HEAD",
      headers: request.headers,
    });
    applyForwardingHeaders(beacon, request, url, env);
    if (!(await applySignedTelemetry(beacon, request, url, env, "HEAD", BEACON_MODE))) return;
    await fetch(beacon, { cf: { cacheEverything: false, cacheTtl: 0 } });
  } catch (_error) {
    // Telemetry is best effort and never affects the visitor response.
  }
}

async function nativeNotFound(request, env, publicOrigin) {
  const method = request.method.toUpperCase() === "HEAD" ? "HEAD" : "GET";
  const fallbackReq = new Request(`${publicOrigin}/__404__`, {
    method,
    headers: request.headers,
  });
  stripInternalRequestHeaders(fallbackReq.headers);
  const response = await env.ASSETS.fetch(fallbackReq);
  if (response.status === 404) return response;
  return new Response(response.body, { status: 404, statusText: "Not Found", headers: response.headers });
}

async function forwardToShadow(request, env) {
  const url = new URL(request.url);
  const publicOrigin = `${url.protocol}//${url.host}`;
  const upstreamUrl = new URL(url.pathname + url.search, SHADOW_ORIGIN);
  const upstreamRequest = new Request(upstreamUrl, request);
  applyForwardingHeaders(upstreamRequest, request, url, env);

  await applySignedTelemetry(upstreamRequest, request, url, env, request.method, "inline");
  let response;
  try {
    response = await fetch(upstreamRequest, {
      cf: { cacheEverything: false, cacheTtl: 0 },
    });
  } catch (_error) {
    return nativeNotFound(request, env, publicOrigin);
  }
  if (ORIGIN_FAILURE_STATUSES.has(response.status)) {
    return nativeNotFound(request, env, publicOrigin);
  }
  const contentType = response.headers.get("content-type") || "";
  const isEventStream = contentType.toLowerCase().includes("text/event-stream");
  const isText = /^(?:text\/|application\/(?:json|json-seq|x-ndjson)|application\/.*\+json)/i.test(
    contentType,
  );
  const isHead = request.method.toUpperCase() === "HEAD";
  if (isEventStream || !isText || isHead || NULL_BODY_STATUSES.has(response.status)) {
    return new Response(NULL_BODY_STATUSES.has(response.status) || isHead ? null : response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: responseHeaders(response.headers, false, isHead, response.status),
    });
  }
  const original = await response.text();
  const body = original.split(SHADOW_ORIGIN).join(publicOrigin);
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: responseHeaders(response.headers, body !== original, false, response.status),
  });
}

export { isShadowPath, isEdgeStaticBlockPath };

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (isEdgeStaticBlockPath(path)) {
      ctx?.waitUntil?.(postSignedEdgeBeacon(request, env, url));
      return nativeNotFound(request, env, `${url.protocol}//${url.host}`);
    }
    if (!isShadowPath(path, env)) return env.ASSETS.fetch(sanitizeAssetRequest(request));
    return forwardToShadow(request, env);
  },
};
