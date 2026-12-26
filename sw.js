const PREFIX = "maden-zindan-";
const CACHE = PREFIX + "v1";
const INDEX = new URL("./", self.registration.scope).href;
let staging = Promise.resolve();

function withinScope(url) {
  return url.origin === self.location.origin && url.href.startsWith(self.registration.scope);
}

function refsFromHtml(text, base) {
  const refs = [];
  const pattern = /(?:src|href)\s*=\s*["']([^"']+)["']/gi;
  let match;
  while ((match = pattern.exec(text))) {
    const value = match[1];
    if (/^(?:https?:|data:|#)/i.test(value)) continue;
    const url = new URL(value, base);
    if (withinScope(url)) refs.push(url.href);
  }
  return refs;
}

function refsFromCss(text, base) {
  const refs = [];
  const pattern = /url\(\s*["']?([^"')]+)["']?\s*\)/gi;
  let match;
  while ((match = pattern.exec(text))) {
    const value = match[1].trim();
    if (/^(?:https?:|data:|#)/i.test(value)) continue;
    const url = new URL(value, base);
    if (withinScope(url)) refs.push(url.href);
  }
  return refs;
}

async function collect(indexResponse) {
  const indexText = await indexResponse.clone().text();
  const refs = refsFromHtml(indexText, INDEX);
  const manifestUrl = new URL("./manifest.webmanifest", self.registration.scope).href;
  refs.push(manifestUrl);
  if (manifestUrl) {
    try {
      const response = await fetch(manifestUrl, { cache: "reload" });
      if (response.ok) {
        refs.push(manifestUrl);
        const manifest = await response.clone().json();
        for (const icon of manifest.icons || []) refs.push(new URL(icon.src, manifestUrl).href);
      }
    } catch { /* Optional manifest. */ }
  }
  const pending = refs.slice();
  for (let i = 0; i < pending.length; i += 1) {
    if (!/\.css(?:$|\?)/i.test(pending[i])) continue;
    const response = await fetch(pending[i], { cache: "reload" });
    if (!response.ok) throw new Error("CSS unavailable");
    pending.push(...refsFromCss(await response.clone().text(), pending[i]));
  }
  return { text: indexText, urls: Array.from(new Set(pending)) };
}

async function stageDeployment(cache, response) {
  const text = await response.clone().text();
  const previous = await cache.match(INDEX, { ignoreVary: true });
  if (previous && await previous.clone().text() === text) return;
  const deployment = await collect(response);
  const staged = [];
  for (const url of deployment.urls) {
    if (url === INDEX) continue;
    if (/\/assets\/[^/]+-[\w-]+\.[\w]+(?:\?|$)/.test(new URL(url).pathname) && await cache.match(url)) continue;
    const asset = await fetch(url, { cache: "reload" });
    if (!asset.ok) throw new Error("Asset unavailable");
    staged.push([url, asset]);
  }
  for (const [url, asset] of staged) await cache.put(url, asset);
  await cache.put(INDEX, response.clone());
  const keep = new Set([INDEX, ...deployment.urls]);
  for (const request of await cache.keys()) if (withinScope(new URL(request.url)) && !keep.has(request.url)) await cache.delete(request);
}

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const response = await fetch(INDEX, { cache: "reload" });
    if (!response.ok) throw new Error("Index unavailable");
    const cache = await caches.open(CACHE);
    await stageDeployment(cache, response);
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) if (key.startsWith(PREFIX) && key !== CACHE) await caches.delete(key);
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== "GET" || !withinScope(url)) return;
  if (request.mode === "navigate") {
    const cachePromise = caches.open(CACHE);
    const network = fetch(request).then((response) => ({ response, copy: response.ok ? response.clone() : null }));
    event.respondWith(cachePromise.then(async (cache) => {
      const cached = await cache.match(INDEX, { ignoreVary: true });
      if (!cached) return network.then(({ response }) => response, () => Response.error());
      return new Promise((resolve) => {
        let settled = false;
        const finish = (response) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(response);
        };
        const timer = setTimeout(() => finish(cached), 4000);
        network.then(({ response }) => finish(response), () => finish(cached));
      });
    }));
    event.waitUntil(network.then(async ({ copy }) => {
      if (!copy) return;
      const cache = await cachePromise;
      staging = staging.catch(() => undefined).then(() => stageDeployment(cache, copy)).catch(() => undefined);
      return staging;
    }, () => undefined));
    return;
  }
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    if (/\/assets\/[^/]+-[\w-]+\.[\w]+(?:\?|$)/.test(url.pathname)) {
      const cached = await cache.match(request, { ignoreVary: true });
      if (cached) return cached;
      try {
        const response = await fetch(request);
        if (response.ok) await cache.put(request, response.clone());
        return response;
      } catch { return Response.error(); }
    }
    try {
      const response = await fetch(request);
      if (response.ok) await cache.put(request, response.clone());
      return response;
    } catch { return (await cache.match(request, { ignoreVary: true })) || Response.error(); }
  })());
});
