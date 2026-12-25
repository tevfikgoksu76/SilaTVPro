var __defProp = Object.defineProperty;

var __name = (target, value) =>
  __defProp(target, "name", { value, configurable: true });

// silatv-worker.js

var silatv_worker_default = {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    // ── HEALTH ────────────────────────────────────────────────
    if (path === "/health") {
      return json({
        ok: true,
        service: "silatv",
        ts: Date.now()
      });
    }

    // ── HEALTH SNAPSHOT: CLEAN M3U ───────────────────────────
    if (path === "/playlist/clean") {
      return serveCleanSnapshot(request, env);
    }

    // ── HEALTH SNAPSHOT: STATS ──────────────────────────────
    if (path === "/health/stats") {
      return serveStatsSnapshot(env);
    }

    // ── MEVCUT PLAYLIST — KORUNDU ───────────────────────────
    if (path === "/playlist") {
      if (request.method !== "GET") {
        return text("Method Not Allowed", 405);
      }

      const ua = request.headers.get("User-Agent") || "";
      const clientHdr = request.headers.get("X-Sila-Client") || "";
      const wantKey = env.SILA_CLIENT_KEY || "";

      const uaOk = ua.startsWith("SilaTVPRO/");
      const keyOk = wantKey ? clientHdr === wantKey : true;

      if (!uaOk || !keyOk) {
        return text("Forbidden", 403);
      }

      const source = env.M3U_SOURCE_URL;

      if (!source) {
        return text("M3U_SOURCE_URL not configured", 500);
      }

      try {
        const upstream = await fetch(source, {
          method: "GET",
          headers: {
            "User-Agent": "SilaTV-Worker/1.0",
            "Accept": "*/*"
          },
          cf: {
            cacheTtl: 60,
            cacheEverything: true
          }
        });

        if (!upstream.ok) {
          return text("Upstream error " + upstream.status, 502);
        }

        const body = await upstream.text();

        return new Response(body, {
          status: 200,
          headers: {
            "Content-Type":
              "application/vnd.apple.mpegurl; charset=utf-8",
            "Cache-Control": "public, max-age=60",
            "X-Content-Type-Options": "nosniff"
          }
        });
      } catch (e) {
        return text("Fetch failed", 502);
      }
    }

    return text("Not Found", 404);
  }
};

// ── HEALTH SNAPSHOT ──────────────────────────────────────────

const SNAP_STATS_KEY = "snap:stats";
const SNAP_MANIFEST_KEY = "snap:clean:manifest"; // yayındaki liste
const SNAP_PREV_KEY = "snap:clean:manifest:prev"; // bir önceki yayın

async function serveCleanSnapshot(request, env) {
  if (request.method !== "GET") {
    return text("Method Not Allowed", 405);
  }

  const ua = request.headers.get("User-Agent") || "";
  const clientHdr = request.headers.get("X-Sila-Client") || "";
  const wantKey = env.SILA_CLIENT_KEY || "";

  const uaOk = ua.startsWith("SilaTVPRO/");
  const keyOk = wantKey ? clientHdr === wantKey : true;

  if (!uaOk || !keyOk) {
    return text("Forbidden", 403);
  }

  if (env.HEALTH_KV) {
    // 1) Yayındaki liste. 2) Doğrulanamıyorsa bir önceki TAM yayın (kendi bölmesinde durur, geçişten etkilenmez).
    // Yeni yayından sonra KV'nin eski parçası bazı bölgelerde 60 sn ya da daha uzun görülebilir; 2. adım bunun içindir.
    for (const [key, label] of [[SNAP_MANIFEST_KEY, "snapshot:chunked"], [SNAP_PREV_KEY, "snapshot:previous"]]) {
      const list = await readChunkedClean(env, key);
      if (list) {
        return new Response(list, {
          status: 200,
          headers: {
            "Content-Type":
              "application/vnd.apple.mpegurl; charset=utf-8",
            "Cache-Control": label === "snapshot:chunked" ? "public, max-age=60" : "no-store",
            "X-Content-Type-Options": "nosniff",
            "X-Sila-Clean": label
          }
        });
      }
    }

    // Aylar öncesinin tekil snap:clean kopyası (39.651 kayıt) ARTIK VERİLMEZ: uygulama onu yeni liste sanıp
    // eldeki tam listenin yerine koyuyordu. Hata yanıtında ise ekrandaki listeyi korur ve yeniden dener.
    if (await hasManifest(env)) {
      return new Response("Playlist temporarily unavailable", {
        status: 503,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store",
          "Retry-After": "30",
          "X-Sila-Clean": "unavailable"
        }
      });
    }
  }

  // 3) Snapshot yoksa master listeyi aynen döndür (mevcut davranış)
  return passthroughMaster(env, "no-snapshot");
}

__name(serveCleanSnapshot, "serveCleanSnapshot");

// Manifest okunamadıysa da "var" sayılır: geçici bir okuma hatası yüzünden başka kaynağa sapılmaz.
async function hasManifest(env) {
  try {
    return (await env.HEALTH_KV.get(SNAP_MANIFEST_KEY)) !== null;
  } catch (_) {
    return true;
  }
}

// Manifestin gösterdiği bölmeyi doğrulayıp verir; eksik/eski/karışık parça varsa null.
async function readChunkedClean(env, key) {
  try {
    const man = await env.HEALTH_KV.get(key, { type: "json" });

    if (
      !man ||
      (man.active !== "A" && man.active !== "B") ||
      !Number.isInteger(man.chunks) ||
      man.chunks <= 0 ||
      !(man.totalBytes > 0)
    ) {
      return null;
    }

    return Array.isArray(man.parts) ? await streamParts(env, man) : await readWhole(env, man);
  } catch (_) {
    return null;
  }
}

__name(readChunkedClean, "readChunkedClean");

// Her parça KV'ye kendi özetiyle (metadata.sha) yazılır. Bütün özetler manifestle uyuşmadan tek bayt gönderilmez.
// Liste belleğe alınmaz ve istek başına özet hesaplanmaz (14 MB'lık hesap ücretsiz planın işlemci sınırını zorluyordu).
async function streamParts(env, man) {
  if (man.parts.length !== man.chunks) return null;
  const got = await Promise.all(man.parts.map((_, i) =>
    env.HEALTH_KV.getWithMetadata("snap:clean:" + man.active + ":" + i, { type: "stream" })));

  if (got.some((g, i) => !g.value || !g.metadata || g.metadata.sha !== man.parts[i])) {
    await Promise.all(got.map((g) => (g.value ? g.value.cancel().catch(() => {}) : null)));
    return null;
  }

  // Beyan edilen boy tutmazsa bağlantı hatayla kapanır; uygulama yarım listeyi uygulamaz.
  const { readable, writable } = new FixedLengthStream(man.totalBytes);
  (async () => {
    for (const g of got) await g.value.pipeTo(writable, { preventClose: true });
    await writable.close();
  })().catch((e) => writable.abort(e).catch(() => {}));
  return readable;
}

__name(streamParts, "streamParts");

// Parça özeti taşımayan eski biçimli manifest: önceki davranış (bütün listeyi özetle).
async function readWhole(env, man) {
  const slot = man.active;
  const body = new Uint8Array(man.totalBytes); // tek tahsis; tepe bellek ≈ totalBytes + 1 chunk
  let off = 0;

  for (let i = 0; i < man.chunks; i++) {
    const ab = await env.HEALTH_KV.get(
      "snap:clean:" + slot + ":" + i,
      { type: "arrayBuffer" }
    );

    if (!ab) {
      return null; // eksik/yarım chunk → yeni snapshot'ı SERVİS ETME
    }

    const u = new Uint8Array(ab);

    if (off + u.length > body.length) {
      return null; // boyut tutarsız → fallback
    }

    body.set(u, off); // byte kopya (per-chunk decode YOK → UTF-8 güvenli)
    off += u.length;
  }

  if (off !== man.totalBytes) {
    return null; // toplam byte uyuşmazlığı → fallback
  }

  if (man.sha256) {
    const dig = await crypto.subtle.digest("SHA-256", body);
    const hex = Array.from(new Uint8Array(dig))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");

    if (hex !== man.sha256) {
      return null; // bütünlük doğrulaması başarısız → fallback
    }
  }

  return body;
}

__name(readWhole, "readWhole");

async function serveStatsSnapshot(env) {
  if (env.HEALTH_KV) {
    const stats = await env.HEALTH_KV.get(SNAP_STATS_KEY);

    if (stats) {
      return new Response(stats, {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "public, max-age=30"
        }
      });
    }
  }

  return json({
    service: "silatv-health",
    status: "no snapshot yet",
    ts: Date.now()
  });
}

async function passthroughMaster(env, reason) {
  const source = env.M3U_SOURCE_URL;

  if (!source) {
    return text("M3U_SOURCE_URL not configured", 500);
  }

  try {
    const up = await fetch(source, {
      method: "GET",
      headers: {
        "User-Agent": "SilaTV-Worker/1.0",
        "Accept": "*/*"
      },
      cf: {
        cacheTtl: 60,
        cacheEverything: true
      }
    });

    if (!up.ok) {
      return text("Upstream error " + up.status, 502);
    }

    const body = await up.text();

    return new Response(body, {
      status: 200,
      headers: {
        "Content-Type":
          "application/vnd.apple.mpegurl; charset=utf-8",
        "Cache-Control": "public, max-age=60",
        "X-Content-Type-Options": "nosniff",
        "X-Sila-Clean": "passthrough:" + (reason || "")
      }
    });
  } catch (e) {
    return text("Fetch failed", 502);
  }
}

// ── HELPERS ──────────────────────────────────────────────────

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8"
    }
  });
}

__name(json, "json");

function text(msg, status = 200) {
  return new Response(msg, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8"
    }
  });
}

__name(text, "text");

export {
  silatv_worker_default as default
};
