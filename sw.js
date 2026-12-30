/* ============================================================
   DSP커뮤니케이션 홈페이지 Service Worker
   - HTML / 데이터 JS / manifest : network-first (신차 가격·선구매 재고는
     하루 3회·주간 갱신되므로 오래된 캐시에 갇히지 않게 네트워크 우선,
     오프라인일 때만 캐시 폴백)
   - 아이콘·이미지 등 정적 리소스 : stale-while-revalidate
     (요청 URL의 ?v= 캐시 버스트 쿼리를 캐시 키로 그대로 존중)
   - 외부 도메인 요청(web3forms, open.kakao 등)은 가로채지 않음
   ============================================================ */
'use strict';

var VERSION = 'v20261230b';
var CACHE = 'dsp-pwa-' + VERSION;

/* 설치 시 미리 받아 두는 핵심 쉘 (오프라인 최소 동작 보장) */
var CORE = [
  './',
  './index.html',
  './stock.html',
  './partner.html',
  './blog.html',
  './manifest.webmanifest',
  './assets/icon-192.png',
  './assets/icon-512.png',
  './assets/icon-maskable-512.png',
  './assets/apple-touch-icon.png',
  './assets/hero-suv.png'
];

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE).then(function (cache) {
      /* 항목 하나가 실패해도 나머지 설치는 계속 (addAll은 하나만 실패해도 전체 실패) */
      return Promise.all(CORE.map(function (url) {
        return cache.add(new Request(url, { cache: 'reload' })).catch(function () {});
      }));
    }).then(function () {
      return self.skipWaiting();
    })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (key) {
        if (key.indexOf('dsp-pwa-') === 0 && key !== CACHE) return caches.delete(key);
        return null;
      }));
    }).then(function () {
      return self.clients.claim();
    })
  );
});

self.addEventListener('message', function (event) {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});

/* ── 동일 출처 여부 ── */
function sameOrigin(url) {
  return url.origin === self.location.origin;
}

/* ── HTML 여부 (확장자 없는 루트/디렉터리 포함) ── */
function isHtmlPath(pathname) {
  return pathname === '/' || /\/$/.test(pathname) || /\.html$/i.test(pathname);
}

/* ── network-first : 성공하면 캐시 갱신, 실패(오프라인) 시 캐시 폴백 ── */
function networkFirst(request, fallbackUrl) {
  return caches.open(CACHE).then(function (cache) {
    return fetch(request).then(function (res) {
      if (res && res.ok && res.type === 'basic') {
        cache.put(request, res.clone()).catch(function () {});
      }
      return res;
    }).catch(function () {
      /* 오프라인 폴백: 같은 요청(쿼리 무시) → 대체 페이지 */
      return cache.match(request, { ignoreSearch: true }).then(function (hit) {
        if (hit) return hit;
        if (fallbackUrl) {
          return cache.match(fallbackUrl).then(function (fb) {
            if (fb) return fb;
            return offlineResponse();
          });
        }
        return offlineResponse();
      });
    });
  });
}

/* ── stale-while-revalidate : 캐시 즉시 응답 + 뒤에서 새 버전 갱신 ──
   캐시 키는 쿼리(?v=...)까지 포함한 전체 URL → 새 ?v= 가 붙으면 새로 받아 옴 */
function staleWhileRevalidate(request) {
  return caches.open(CACHE).then(function (cache) {
    return cache.match(request).then(function (cached) {
      var update = fetch(request).then(function (res) {
        if (res && res.ok && res.type === 'basic') {
          cache.put(request, res.clone()).catch(function () {});
        }
        return res;
      }).catch(function () { return null; });

      if (cached) {
        /* 응답을 먼저 돌려주고 네트워크 갱신은 백그라운드로 */
        return cached;
      }
      return update.then(function (res) {
        if (res && res.ok) return res;
        /* 네트워크 실패 시 쿼리를 무시한 캐시라도 사용 */
        return cache.match(request, { ignoreSearch: true }).then(function (loose) {
          if (loose) return loose;
          return res || offlineResponse();
        });
      });
    });
  });
}

function offlineResponse() {
  return new Response(
    '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>오프라인 | DSP커뮤니케이션</title>' +
    '<body style="margin:0;font-family:system-ui,sans-serif;background:#0B1426;color:#E2C58A;display:grid;place-items:center;min-height:100vh;text-align:center;padding:24px">' +
    '<div><h1 style="font-size:19px;margin:0 0 8px">지금은 오프라인 상태입니다</h1>' +
    '<p style="font-size:13.5px;color:#CBD3E0;line-height:1.6;margin:0">연결이 회복되면 다시 열어 주세요.<br>전화 상담 010-9491-9310</p></div></body>',
    { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
  );
}

self.addEventListener('fetch', function (event) {
  var request = event.request;
  if (request.method !== 'GET') return;

  var url;
  try { url = new URL(request.url); } catch (e) { return; }
  /* 외부 도메인(web3forms, open.kakao 등)은 SW가 가로채지 않음 */
  if (!sameOrigin(url)) return;
  /* 서비스 워커 스크립트 자체는 브라우저가 직접 관리 */
  if (url.pathname === '/sw.js' || /\/sw\.js$/.test(url.pathname)) return;

  /* 1) 페이지 이동 / HTML 문서 → network-first */
  if (request.mode === 'navigate' || isHtmlPath(url.pathname)) {
    var fallback = null;
    if (url.pathname === '/' || url.pathname === '/index.html') fallback = './index.html';
    event.respondWith(networkFirst(request, fallback));
    return;
  }

  /* 2) 데이터 JS·JSON·manifest → network-first (차량가·재고 수시 갱신) */
  if (/\.(?:js|json|webmanifest)$/i.test(url.pathname)) {
    event.respondWith(networkFirst(request));
    return;
  }

  /* 3) 아이콘·이미지 등 정적 리소스 → stale-while-revalidate (?v= 쿼리 존중) */
  event.respondWith(staleWhileRevalidate(request));
});
