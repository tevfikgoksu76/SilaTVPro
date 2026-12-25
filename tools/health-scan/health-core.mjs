/**
 * SilaTV PRO — Health Checker ÇEKİRDEK KURALLARI (tek kaynak)
 * ==============================================================================================
 * HİBRİT MİMARİ (Free plan): 43k M3U parse + health-check + 3-strike + clean snapshot üretimi
 * DIŞ JOB'da (GitHub Actions) çalışır. Cloudflare Worker yalnız hazır snapshot'ı servis eder.
 *
 * Bu modül SAF/taşınabilir kurallardır (network probe dahil) ve HEM dış job (scan.mjs) HEM de
 * test paketi tarafından kullanılır → kural tutarlılığı garanti (skip YouTube/AceStream, 3-strike,
 * yanıt politikası). Cloudflare'e/KV'ye bağımlılığı YOKTUR; düz Node/tarayıcı fetch ile çalışır.
 */

export const HEALTH_CFG = {
  DEAD_THRESHOLD: 3,            // 3 ARDIŞIK başarısızlık → DEAD (tek başarısızlıkta DEAD yok)
  CONNECT_TIMEOUT_MS: 5000,
  READ_TIMEOUT_MS: 5000,
  MAX_REDIRECTS: 3,
  CONCURRENCY: 100,            // dış runner'da subrequest limiti yok → yüksek eşzamanlılık
  HEALTH_TTL_MS: 6 * 3600 * 1000,  // bir kayıt bu süre boyunca "taze" → yeniden kontrol edilmez
  ST_HEALTHY: "HEALTHY",
  ST_TEMP: "TEMPORARY_FAILURE",
  ST_DEAD: "DEAD",
  ST_UNKNOWN: "UNKNOWN",
  PASSIVE_RECHECK_MS: 72 * 3600 * 1000,   // kesin 404'lü (pasif) kayıt 3 günde bir yeniden denenir
  GUARD_FAIL_RATIO: 0.70,       // bir turda DOGRULANMIS basarisizlik (ok===false) orani, KESIN sonuclar
                                // (saglikli+dogrulanmis-basarisiz) icinde bunu asarsa -> sonuclar state'e YAZILMAZ.
                                // BELIRSIZ sonuclar (neterr/timeout/5xx/401/403/429/451) bu orana GIRMEZ.
  GUARD_MIN_SAMPLES: 20,        // guard yalniz bu kadar KESIN sonuc (saglikli+dogrulanmis-basarisiz) olan
                                // turlarda gecerli (kucuk/belirsiz turlar muaf)
};

/* ---------------- küçük yardımcılar ---------------- */
function hostOf(lowUrl) {
  try { return new URL(lowUrl).host; } catch (_) {
    const m = String(lowUrl).match(/^[a-z]+:\/\/([^\/?#]+)/i);
    return m ? m[1].toLowerCase() : "";
  }
}
function absolutize(loc, base) { try { return new URL(loc, base).toString(); } catch (_) { return loc; } }

/**
 * AceStream Engine yerel HTTP gateway'i mi? (dış runner'dan ERİŞİLEMEZ → HTTP-check'e SOKULMAMALI)
 * Kapsam: /ace/getstream ve /ace/manifest yolları (?id= | ?infohash= | ?content_id= | ?pid= HEPSİ),
 * ayrıca yerel engine host'u 127.0.0.1:6878 / localhost:6878 / [::1]:6878.
 * NEDEN: Önceki sürüm AceStream'i yalnız `infohash`/`content_id` param'ı ya da `acestream://`/`infohash://`
 * şeması ile tanıyordu; `getstream?id=...` biçimi bu kurallara UYMADIĞI için `checkable` sayılıp
 * loopback adrese probe ediliyor, erişilemediği için 3-strike sonrası yanlışlıkla DEAD oluyordu (84 kayıt).
 * Yol/host tabanlı bu kontrol normal HTTP kanallarına over-match ETMEZ (yalnız /ace/getstream|manifest).
 */
function isAceGatewayUrl(low) {
  if (/\/ace\/(?:getstream|manifest)(?:[\/?#]|$)/.test(low)) return true;
  const h = hostOf(low);
  return h === "127.0.0.1:6878" || h === "localhost:6878" || h === "[::1]:6878";
}

/**
 * i.mjh.nz "/.r/" REDIRECTOR kaynağı mı? (dış runner'dan GÜVENİLİR HTTP-check YAPILAMAZ → check'e SOKULMAMALI)
 * Kapsam: YALNIZ scheme + host `i.mjh.nz` + yol öneki `/.r/` (Matt Huisman FAST redirect ucu).
 * NEDEN: Bu redirector'lar AU coğrafi-kilitli FAST hedeflerine (7plus/9Now/SBS/Amagi…) 302 döner. Dış job
 * (GitHub Actions, US/datacenter) hedefe erişemediği için probe timeout/neterr (ya da redirector 404'ü) verir →
 * 3-strike sonrası YANLIŞLIKLA DEAD olur ve Australia FAST kanalları clean snapshot'tan düşer. Bu, AceStream
 * loopback gateway'i ile AYNI SINIF sorundur (bkz. isAceGatewayUrl / "84 kayıt"); ÇÖZÜM DE AYNI: checkable=false
 * → HTTP health-check'e girmez → asla DEAD işaretlenmez → clean'de KALIR. 3-strike/TTL/LIMIT/UNKNOWN GENEL
 * mantığı DEĞİŞMEZ. Yol/host tabanlı bu kontrol normal HTTP kanallarına over-match ETMEZ (yalnız i.mjh.nz + /.r/).
 */
function isMjhRedirector(low) {
  return /^https?:\/\/i\.mjh\.nz\/\.r\//.test(String(low));
}

/**
 * Aloula Mekke/Medine placeholder host'u mu? (AloulaResolver YALNIZ oynatmada gercek HLS'e cevirir.)
 * `aloula.local` DNS'te YOKTUR -> dis runner'dan asla erisilemez -> HTTP health-check'e SOKULMAMALI.
 * isAceGatewayUrl / isMjhRedirector ile AYNI sinif sorun; cozum de AYNI: checkable=false -> asla DEAD
 * olmaz -> clean snapshot'ta KALIR. Yalniz host === "aloula.local" (+ aloula:// semasi); gercek HTTP
 * kanallarina over-match ETMEZ (tam-host esitligi; substring degil).
 */
function isAloulaPlaceholder(low) {
  return hostOf(low) === "aloula.local" || /^aloula:\/\//.test(String(low));
}

/**
 * Vidmody embed/player URLs are not stable media endpoints for an external health probe.
 * Exclude only the exact vidmody.com host and its subdomains; do not substring-match unrelated hosts.
 */
function isVidmodyEmbed(low) {
  const h = hostOf(low).split(":")[0].replace(/^\[|\]$/g, "");
  return h === "vidmody.com" || h.endsWith(".vidmody.com");
}

/**
 * Pixeldrain indirme URL'ini OTORİTER "varlık" ucuna (/info) çeviren probe hedefi döndürür (yoksa null).
 * NEDEN: `/api/file/<id>?download` ucu Range/UA/geçici indirme hatası nedeniyle var olan dosya için bile
 * 404/hata dönebiliyordu → `classifyResponse` 404'ü `hard:true` (anında DEAD) sayıp geçerli filmleri siliyordu.
 * `/api/file/<id>/info` ise dosyanın gerçekten var olup olmadığını kesin söyler (200 var / 404 gerçekten yok),
 * Range gerektirmez, tarayıcı UA + Referer ile çağrılır. `soft:true` → 404 bile olsa hard-DEAD değil, 3-strike'a
 * tabi (tek seferlik hiccup silmez). Master ve app etkilenmez; yalnız health-check yöntemi düzeltilir.
 */
function pixeldrainProbe(rawUrl) {
  const m = String(rawUrl || "").match(/^https?:\/\/pixeldrain\.com\/api\/file\/([A-Za-z0-9_-]+)/i);
  if (!m) return null;
  return {
    url: `https://pixeldrain.com/api/file/${m[1]}/info`,
    headers: { "User-Agent": "Mozilla/5.0", "Accept": "application/json", "Referer": "https://pixeldrain.com/" },
    soft: true,
  };
}

/**
 * URL anahtarı — SENKRON, ucuz hash (iki tohumlu 32-bit FNV-1a → 16 hex). Çakışma ihmal edilebilir.
 */
export function urlKeyHex(str) {
  const s = String(str);
  let h1 = 0x811c9dc5 | 0;
  let h2 = 0x1000193 ^ 0x9e37;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = (h1 ^ c) >>> 0; h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 = (h2 ^ c) >>> 0; h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  const hex = (n) => (n >>> 0).toString(16).padStart(8, "0");
  return hex(h1) + hex(h2);
}

/**
 * URL tipini sınıflandır. YouTube ve acestream:// HTTP health-check'e GİRMEZ (checkable=false).
 */
export function classifyUrl(rawUrl) {
  const u = String(rawUrl || "").trim();
  const low = u.toLowerCase();
  if (!u) return { kind: "empty", checkable: false };

  if (low.startsWith("acestream://") || low.includes("acestream://") ||
      low.startsWith("infohash://") || /(?:^|[?&])(?:infohash|content_id)=/.test(low) ||
      isAceGatewayUrl(low)) {
    return { kind: "acestream", checkable: false };
  }
  // i.mjh.nz "/.r/" redirector'ları: dış runner AU-geo hedefe erişemez → yanlış DEAD. Ace-gateway ile
  // AYNI çözüm: HTTP-check'e sokma (checkable=false) → asla DEAD olmaz, clean'de KALIR. Yalnız bu kaynak.
  if (isMjhRedirector(low)) {
    return { kind: "mjh_redirect", checkable: false };
  }
  // Aloula Mekke/Medine placeholder'i (aloula.local): dis runner cozemez -> yanlis DEAD. Ace-gateway /
  // mjh redirector ile AYNI cozum: HTTP-check'e sokma -> asla DEAD olmaz -> clean'de KALIR. Gercek HLS'i
  // yalniz AloulaResolver oynatmada verir. Yalniz bu host.
  if (isAloulaPlaceholder(low)) {
    return { kind: "aloula", checkable: false };
  }
  // Vidmody embeds are not directly probeable as reliable media endpoints.
  if (isVidmodyEmbed(low)) {
    return { kind: "vidmody_embed", checkable: false };
  }
  if (/(?:^|\.)youtube\.com$/.test(hostOf(low)) || hostOf(low) === "youtu.be" ||
      low.includes("youtube.com/") || low.includes("youtu.be/") ||
      low.includes("youtube-nocookie.com")) {
    return { kind: "youtube", checkable: false };
  }
  if (!low.startsWith("http://") && !low.startsWith("https://")) {
    return { kind: "nonhttp", checkable: false };
  }
  const tokenish = /[?&](?:token|auth|sig|signature|hmac|expires|key|hash|md5|wmsauthsign)=/.test(low) ||
                   /\/[a-f0-9]{16,}\//.test(low);
  let kind = "http_other";
  if (/\.m3u8(?:$|[?#])/.test(low)) kind = "m3u8";
  else if (/\.ts(?:$|[?#])/.test(low)) kind = "ts";
  else if (/\.mp4(?:$|[?#])/.test(low)) kind = "mp4";
  return { kind, checkable: true, tokenish, isM3U8: kind === "m3u8" };
}

/**
 * HTTP yanıt kodunu sonuç sınıfına çevir. ok:true sağlıklı, ok:false başarısızlık (sayaç artar),
 * ok:null BELİRSİZ (401/403/429/451 → false-positive DEAD önleme; durum/sayaç değişmez).
 */
export function classifyResponse(status, opts = {}) {
  const s = status | 0;
  if (s >= 200 && s < 300) {
    if (opts.isM3U8) return { ok: opts.looksLikeM3U ? true : null, hard: false };
    return { ok: true, hard: false };
  }
  if (s >= 300 && s < 400) return { ok: null, hard: false };
  if (s === 401 || s === 403 || s === 429 || s === 451) return { ok: null, hard: false };
  if (s === 404 || s === 410) return { ok: false, hard: false };
  if (s >= 500 && s < 600) return { ok: null, hard: false };   // 5xx gecici -> strike YOK (eski: ok:false)
  return { ok: null, hard: false };
}

/** Ölüm KANITI sayılan yanıtlar: yalnız sunucunun açıkça "yok" dediği kodlar. */
export function isDeathProof(code) { return code === 404 || code === 410; }

/**
 * Kanıtsız DEAD'leri korumaya al: eski kural bağlantı hatası/5xx/403'ü de "ölüm" sayıyordu. Kural düzeltildi, ama
 * eskiden DEAD yazılan kayıt belirsiz yanıt aldıkça DEAD kalıyordu. Son yanıtı 404/410 OLMAYAN DEAD → UNKNOWN (listede
 * kalır, yeniden kontrol edilir). 404/410 kanıtlı DEAD, HEALTHY, TEMP ve UNKNOWN DEĞİŞMEZ.
 */
export function rescueUnprovenDead(state) {
  const out = {}; let rescued = 0;
  for (const k in (state || {})) {
    const r = state[k];
    if (r && r.status === HEALTH_CFG.ST_DEAD && !isDeathProof(r.code)) {
      out[k] = { ...r, status: HEALTH_CFG.ST_UNKNOWN, fails: 0 };
      rescued++;
    } else out[k] = r;
  }
  return { state: out, rescued };
}

/**
 * Önceki kayıt + yeni probe → yeni kayıt. 3-strike durum makinesi.
 */
export function nextRecord(prev, probe, now) {
  const hasPrev = prev && typeof prev === "object";
  const p = hasPrev ? prev : { status: HEALTH_CFG.ST_UNKNOWN, fails: 0 };
  const rec = {
    status: p.status || HEALTH_CFG.ST_UNKNOWN,
    fails: p.fails | 0,
    ts: now,
    lastAttemptTs: now,
    rt: probe.responseTimeMs ?? null,
    code: probe.httpStatus ?? null,
  };
  if (probe.ok === true) {
    rec.status = HEALTH_CFG.ST_HEALTHY; rec.fails = 0;
  } else if (probe.ok === false) {
    rec.fails = (p.fails | 0) + 1;
    const dead = probe.hard === true || rec.fails >= HEALTH_CFG.DEAD_THRESHOLD;
    rec.status = dead ? HEALTH_CFG.ST_DEAD : HEALTH_CFG.ST_TEMP;
  } else {
    // BELIRSIZ: durum + sayaci koru; onceki kayit varsa zaman damgasini da koru.
    // lastAttemptTs ayrica bu denemenin yapildigini kaydeder; LIMIT kullaniminda ilerleme saglar.
    rec.status = p.status || HEALTH_CFG.ST_UNKNOWN;
    rec.fails = p.fails | 0;
    if (hasPrev && Number.isFinite(p.ts)) rec.ts = p.ts;
    // Kanıtlı DEAD'in kodu (404/410) belirsiz bir yanıtla silinmez; yoksa kanıtsız sanılıp korumaya alınırdı.
    if (rec.status === HEALTH_CFG.ST_DEAD && isDeathProof(p.code)) rec.code = p.code;
  }
  // Pasif kayıt geçmişi: ne zaman pasif oldu, son denemede ne yanıt geldi, ne zaman yeniden çalıştı.
  rec.last = probe.error ? String(probe.error).split(":")[0] : (probe.httpStatus ?? 0);
  if (isPassive(rec)) rec.pasifTs = p.pasifTs ?? (isPassive(p) ? (p.ts || now) : now);
  else if (isPassive(p)) rec.donusTs = now;
  else if (p.donusTs) rec.donusTs = p.donusTs;
  return rec;
}

/** Kesin 404/410 ile ölü sayılmış kayıt: ana listede durur, uygulamaya gönderilmez. */
export function isPassive(r) { return !!r && r.status === HEALTH_CFG.ST_DEAD && isDeathProof(r.code) && (r.fails | 0) >= HEALTH_CFG.DEAD_THRESHOLD; }

/** Bir kaydın sıradaki denetim zamanı. Pasifte son DENEMEDEN sayılır; belirsiz yanıt da planı ilerletir. */
export function nextCheckAt(r, ttl = HEALTH_CFG.HEALTH_TTL_MS, passiveTtl = HEALTH_CFG.PASSIVE_RECHECK_MS) {
  if (!r) return 0;
  return isPassive(r) ? (r.lastAttemptTs || r.ts || 0) + passiveTtl : (r.ts || 0) + ttl;
}

/**
 * Master M3U'yu {name, group, url} girişlerine ayrıştır (read-only, minimal, sağlam).
 * Master ASLA değiştirilmez — bu yalnız okuma.
 */
export function parseM3U(text) {
  const out = [];
  const lines = String(text || "").split(/\r?\n/);
  let name = "", group = "";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    if (line.startsWith("#EXTINF")) {
      const comma = line.indexOf(",");
      name = comma >= 0 ? line.slice(comma + 1).trim() : "";
      const gm = line.match(/group-title="([^"]*)"/i);
      group = gm ? gm[1] : "";
    } else if (line.startsWith("#")) {
      const gm = line.match(/^#EXTGRP:(.*)$/i);
      if (gm) group = gm[1].trim();
    } else {
      out.push({ name, group, url: line });
      name = ""; group = "";
    }
  }
  return out;
}

/**
 * Tek HTTP(S) URL'ini kısa timeout ile yokla; redirect'i elle takip eder.
 * deps.fetchImpl verilirse onu kullanır (TEST); yoksa global fetch (Node 18+/tarayıcı).
 */
export async function probeUrl(rawUrl, deps = {}) {
  const fetchImpl = deps.fetchImpl || fetch;
  const cfg = HEALTH_CFG;
  const cls = deps.classify || classifyUrl(rawUrl);
  const startNow = deps.now ? deps.now() : Date.now();
  const nowFn = deps.now || (() => Date.now());
  // Pixeldrain: indirme ucu (?download + Range) yerine OTORİTER varlık ucu (/info) ile doğrula.
  // pd!=null iken hard-DEAD kapatılır (soft) → tek seferlik 404 silmez, 3-strike korunur.
  const pd = pixeldrainProbe(rawUrl);
  const reqHeaders = pd
    ? pd.headers
    : { "User-Agent": "Mozilla/5.0 (SmartTV) SilaTV-HealthBot/1.0", "Accept": "*/*", "Range": "bytes=0-2047" };
  let current = pd ? pd.url : rawUrl, redirects = 0, subrequests = 0, lastStatus = 0;
  try {
    while (true) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), cfg.CONNECT_TIMEOUT_MS + cfg.READ_TIMEOUT_MS);
      let resp;
      try {
        subrequests++;
        resp = await fetchImpl(current, {
          method: "GET", redirect: "manual", signal: controller.signal,
          headers: reqHeaders,
        });
      } finally { clearTimeout(timer); }
      lastStatus = resp.status | 0;
      if (lastStatus >= 300 && lastStatus < 400) {
        const loc = resp.headers.get("location");
        if (loc && redirects < cfg.MAX_REDIRECTS) { redirects++; current = absolutize(loc, current); continue; }
        return { ok: null, hard: false, httpStatus: lastStatus, responseTimeMs: Math.max(0, nowFn() - startNow), redirects, subrequests };
      }
      let looksLikeM3U = false;
      if (cls.isM3U8 && lastStatus >= 200 && lastStatus < 300) {
        try { const head = await resp.text(); looksLikeM3U = /#EXTM3U/i.test(head) || /#EXTINF/i.test(head) || /\.ts(\b|\?)/i.test(head); }
        catch (_) { looksLikeM3U = false; }
      }
      const verdict = classifyResponse(lastStatus, { isM3U8: cls.isM3U8, looksLikeM3U });
      // Pixeldrain (pd): otoriter /info ucu bile olsa 404'ü hard-DEAD yapma → 3-strike'a bırak (grace).
      const hard = pd ? false : verdict.hard;
      return { ok: verdict.ok, hard, httpStatus: lastStatus, responseTimeMs: Math.max(0, nowFn() - startNow), redirects, subrequests };
    }
  } catch (e) {
    const isAbort = e && (e.name === "AbortError" || /abort/i.test(String(e.message || "")));
    // neterr/timeout = GECICI (cogu prober'in kendi ag/DNS'i). strike YOK -> ok:null (eski: ok:false). error alani stats icin korunur.
    return { ok: null, hard: false, httpStatus: lastStatus || 0, responseTimeMs: Math.max(0, nowFn() - startNow), redirects, subrequests, error: isAbort ? "timeout" : ("neterr:" + (e && e.name || "error")) };
  }
}

/** state → aggregate sayımlar. */
export function computeStats(state, now = Date.now()) {
  const c = { total: 0, healthy: 0, temporaryFailure: 0, dead: 0, unknown: 0 };
  for (const k in state) {
    c.total++;
    const st = state[k].status;
    if (st === HEALTH_CFG.ST_HEALTHY) c.healthy++;
    else if (st === HEALTH_CFG.ST_TEMP) c.temporaryFailure++;
    else if (st === HEALTH_CFG.ST_DEAD) c.dead++;
    else c.unknown++;
  }
  c.lastScan = now;
  return c;
}

/**
 * TAM TARAMA (dış job çekirdeği): master metni + önceki state → güncel state + breakdown + stats.
 *  - YouTube/AceStream/non-HTTP → checkable değil → probe EDİLMEZ (breakdown'da sayılır).
 *  - Yalnız "taze olmayan" (ts > ttl) veya yeni URL'ler kontrol edilir (gereksiz trafik yok).
 *  - Eşzamanlı havuz (CONCURRENCY) ile hızlı; state'ten artık master'da olmayan kayıtlar temizlenir.
 *  - opts: { fetchImpl, now, concurrency, ttlMs, limit }  (limit>0 → bu run'da en çok N kontrol)
 */
export async function scanAll(masterText, prevState, opts = {}) {
  const nowFn = opts.now || (() => Date.now());
  const t = nowFn();
  const fetchImpl = opts.fetchImpl || fetch;
  const conc = opts.concurrency || HEALTH_CFG.CONCURRENCY;
  const ttl = (opts.ttlMs != null) ? opts.ttlMs : HEALTH_CFG.HEALTH_TTL_MS;
  const limit = opts.limit || 0;

  const entries = parseM3U(masterText);
  const breakdown = { total: entries.length, checkable: 0, youtube: 0, acestream: 0, nonhttp: 0, empty: 0 };

  const seen = new Set();
  const targets = [];
  for (const e of entries) {
    const cls = classifyUrl(e.url);
    if (cls.kind === "youtube") breakdown.youtube++;
    else if (cls.kind === "acestream") breakdown.acestream++;
    else if (cls.kind === "nonhttp") breakdown.nonhttp++;
    else if (cls.kind === "empty") breakdown.empty++;
    if (!cls.checkable) continue;
    if (seen.has(e.url)) continue;
    seen.add(e.url);
    targets.push({ url: e.url, key: urlKeyHex(e.url), cls });
  }
  breakdown.checkable = targets.length;

  // state'i buda: yalnız güncel master'daki checkable URL kayıtlarını taşı (sınırsız büyümeyi önle).
  const rescue = rescueUnprovenDead(prevState && typeof prevState === "object" ? prevState : {});
  const prev = rescue.state;
  const state = {};
  for (const tg of targets) if (prev[tg.key]) state[tg.key] = prev[tg.key];

  // kontrol edilecekler: taze olmayanlar (veya yeni). ttl=0 → hepsi.
  // BELİRSİZ sonuçta ts korunur ki eski DEAD/TEMP kayıtlar yeniden kontrol edilebilsin.
  // LIMIT kullaniminda kalici neterr alan ilk grup listeyi bloke etmesin diye son deneme zamani
  // (lastAttemptTs) en eski olan adaylari once kontrol et; hic denenmemisler de once gelir.
  let toCheck = targets.filter((x) => t >= nextCheckAt(state[x.key], ttl, opts.passiveTtlMs ?? HEALTH_CFG.PASSIVE_RECHECK_MS));
  toCheck.sort((a, b) => (state[a.key]?.lastAttemptTs || 0) - (state[b.key]?.lastAttemptTs || 0));
  if (limit && limit > 0) toCheck = toCheck.slice(0, limit);

  let idx = 0, checked = 0, timeouts = 0, neterrs = 0, healthyThisRun = 0,
      confirmedFailThisRun = 0, uncertainThisRun = 0;
  let expectedFail = 0; // zaten pasif olan kayitlarin beklenen 404'leri
  const updates = new Map();   // tur sonuclari; oran-guard'tan GECERSE state'e islenir
  async function worker() {
    while (idx < toCheck.length) {
      const cur = toCheck[idx++];
      const probe = await probeUrl(cur.url, { fetchImpl, classify: cur.cls, now: () => nowFn() });
      if (probe.error === "timeout") timeouts++;
      else if (probe.error && probe.error.startsWith("neterr")) neterrs++;
      if (probe.ok === true) healthyThisRun++;
      else if (probe.ok === false) { confirmedFailThisRun++; if (isPassive(state[cur.key])) expectedFail++; }
      else uncertainThisRun++;
      updates.set(cur.key, nextRecord(state[cur.key], probe, nowFn()));
      checked++;
    }
  }
  const pool = Array.from({ length: Math.max(1, Math.min(conc, toCheck.length || 1)) }, () => worker());
  await Promise.all(pool);

  // Yalniz kesin cevaplar (ok===true/false) guard oranina girer. Belirsiz ag sonuclari olum kaniti degildir.
  // Zaten pasif olan kaydin yine 404 vermesi beklenen sonuctur; ariza isareti degildir. Yoksa pasiflerin topluca
  // yeniden denendigi tur "sistemik ariza" sayilir ve yeniden calisan kayitlar geri donemezdi.
  const newFails = confirmedFailThisRun - expectedFail;
  const decisiveThisRun = healthyThisRun + newFails;
  const guardTripped = decisiveThisRun >= HEALTH_CFG.GUARD_MIN_SAMPLES &&
                       newFails > decisiveThisRun * HEALTH_CFG.GUARD_FAIL_RATIO;
  if (!guardTripped) {
    for (const [k, rec] of updates) state[k] = rec;
  } else {
    // Guard: discard health verdicts/counters from this systemic-failure batch,
    // but persist scheduling metadata so LIMIT can move to the next batch.
    // Existing status/fails/verification ts remain untouched.
    for (const [k, rec] of updates) {
      const previous = state[k];
      if (previous) {
        state[k] = { ...previous, lastAttemptTs: rec.lastAttemptTs };
      } else {
        // Record only that this URL was attempted; UNKNOWN is not a health verdict.
        state[k] = {
          status: HEALTH_CFG.ST_UNKNOWN,
          fails: 0,
          ts: 0,
          lastAttemptTs: rec.lastAttemptTs,
          rt: null,
          code: null,
        };
      }
    }
  }

  return {
    state, breakdown, checked, timeouts, neterrs,
    confirmedFails: confirmedFailThisRun, uncertain: uncertainThisRun,
    guardTripped, rescued: rescue.rescued, stats: computeStats(state, t),
  };
}

/**
 * CLEAN M3U SNAPSHOT üret: master'ı satır satır gez, yalnız KESİN DEAD checkable URL'leri (ve
 * onların #EXTINF başlığını) ELE. YouTube/AceStream/non-HTTP ve HEALTHY/TEMP/UNKNOWN → KALIR.
 * Master ASLA değiştirilmez — bu yalnız türetilmiş çıktı. Aynı kanalda sağlıklı alternatif varsa,
 * DEAD olan zaten elendiği için sağlıklı olan kendiliğinden görünür.
 */
export function buildCleanM3U(masterText, state) {
  const lines = String(masterText || "").split(/\r?\n/);
  const out = [];
  let held = [];
  let kept = 0, removed = 0;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.trim();
    if (line.startsWith("#EXTM3U")) { out.push(raw); continue; }
    if (line.startsWith("#")) { held.push(raw); continue; }
    if (!line) { if (held.length) { out.push(...held); held = []; } out.push(raw); continue; }
    const cls = classifyUrl(line);
    let drop = false;
    if (cls.checkable) {
      const rec = state[urlKeyHex(line)];
      if (rec && rec.status === HEALTH_CFG.ST_DEAD) drop = true;
    }
    if (drop) { removed++; held = []; }
    else { if (held.length) { out.push(...held); held = []; } out.push(raw); kept++; }
  }
  if (held.length) out.push(...held);
  return { body: out.join("\n"), kept, removed };
}
