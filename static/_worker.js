const SHADOW_ORIGIN = "https://api-staging.xrntkk.top";
const FILTERED_RESPONSE_HEADERS = [
  "alt-svc",
  "cf-cache-status",
  "cf-ray",
  "content-length",
  "nel",
  "report-to",
  "server",
];

function isShadowPath(path) {
  const normalized = path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
  const exact = new Set([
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
    "/wp-admin",
    "/phpmyadmin",
    "/console",
  ]);
  if (exact.has(path) || exact.has(normalized)) return true;
  if (path.startsWith("/.env")) return true;
  if (path.startsWith("/mcp/")) return true;
  const prefixes = [
    "/.git/",
    "/.svn/",
    "/actuator/",
    "/_t/cb/",
    "/api/v1/debug/",
    "/api/internal/",
    "/api/v1/internal/",
    "/api/v1/ops/",
    "/api/v1/client/",
    "/api/v1/audit/",
    "/wp-admin/",
    "/phpmyadmin/",
    "/console/",
  ];
  if (prefixes.some((prefix) => path.startsWith(prefix))) return true;
  for (const resource of ["/api/v1/services", "/api/v1/deployments", "/api/v1/projects"]) {
    if (path === resource || path.startsWith(resource + "/")) return true;
  }
  return false;
}

function responseHeaders(source, bodyWasRewritten) {
  const headers = new Headers(source);
  for (const name of FILTERED_RESPONSE_HEADERS) headers.delete(name);
  if (bodyWasRewritten) headers.delete("etag");
  headers.set("cache-control", "no-store");
  headers.set("x-content-type-options", "nosniff");
  return headers;
}

async function forwardToShadow(request, env) {
  const url = new URL(request.url);
  const publicOrigin = `${url.protocol}//${url.host}`;
  const upstreamUrl = new URL(url.pathname + url.search, SHADOW_ORIGIN);
  const upstreamRequest = new Request(upstreamUrl, request);
  const clientIp = request.headers.get("cf-connecting-ip");
  if (clientIp) {
    upstreamRequest.headers.set("x-forwarded-for", clientIp);
    upstreamRequest.headers.set("x-real-ip", clientIp);
    if (env.AEGISPOT_EDGE_TOKEN) {
      upstreamRequest.headers.set("x-aegispot-client-ip", clientIp);
      upstreamRequest.headers.set("x-aegispot-edge-token", env.AEGISPOT_EDGE_TOKEN);
    }
  }
  upstreamRequest.headers.set("x-forwarded-host", url.host);
  upstreamRequest.headers.set("x-forwarded-proto", "https");

  try {
    const response = await fetch(upstreamRequest, {
      cf: { cacheEverything: false, cacheTtl: 0 },
    });
    const contentType = response.headers.get("content-type") || "";
    const isEventStream = contentType.toLowerCase().includes("text/event-stream");
    const isText = /^(?:text\/|application\/(?:json|json-seq|x-ndjson)|application\/.*\+json)/i.test(
      contentType,
    );
    if (isEventStream || !isText) {
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: responseHeaders(response.headers, false),
      });
    }
    const original = await response.text();
    const body = original.split(SHADOW_ORIGIN).join(publicOrigin);
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: responseHeaders(response.headers, body !== original),
    });
  } catch (_error) {
    return new Response(JSON.stringify({ error: { code: "edge_gateway_unavailable" } }), {
      status: 502,
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
    });
  }
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (!isShadowPath(path)) return env.ASSETS.fetch(request);
    return forwardToShadow(request, env);
  },
};
