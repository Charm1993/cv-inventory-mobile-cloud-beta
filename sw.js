const CACHE='cv-mobile-cloud-beta-v080';
const CORE=['./','./index.html','./styles-v080.css','./app-v080.js','./invoice-pdf-v080.js','./manifest.webmanifest','./icon-192.png','./icon-512.png','./watermark.png','./reset-password.html','./password-v080.js','./receipt-ocr-v080.js','./ocr/tesseract.min.js','./ocr/worker.min.js'];
const SUPABASE_LIB='https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/dist/umd/supabase.js';
self.addEventListener('install',event=>event.waitUntil((async()=>{
  const cache=await caches.open(CACHE);
  await cache.addAll(CORE.map(url=>new Request(url,{cache:'reload'})));
  try{const r=await fetch(SUPABASE_LIB);if(r.ok)await cache.put(SUPABASE_LIB,r.clone());}catch(_e){}
  await self.skipWaiting();
})()));
self.addEventListener('activate',event=>event.waitUntil(caches.keys().then(keys=>Promise.all(keys.filter(k=>k.startsWith('cv-mobile-cloud-beta-')&&k!==CACHE).map(k=>caches.delete(k)))).then(()=>self.clients.claim())));
self.addEventListener('fetch',event=>{
  if(event.request.method!=='GET')return;
  const url=new URL(event.request.url);
  if(url.hostname.endsWith('.supabase.co') || url.pathname.endsWith('/reset-password.html')) return; // never cache live API responses
  event.respondWith((async()=>{
    const cached=await caches.match(event.request);
    try{
      const response=await fetch(event.request, url.origin===self.location.origin ? {cache:'no-store'} : {});
      if(response && (response.ok || response.type==='opaque')){
        const cache=await caches.open(CACHE); cache.put(event.request,response.clone()).catch(()=>{});
      }
      return response;
    }catch(err){
      if(cached)return cached;
      if(event.request.mode==='navigate')return (await caches.match('./index.html')) || Response.error();
      throw err;
    }
  })());
});
