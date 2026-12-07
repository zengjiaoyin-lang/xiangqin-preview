const base = new URL(self.registration.scope);
const text = new TextEncoder();
const privateHeaders = {'Cache-Control':'no-store', 'Referrer-Policy':'no-referrer', 'X-Content-Type-Options':'nosniff'};
const accessMessage = '请通过完整的专属预览链接访问。';
let keyInMemory;
let restoringAccess;
let database;
let releaseRequest;
let releaseChecked = 0;
let cachedIndex;

self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

function openDatabase() {
  if (!database) {
    database = new Promise((resolve, reject) => {
      const request = indexedDB.open('xiangqin-pages-access:' + base.pathname, 1);
      request.onupgradeneeded = () => request.result.createObjectStore('access');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }
  return database;
}

async function savedAccess(save) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('access', save ? 'readwrite' : 'readonly');
    const store = tx.objectStore('access');
    const request = save ? store.put(save, 'session') : store.get('session');
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = () => reject(tx.error);
    tx.onerror = () => reject(tx.error);
  });
}

async function sessionKey() {
  restoringAccess ??= savedAccess().catch(() => null);
  const access = keyInMemory || await restoringAccess;
  if (access && access.expires > Date.now()) {
    keyInMemory = access;
    return access.key;
  }
  return null;
}

function latestRelease() {
  if (!releaseRequest || Date.now() - releaseChecked > 8000) {
    releaseChecked = Date.now();
    const url = new URL('release.json', base);
    url.searchParams.set('v', Math.floor(releaseChecked / 10000));
    releaseRequest = fetch(url, {cache:'no-store'}).then(async response => {
      if (!response.ok) throw Error('无法读取预览版本。');
      const release = await response.json();
      if (!/^[a-f0-9]{64}$/.test(release.index) || !/^[a-f0-9]{20}$/.test(release.version)) throw Error('预览版本无效。');
      return release;
    }).catch(error => { releaseRequest = null; throw error; });
  }
  return releaseRequest;
}

async function openObject(id, name, compressed, key) {
  const response = await fetch(new URL('objects/' + id + '.bin', base));
  if (!response.ok) throw Error('预览资源暂时无法加载，请刷新重试。');
  const bytes = new Uint8Array(await response.arrayBuffer());
  const plain = await crypto.subtle.decrypt({
    name:'AES-GCM',
    iv:bytes.subarray(0, 12),
    additionalData:text.encode(name)
  }, key, bytes.subarray(12));
  const body = new Response(plain).body;
  return new Response(compressed ? body.pipeThrough(new DecompressionStream('gzip')) : body);
}

async function routeIndex(release, key) {
  if (cachedIndex?.id === release.index && cachedIndex.key === key) return cachedIndex.routes;
  const entry = {id:release.index, key};
  entry.routes = openObject(release.index, 'github-pages/index/v1', true, key)
    .then(response => response.json())
    .catch(error => { if (cachedIndex === entry) cachedIndex = null; throw error; });
  cachedIndex = entry;
  return entry.routes;
}

self.addEventListener('message', event => {
  const port = event.ports[0];
  if (event.data?.type !== 'open-preview' || !port || !event.source?.url.startsWith(base.href)) return;
  event.waitUntil((async () => {
    try {
      const key = event.data.key || await sessionKey();
      if (!key) throw Error(accessMessage);
      await routeIndex(await latestRelease(), key);
      if (event.data.key) {
        keyInMemory = {key, expires:Date.now() + 30 * 86400000};
        await savedAccess(keyInMemory).catch(() => {});
      }
      port.postMessage({ok:true});
    } catch (error) {
      port.postMessage({ok:false, message:error.name === 'OperationError' ? accessMessage : error.message});
    } finally {
      port.close();
    }
  })());
});

async function serve(request, name, url) {
  if (name === 'version') return Response.json({version:(await latestRelease()).version}, {headers:privateHeaders});
  const key = await sessionKey();
  if (!key) {
    if (request.mode === 'navigate') {
      const entry = new URL(base);
      entry.searchParams.set('next', url.pathname.slice(base.pathname.length) + url.search);
      return Response.redirect(entry);
    }
    return new Response(accessMessage, {status:401, headers:privateHeaders});
  }
  const release = await latestRelease();
  const routes = await routeIndex(release, key);
  if (!Object.hasOwn(routes, name)) return new Response('页面未找到。', {status:404, headers:privateHeaders});
  const [id, type, compressed] = routes[name];
  const headers = {...privateHeaders, 'Content-Type':type};
  if (request.method === 'HEAD') return new Response(null, {headers});
  const object = await openObject(id, name, compressed, key);
  if (name.endsWith('.html')) {
    const markup = (await object.text()).replace(/<html\b/i, '<html data-preview-version="' + release.version + '"');
    return new Response(markup, {headers});
  }
  return new Response(object.body, {headers});
}

self.addEventListener('fetch', event => {
  const {request} = event;
  const url = new URL(request.url);
  if (!['GET','HEAD'].includes(request.method) || !url.href.startsWith(base.href)) return;
  let name;
  try { name = decodeURIComponent(url.pathname.slice(base.pathname.length)); }
  catch { return; }
  if (['', 'index.html', 'worker.js', 'release.json'].includes(name) || name.startsWith('objects/')) return;
  event.respondWith(serve(request, name, url).catch(() =>
    new Response('预览资源暂时无法加载，请刷新重试。', {status:503, headers:privateHeaders})
  ));
});
