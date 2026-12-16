/* 深圳八上地理真题站 · Service Worker
   目标：第二次打开接近 0 秒；首次打开也不拖慢。
   策略：
     · 核心（html/meta/dict/c 索引）→ install 时预缓存
     · d 题干层 / t 题干池        → 首次访问后空闲时后台补，下次瞬时
     · x 解析片 / images 配图      → 用的时候才缓存（stale-while-revalidate）
     · 导航请求                    → network-first，离线回落缓存
   版本号必须随构建同步，否则旧缓存不会失效。 */
const BUILD = '2026-12-16-a';
const CORE_CACHE  = 'sz8dgeo-core-'  + BUILD;
const DATA_CACHE  = 'sz8dgeo-data-'  + BUILD;
const IMG_CACHE   = 'sz8dgeo-img-'   + BUILD;

/* install 阶段必缓存：只放"打开就能用"的最小集合，避免拖慢安装 */
/* 只预缓存导航壳：meta/dict 已内联进 HTML，数据走 fastly CDN、图片走 gcore CDN，
   都不再需要同源预缓存；若在这里等 github.io 的慢资源，install 会卡十几秒导致 SW 不激活。 */
const CORE_ASSETS = [
  './',
  './index.html'
];
/* 核心分片不在安装期预取：否则和首屏抢带宽（5 片 290KB）。
   改为运行时首次请求时缓存，用户第二次打开就是秒开。 */

/* 后台补缓存清单：拿题/搜索要用，但不阻塞安装 */
const X_COUNT = 26;   // 解析片数量，随构建同步（当前 x0..x25）
const WARM_ASSETS = ['./data/d2.r2.js','./data/d1.r2.js','./data/t2.r2.js','./data/t1.r2.js'];

self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const c = await caches.open(CORE_CACHE);
    // 逐个 add，单个失败不连坐整个安装
    await Promise.all(CORE_ASSETS.map(u =>
      c.add(new Request(u, { cache: 'reload' })).catch(() => {})
    ));
    self.skipWaiting();
  })());
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    // 清掉所有非当前版本的缓存
    const keys = await caches.keys();
    await Promise.all(keys
      // 清掉本项目所有旧版本缓存（前缀 sz8dgeo-），否则升级 BUILD 后
      // 旧缓存永不失效，老用户会一直拿到旧的 index.html/数据/图片而显示异常。
      .filter(k => k.startsWith('sz8dgeo-') && ![CORE_CACHE, DATA_CACHE, IMG_CACHE].includes(k))
      .map(k => caches.delete(k)));
    await self.clients.claim();
    /* 不再在激活后立刻拉 d/t：那会和首屏/首题抢带宽。
       等页面空闲时主动 postMessage({type:'warm'}) 再补，且只补常用片。 */
  })());
});

/* 后台补缓存。分两批：
   第一批 WARM_ASSETS（题干层+题干池，约 1.4MB）——关系到"拿题快"，优先补；
   第二批 X_ASSETS（解析片，约 4MB）——用户在学，迟早要用，空闲时补齐，
   这样断网也能看解析。两批都用串行 + 单文件失败跳过，不跟首屏抢带宽。 */
function allExplPaths() {
  const out = [];
  for (let i = 0; i < X_COUNT; i++) out.push('./data/x' + i + '.r2.js');
  return out;
}
let _warming = null;
function warm(alsoExpl) {
  if (_warming) return _warming;
  _warming = (async () => {
    const c = await caches.open(DATA_CACHE);
    const push = async list => {
      for (const u of list) {
        try {
          const key = new URL(u, self.location.href).toString();  // 不带查询串
          if (await c.match(key)) continue;
          await c.add(new Request(u, { cache: 'reload' }));
        } catch (e) { /* 单个失败跳过 */ }
      }
    };
    await push(WARM_ASSETS);
    // 解析片 1MB：默认不预热，看解析时按需取并缓存即可；
    // 后台全量预热会和首题/图片抢带宽，慢网下反而更慢。
    if (alsoExpl === true) await push(allExplPaths());
  })().catch(() => {});
  return _warming;
}

/* 去掉查询串，用于缓存匹配。
   页面为了刷版本会带 ?v=xxx，但预缓存的是不带参的路径，
   不归一化就会永远命中不了缓存、白下载。 */
function normReq(req){
  const u=new URL(req.url);
  u.search='';
  return new Request(u.toString(),{method:'GET'});
}

/* 判断请求类型 */
function kindOf(url) {
  const u = new URL(url);
  if (u.origin !== self.location.origin) return 'other';
  const p = u.pathname;
  if (p.endsWith('/') || p.endsWith('.html')) return 'nav';
  if (p.includes('/images/')) return 'img';
  if (p.includes('/data/')) return 'data';
  return 'other';
}

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const kind = kindOf(req.url);

  /* ① 页面导航：stale-while-revalidate
     先给缓存（秒开），同时后台拉新版；下次打开就是新内容。
     这样第二次打开不再等网络往返。 */
  if (kind === 'nav') {
    e.respondWith((async () => {
      const c = await caches.open(CORE_CACHE);
      const cached = (await c.match('./index.html')) || (await c.match('./'));
      // 有缓存直接返回，不再每次导航都后台重拉 HTML：
      // 版本升级靠 BUILD 换缓存名 + install 预缓存，不靠导航 revalidate。
      if (cached) return cached;
      const fresh = await fetch(req).catch(() => null);
      if (fresh && fresh.ok) c.put('./index.html', fresh.clone()).catch(() => {});
      return fresh || Response.error();
    })());
    return;
  }

  /* ② 数据：cache-first。命中即秒开；未命中则取网络并写入缓存 */
  if (kind === 'data') {
    e.respondWith((async () => {
      const c = await caches.open(DATA_CACHE);
      const key = normReq(req);
      const hit = await c.match(key);
      if (hit) return hit;
      try {
        const fresh = await fetch(req);
        if (fresh && fresh.ok) c.put(key, fresh.clone()).catch(() => {});
        return fresh;
      } catch (err) {
        // 数据取不到时，看看核心缓存里有没有（c 索引在 core）
        const core = await caches.open(CORE_CACHE);
        return (await core.match(key)) || Response.error();
      }
    })());
    return;
  }

  /* ③ 图片：纯 cache-first。
     文件名带卷级内容 hash（p<md5>_…），内容永不原地变化；缓存名又按 BUILD 分版本，
     所以命中后无需再发网络请求。旧逻辑每次命中都后台 fetch 一次，等于流量翻倍。 */
  if (kind === 'img') {
    e.respondWith((async () => {
      const c = await caches.open(IMG_CACHE);
      const key = normReq(req);
      const hit = await c.match(key);
      if (hit) return hit;
      try {
        const fresh = await fetch(req);
        if (fresh && fresh.ok) c.put(key, fresh.clone()).catch(() => {});
        return fresh;
      } catch (err) {
        return Response.error();
      }
    })());
    return;
  }
  /* 其他：交给浏览器 */
});

/* 页面可通过 postMessage 主动要求预热（例如用户点开练习前） */
self.addEventListener('message', e => {
  const d = e.data || {};
  if (d.type === 'warm') warm();
  if (d.type === 'skipWaiting') self.skipWaiting();
});