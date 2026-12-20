// Spotify recents go-between for a KWGT widget.
// Runs as a single Cloudflare Worker. Needs:
//   secrets / variables: SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET, ACCESS_KEY
//   KV namespace binding: WIDGET
//
// Routes
//   /               short status page
//   /login?k=KEY    one-time Spotify login
//   /callback       Spotify sends you back here after login
//   /feed?k=KEY&t=TRACK   what the widget reads (plain text, fields split by ";")
//                   t = the song playing now, e.g. $mi(title)$ in KWGT. Put it last in the link.
//                   When it changes, the feed updates straight away; otherwise every few minutes.
//   /covers?k=KEY   set your own name/cover for any playlist (e.g. On Repeat)
//   /img/<id>       serves covers you uploaded
//   /air?k=KEY&lat=..&lon=..   air quality in words for the clock widget ("air good")
//
// Feed layout (0-based, split on ";"):
//   0 status: ok | login | error
//   1 last title   2 last artist   3 last cover url   4 last track link
//     (when status is error, field 1 holds the reason instead)
//   5,6  tile 1 image, tile 1 link
//   7,8  tile 2 ...   up to 13,14 for tile 5
//   15 name of the playlist/album playing right now ("" if unknown)
//   16 "1" when tile 1 is what's playing right now, else "0"

const SCOPES = "user-read-recently-played user-read-currently-playing";
const FIELDS = 17;
const TILES = 5;
const API = "https://api.spotify.com/v1";

let tokenCache = { value: null, expires: 0 };
const memMeta = new Map();

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    try {
      if (path === "/") return page("Widget go-between", "<p>Running. Open <code>/login?k=YOUR_KEY</code> once to connect Spotify.</p>");
      if (path === "/callback") return callback(url, env);
      if (path.startsWith("/img/")) return serveImage(path.slice(5), env);

      if (!env.ACCESS_KEY || url.searchParams.get("k") !== env.ACCESS_KEY) {
        return new Response("Wrong or missing key", { status: 403 });
      }
      if (path === "/login") return login(url, env);
      if (path === "/feed") return feed(env, url);
      if (path === "/air") return air(url);
      if (path === "/covers") return request.method === "POST" ? saveCover(request, url, env) : coversPage(url, env);
      return new Response("Not found", { status: 404 });
    } catch (err) {
      console.error(err);
      if (path === "/feed") return text("error;" + clean(err && err.message || err) + ";".repeat(FIELDS - 2));
      return page("Something went wrong", `<p>${esc(String(err && err.message || err))}</p>`, 500);
    }
  },
};

// ---------------------------------------------------------------- login

function login(url, env) {
  const auth = new URL("https://accounts.spotify.com/authorize");
  auth.search = new URLSearchParams({
    response_type: "code",
    client_id: env.SPOTIFY_CLIENT_ID,
    scope: SCOPES,
    redirect_uri: `${url.origin}/callback`,
    state: env.ACCESS_KEY,
  }).toString();
  return Response.redirect(auth.toString(), 302);
}

async function callback(url, env) {
  if (url.searchParams.get("state") !== env.ACCESS_KEY) return new Response("Bad state", { status: 403 });
  const code = url.searchParams.get("code");
  if (!code) return page("Login cancelled", `<p>${esc(url.searchParams.get("error") || "No code returned.")}</p>`, 400);
  const res = await tokenRequest(env, {
    grant_type: "authorization_code",
    code,
    redirect_uri: `${url.origin}/callback`,
  });
  if (!res.refresh_token) throw new Error("Spotify did not return a refresh token");
  await env.WIDGET.put("refresh_token", res.refresh_token);
  tokenCache = { value: res.access_token, expires: Date.now() + (res.expires_in - 60) * 1000 };
  const feedUrl = `${url.origin}/feed?k=${env.ACCESS_KEY}`;
  return page("Connected to Spotify", `
    <p>Done. Copy this link into the widget's <b>feed</b> setting in KWGT:</p>
    <p><input readonly value="${esc(feedUrl)}" onclick="this.select()"></p>
    <p>Custom covers (for On Repeat and other Spotify-made playlists):<br>
    <a href="/covers?k=${esc(env.ACCESS_KEY)}">open the covers page</a></p>`);
}

async function tokenRequest(env, params) {
  const res = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: "Basic " + btoa(`${env.SPOTIFY_CLIENT_ID}:${env.SPOTIFY_CLIENT_SECRET}`),
    },
    body: new URLSearchParams(params).toString(),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`Spotify login failed: ${json.error_description || json.error || res.status}`);
  return json;
}

async function accessToken(env) {
  if (tokenCache.value && Date.now() < tokenCache.expires) return tokenCache.value;
  const refresh = await env.WIDGET.get("refresh_token");
  if (!refresh) return null;
  const res = await tokenRequest(env, { grant_type: "refresh_token", refresh_token: refresh });
  if (res.refresh_token && res.refresh_token !== refresh) await env.WIDGET.put("refresh_token", res.refresh_token);
  tokenCache = { value: res.access_token, expires: Date.now() + (res.expires_in - 60) * 1000 };
  return tokenCache.value;
}

async function api(path, token) {
  const res = await fetch(API + path, { headers: { Authorization: `Bearer ${token}` } });
  if (res.status === 401) tokenCache = { value: null, expires: 0 };
  return res;
}

// ---------------------------------------------------------------- recents

async function recentContexts(env) {
  // After a 429, leave Spotify alone until its Retry-After time has passed.
  // Asking again while blocked only uses up more quota.
  const until = Number(await env.WIDGET.get("cooldown_until")) || 0;
  if (Date.now() < until) return { status: "error", reason: "Spotify limit hit, paused until " + new Date(until).toISOString() };

  const token = await accessToken(env);
  if (!token) return { status: "login" };
  const res = await api("/me/player/recently-played?limit=50", token);
  if (!res.ok) {
    let reason = "recently-played " + res.status + " " + (await res.text()).slice(0, 200);
    if (res.status === 429) {
      const wait = Number(res.headers.get("Retry-After")) || 60;
      await env.WIDGET.put("cooldown_until", String(Date.now() + wait * 1000));
      reason += " (retry after " + wait + "s)";
    }
    return { status: "error", reason };
  }
  const items = (await res.json()).items || [];

  const seen = new Set();
  const contexts = [];
  let current = null;
  const now = await api("/me/player/currently-playing", token);
  if (now.status === 200) {
    const j = await now.json();
    if (j && j.item && j.item.album) {
      const uri = (j.context && j.context.uri) || j.item.album.uri;
      current = { uri, track: j.item, playing: !!j.is_playing };
      seen.add(sameKey(uri));
      contexts.push({ uri, track: j.item });
    }
  }
  for (const item of items) {
    const track = item.track;
    if (!track) continue;
    const uri = (item.context && item.context.uri) || track.album.uri;
    if (seen.has(sameKey(uri))) continue;
    seen.add(sameKey(uri));
    contexts.push({ uri, track });
  }
  return { status: "ok", token, last: items[0] && items[0].track, contexts, current };
}

// Spotify writes some links in an older form (spotify:user:NAME:playlist:ID), so find the
// type word wherever it sits and treat both forms as the same item.
const TYPES = ["playlist", "album", "artist", "show", "episode", "track"];
function parseUri(uri) {
  const base = String(uri).split(/[?#&]/)[0];   // drop session tags like ?sessionId=…&mode=enhanced
  const parts = base.split(":");
  if (base.endsWith(":collection") || parts.includes("collection")) return { type: "collection", id: "tracks" };
  const i = parts.findIndex((p) => TYPES.includes(p));
  if (i !== -1 && parts[i + 1]) return { type: parts[i], id: parts[i + 1] };
  return { type: parts[1], id: parts[parts.length - 1] };
}
function sameKey(uri) {
  const { type, id } = parseUri(uri);
  return `${type}:${id}`;
}

function openLink(uri) {
  const { type, id } = parseUri(uri);
  if (type === "collection") return "https://open.spotify.com/collection/tracks";
  return `https://open.spotify.com/${type}/${id}`;
}

function albumImage(track) {
  const imgs = (track && track.album && track.album.images) || [];
  return (imgs.find((i) => i.width && i.width <= 320) || imgs[0] || {}).url || "";
}

function pickImage(images) {
  if (!images || !images.length) return "";
  return (images.find((i) => i.width && i.width <= 320) || images[0]).url;
}

// Order: your own custom cover -> Spotify API -> Spotify embed info -> album art of the last song.
async function resolve(ctx, token, env, origin) {
  const { uri, track } = ctx;
  const { type, id } = parseUri(uri);

  const override = (await env.WIDGET.get(`ov:${sameKey(uri)}`, "json")) || (await env.WIDGET.get(`ov:${uri}`, "json"));
  if (override) return { name: override.name || "", image: override.image ? origin + override.image : albumImage(track), source: "custom" };

  if (type === "album" && track.album && track.album.uri === uri) {
    return { name: track.album.name, image: albumImage(track), source: "spotify" };
  }

  const cacheKey = `meta:${sameKey(uri)}`;
  if (memMeta.has(cacheKey)) return memMeta.get(cacheKey);
  const cached = await env.WIDGET.get(cacheKey, "json");
  if (cached) { memMeta.set(cacheKey, cached); return cached; }

  let found = null;
  if (type === "playlist" || type === "album" || type === "artist") {
    const fields = type === "playlist" ? "?fields=name,images" : "";
    const res = await api(`/${type}s/${id}${fields}`, token);
    if (res.ok) {
      const j = await res.json();
      if (pickImage(j.images)) found = { name: j.name, image: pickImage(j.images), source: "spotify" };
    }
  }
  if (!found && type !== "collection") {
    try {
      const target = encodeURIComponent(`https://open.spotify.com/${type}/${id}`);
      const res = await fetch(`https://open.spotify.com/oembed?url=${target}`);
      if (res.ok) {
        const j = await res.json();
        if (j.thumbnail_url) found = { name: j.title || "", image: j.thumbnail_url, source: "embed" };
      }
    } catch (_) { /* embed info unavailable: fall through */ }
  }
  if (found) {
    memMeta.set(cacheKey, found);
    await env.WIDGET.put(cacheKey, JSON.stringify(found), { expirationTtl: 60 * 60 * 24 * 7 });
    return found;
  }
  const name = type === "collection" ? "Liked Songs" : "";
  return { name, image: albumImage(track), source: "fallback" };
}

const clean = (s) => String(s || "").replace(/[;\r\n]+/g, ",").trim();

// When to ask Spotify again:
//   - the song in the link (t=) changed: straight away, but not more than once per SONG_GAP_MS,
//     so skipping through tracks quickly doesn't burn through the quota
//   - same song as last time: only after MIN_GAP_MS
// Refreshes in between get the copy made last time. The copy is kept in KV too, so this holds
// even when Cloudflare runs the Worker on a fresh instance. Each Spotify fetch writes to KV
// once, and KV's free plan allows 1,000 writes a day.
const SONG_GAP_MS = 15 * 1000;
const MIN_GAP_MS = 5 * 60 * 1000;
let feedCache = { body: "", at: 0, track: "" };

async function feed(env, url) {
  const origin = url.origin;
  const track = (url.searchParams.get("t") || "").trim();
  if (!feedCache.body) feedCache = (await env.WIDGET.get("last_feed", "json")) || feedCache;
  const changed = track !== "" && track !== feedCache.track;
  const gap = changed ? SONG_GAP_MS : MIN_GAP_MS;
  if (feedCache.body && Date.now() - feedCache.at < gap) return text(feedCache.body);

  const r = await recentContexts(env);
  if (r.status !== "ok") {
    console.warn(r.reason);
    // If Spotify is refusing for now, keep showing the last good covers instead of an error.
    if (r.status === "error" && feedCache.body) return text(feedCache.body);
    return text(r.status + ";" + clean(r.reason) + ";".repeat(FIELDS - 2));
  }

  const fields = new Array(FIELDS).fill("");
  fields[0] = "ok";
  if (r.last) {
    fields[1] = clean(r.last.name);
    fields[2] = clean((r.last.artists || []).map((a) => a.name).join(", "));
    fields[3] = albumImage(r.last);
    fields[4] = (r.last.external_urls && r.last.external_urls.spotify) || "";
  }
  const tiles = r.contexts.slice(0, TILES);
  const metas = await Promise.all(tiles.map((c) => resolve(c, r.token, env, origin)));
  metas.forEach((m, i) => {
    fields[5 + i * 2] = m.image;
    fields[6 + i * 2] = openLink(tiles[i].uri);
  });
  if (r.current) {
    fields[15] = clean(metas[0] && metas[0].name);
    fields[16] = "1";
  } else {
    fields[16] = "0";
  }
  const body = fields.join(";");
  feedCache = { body, at: Date.now(), track };
  await env.WIDGET.put("last_feed", JSON.stringify(feedCache));
  return text(body);
}

// ---------------------------------------------------------------- air quality

// European AQI bands (Open-Meteo, no key needed)
const AIR_WORDS = [[20, "good"], [40, "fair"], [60, "moderate"], [80, "poor"], [100, "very poor"], [Infinity, "extremely poor"]];

async function air(url) {
  const lat = Number(url.searchParams.get("lat"));
  const lon = Number(url.searchParams.get("lon"));
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return text("");
  try {
    const q = `latitude=${lat.toFixed(3)}&longitude=${lon.toFixed(3)}&current=european_aqi`;
    const res = await fetch(`https://air-quality-api.open-meteo.com/v1/air-quality?${q}`);
    if (!res.ok) return text("");
    const aqi = (await res.json())?.current?.european_aqi;
    if (typeof aqi !== "number") return text("");
    const word = AIR_WORDS.find(([max]) => aqi <= max)[1];
    return text(`air ${word}`);
  } catch (_) {
    return text("");
  }
}

// ---------------------------------------------------------------- custom covers

async function coversPage(url, env, note = "") {
  const r = await recentContexts(env);
  if (r.status === "login") return page("Not connected", `<p><a href="/login?k=${esc(env.ACCESS_KEY)}">Connect Spotify first</a>.</p>`);
  if (r.status !== "ok") return page("Couldn't reach Spotify", `<p>Try again in a minute.</p><p><small>${esc(r.reason || "")}</small></p>`);

  const rows = [];
  for (const ctx of r.contexts.slice(0, 15)) {
    const m = await resolve(ctx, r.token, env, url.origin);
    const label = m.name || ctx.uri;
    const status = { custom: "your cover", spotify: "from Spotify", embed: "from Spotify embed", fallback: "using last song's album art" }[m.source];
    rows.push(`
      <form method="post" enctype="multipart/form-data" class="row">
        <img src="${esc(m.image)}" alt="">
        <div>
          <b>${esc(label)}</b><br><small>${status}</small>
          <input type="hidden" name="uri" value="${esc(ctx.uri)}">
          <input name="name" placeholder="Name (optional)" value="${m.source === "custom" ? esc(m.name) : ""}">
          <input type="file" name="file" accept="image/*">
          <button name="do" value="save">Save cover</button>
          ${m.source === "custom" ? '<button name="do" value="remove">Remove mine</button>' : ""}
        </div>
      </form>`);
  }
  return page("Custom covers", `${note ? `<p class="note">${esc(note)}</p>` : ""}
    <p>Your recent playlists and albums, newest first. Upload an image for any that show the wrong cover.</p>
    ${rows.join("")}`);
}

async function saveCover(request, url, env) {
  const form = await request.formData();
  const uri = String(form.get("uri") || "");
  if (!uri.startsWith("spotify:")) return coversPage(url, env, "That item wasn't recognised.");

  const id = await sha(sameKey(uri));
  if (form.get("do") === "remove") {
    await env.WIDGET.delete(`ov:${sameKey(uri)}`);
    await env.WIDGET.delete(`ov:${uri}`);
    await env.WIDGET.delete(`img:${id}`);
    return coversPage(url, env, "Removed.");
  }
  const file = form.get("file");
  let image = null;
  if (file && typeof file === "object" && file.size > 0) {
    if (file.size > 5 * 1024 * 1024) return coversPage(url, env, "That image is over 5 MB. Crop it smaller and try again.");
    await env.WIDGET.put(`img:${id}`, await file.arrayBuffer(), { metadata: { type: file.type || "image/jpeg" } });
    image = `/img/${id}?v=${Date.now()}`;
  } else {
    const prev = (await env.WIDGET.get(`ov:${sameKey(uri)}`, "json")) || (await env.WIDGET.get(`ov:${uri}`, "json"));
    image = prev && prev.image;
  }
  await env.WIDGET.put(`ov:${sameKey(uri)}`, JSON.stringify({ name: String(form.get("name") || ""), image }));
  memMeta.delete(`meta:${sameKey(uri)}`);
  return coversPage(url, env, "Saved. The widget picks it up on the next song change.");
}

async function serveImage(id, env) {
  const { value, metadata } = await env.WIDGET.getWithMetadata(`img:${id.split("?")[0]}`, "arrayBuffer");
  if (!value) return new Response("Not found", { status: 404 });
  return new Response(value, { headers: { "Content-Type": (metadata && metadata.type) || "image/jpeg", "Cache-Control": "public, max-age=86400" } });
}

// ---------------------------------------------------------------- helpers

async function sha(s) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].slice(0, 12).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function text(body) {
  return new Response(body, { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function page(title, body, status = 200) {
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>
body{font:16px/1.5 system-ui,sans-serif;margin:0 auto;max-width:640px;padding:20px;background:#15131a;color:#ece8f2}
a{color:#9fd8ff}h1{font-size:22px}input{width:100%;box-sizing:border-box;margin:6px 0;padding:10px;border-radius:10px;border:1px solid #3a3644;background:#1f1c26;color:inherit}
button{padding:10px 14px;margin:4px 6px 0 0;border:0;border-radius:20px;background:#d7c4ff;color:#1a1424;font-weight:600}
.row{display:flex;gap:14px;padding:14px 0;border-top:1px solid #2c2834}.row img{width:72px;height:72px;border-radius:10px;object-fit:cover;background:#2c2834}
.row div{flex:1}small{color:#a9a3b5}.note{background:#2a2633;padding:10px 12px;border-radius:10px}
</style></head><body><h1>${esc(title)}</h1>${body}</body></html>`, { status, headers: { "Content-Type": "text/html; charset=utf-8" } });
}