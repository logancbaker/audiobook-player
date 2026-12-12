/* Service worker: keeps the app working offline, plays downloaded books from
 * the phone, and streams from Google Drive with seeking (iPhones ask for audio
 * in byte ranges, and need the sign-in token added to each request). */
const SHELL = "ab-shell-v1";
const BOOK_CACHE = "ab-books-v1";
const SHELL_FILES = ["./", "index.html", "app.js", "styles.css", "config.js", "manifest.json",
                     "icon-180.png", "icon-192.png", "icon-512.png"];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(SHELL).then(c => c.addAll(SHELL_FILES)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));

function parseRange(header, size) {
  const m = /bytes=(\d*)-(\d*)/.exec(header || "");
  if (!m) return null;
  let start = m[1] ? +m[1] : size - +m[2];
  let end = m[1] && m[2] ? +m[2] : size - 1;
  return [Math.max(0, start), Math.min(end, size - 1)];
}

// A downloaded book, answering byte-range requests from the saved copy.
async function offline(request) {
  const url = new URL(request.url);
  const cached = await (await caches.open(BOOK_CACHE)).match(url.pathname.replace(/^.*\/offline\//, "./offline/"));
  if (!cached) return new Response("Not downloaded", { status: 404 });
  const blob = await cached.blob();
  const type = cached.headers.get("Content-Type") || "audio/mp4";
  const range = parseRange(request.headers.get("Range"), blob.size);
  if (!range) {
    return new Response(blob, { headers: { "Content-Type": type, "Content-Length": blob.size, "Accept-Ranges": "bytes" } });
  }
  const [a, z] = range;
  return new Response(blob.slice(a, z + 1), {
    status: 206,
    headers: { "Content-Type": type, "Content-Length": z - a + 1, "Content-Range": `bytes ${a}-${z}/${blob.size}`, "Accept-Ranges": "bytes" },
  });
}

// Streaming from Drive: forward the range, add the token, rebuild the headers.
async function stream(request) {
  const url = new URL(request.url);
  const id = url.pathname.split("/stream/")[1];
  const size = +url.searchParams.get("size") || 0;
  const type = url.searchParams.get("type") || "audio/mp4";
  const token = url.searchParams.get("t");
  const range = size ? parseRange(request.headers.get("Range") || "bytes=0-", size) : null;
  const headers = { Authorization: "Bearer " + token };
  if (range) headers.Range = `bytes=${range[0]}-${range[1]}`;
  const r = await fetch(`https://www.googleapis.com/drive/v3/files/${id}?alt=media`, { headers });
  if (!r.ok && r.status !== 206) return new Response("Drive error", { status: r.status });
  if (!range) return new Response(r.body, { headers: { "Content-Type": type, "Accept-Ranges": "bytes" } });
  const [a, z] = range;
  return new Response(r.body, {
    status: 206,
    headers: { "Content-Type": type, "Content-Length": z - a + 1, "Content-Range": `bytes ${a}-${z}/${size}`, "Accept-Ranges": "bytes" },
  });
}

self.addEventListener("fetch", e => {
  const url = new URL(e.request.url);
  if (url.origin !== location.origin) return;
  if (url.pathname.includes("/offline/")) return e.respondWith(offline(e.request));
  if (url.pathname.includes("/stream/")) return e.respondWith(stream(e.request));
  if (url.pathname.includes("/demo/")) return;   // demo audio straight from the server
  // App files: use the network when online (so updates arrive), the saved copy when not.
  if (e.request.method === "GET") {
    e.respondWith(
      fetch(e.request).then(r => {
        if (r.ok) caches.open(SHELL).then(c => c.put(e.request, r.clone()));
        return r;
      }).catch(() => caches.match(e.request, { ignoreSearch: true }).then(r => r || caches.match("index.html")))
    );
  }
});
