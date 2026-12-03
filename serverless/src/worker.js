/**
 * drift — Cloudflare Workers port of the Flask API (backend/app.py).
 *
 * The Python backend stays the canonical implementation for the Docker/Fly/VM
 * deploys. This file exists so the same app can run on Freebuff Sites, where
 * there is no container and no disk: D1 holds the SQLite tables, R2 holds the
 * uploaded media, and the built React app is served from static assets.
 *
 * Differences from the Flask version:
 *   - 10 MB per file instead of 25 MB (Workers have 128 MB of memory and parse
 *     the whole multipart body before we see it).
 *   - Nothing is written to disk; the demo feed is seeded from bundled assets
 *     into D1 + R2 on the first request.
 */

import seed from "../seed.json";

const MAX_TEXT = 2000;
const MAX_FILES = 6;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_BYTES = 40 * 1024 * 1024;

const IMAGE_TYPES = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/gif": ".gif",
  "image/webp": ".webp",
};
const VIDEO_TYPES = {
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
};
const MIME_BY_EXT = Object.fromEntries(
  Object.entries({ ...IMAGE_TYPES, ...VIDEO_TYPES }).map(([mime, ext]) => [ext, mime]),
);

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS posts (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     author_name TEXT NOT NULL,
     author_handle TEXT NOT NULL,
     text TEXT NOT NULL DEFAULT '',
     created_at TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS media (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     post_id INTEGER NOT NULL,
     kind TEXT NOT NULL,
     filename TEXT NOT NULL,
     mime TEXT NOT NULL,
     original_name TEXT NOT NULL DEFAULT '',
     position INTEGER NOT NULL DEFAULT 0
   )`,
  `CREATE TABLE IF NOT EXISTS likes (
     post_id INTEGER NOT NULL,
     client_id TEXT NOT NULL,
     PRIMARY KEY (post_id, client_id)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_media_post ON media(post_id)`,
  `CREATE INDEX IF NOT EXISTS idx_likes_post ON likes(post_id)`,
];

// --------------------------------------------------------------------------- //
// helpers
// --------------------------------------------------------------------------- //
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function utcNow() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

function slugifyHandle(name) {
  const slug = String(name).trim().toLowerCase().replace(/\s+/g, "").replace(/[^a-z0-9_]+/g, "");
  return slug.slice(0, 24) || "you";
}

function normalizeName(value) {
  return String(value ?? "").trim().split(/\s+/).filter(Boolean).join(" ").slice(0, 40) || "You";
}

function resolveMedia(file) {
  let mime = String(file.type || "").toLowerCase();
  if (!IMAGE_TYPES[mime] && !VIDEO_TYPES[mime]) {
    const ext = `.${String(file.name || "").split(".").pop().toLowerCase()}`;
    mime = MIME_BY_EXT[ext] || "";
  }
  if (IMAGE_TYPES[mime]) return { kind: "image", mime, ext: IMAGE_TYPES[mime] };
  if (VIDEO_TYPES[mime]) return { kind: "video", mime, ext: VIDEO_TYPES[mime] };
  return null;
}

function mimeForFile(filename) {
  const ext = `.${String(filename).split(".").pop().toLowerCase()}`;
  return MIME_BY_EXT[ext] || "application/octet-stream";
}

function serialize(rows, mediaRows) {
  const byPost = new Map();
  for (const item of mediaRows) {
    if (!byPost.has(item.post_id)) byPost.set(item.post_id, []);
    byPost.get(item.post_id).push({
      id: item.id,
      kind: item.kind,
      mime: item.mime,
      url: `/media/${item.filename}`,
      alt: item.original_name,
    });
  }
  return rows.map((row) => ({
    id: row.id,
    author: { name: row.author_name, handle: row.author_handle },
    text: row.text,
    createdAt: row.created_at,
    media: byPost.get(row.id) || [],
    likes: { count: row.like_count, liked: Boolean(row.liked) },
  }));
}

async function loadPost(env, postId, clientId) {
  const row = await env.DB.prepare(
    `SELECT p.*,
            (SELECT COUNT(*) FROM likes l WHERE l.post_id = p.id) AS like_count,
            EXISTS(SELECT 1 FROM likes l2 WHERE l2.post_id = p.id AND l2.client_id = ?) AS liked
       FROM posts p WHERE p.id = ?`,
  )
    .bind(clientId, postId)
    .first();
  if (!row) return null;
  const { results } = await env.DB.prepare(
    "SELECT * FROM media WHERE post_id = ? ORDER BY position, id",
  )
    .bind(postId)
    .all();
  return serialize([row], results)[0];
}

// --------------------------------------------------------------------------- //
// schema + demo seed
// --------------------------------------------------------------------------- //
let ready = null;

function ensureReady(env, origin) {
  if (!ready) {
    ready = init(env, origin).catch((error) => {
      ready = null;
      throw error;
    });
  }
  return ready;
}

async function init(env, origin) {
  await env.DB.batch(SCHEMA.map((sql) => env.DB.prepare(sql)));
  await seedIfEmpty(env, origin);
}

async function seedIfEmpty(env, origin) {
  try {
    const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM posts").first();
    if (row && row.n > 0) return;

    for (const post of seed.posts) {
      const inserted = await env.DB.prepare(
        "INSERT INTO posts (author_name, author_handle, text, created_at) VALUES (?, ?, ?, ?)",
      )
        .bind(post.author_name, post.author_handle, post.text, post.created_at)
        .run();
      const postId = inserted.meta.last_row_id;

      for (const item of post.media) {
        const key = `uploads/${item.filename}`;
        const existing = await env.FILES.head(key);
        if (!existing) {
          const asset = await env.ASSETS.fetch(new URL(`/seed/${item.filename}`, origin).toString());
          if (asset.ok) {
            await env.FILES.put(key, asset.body, { httpMetadata: { contentType: item.mime } });
          }
        }
        await env.DB.prepare(
          "INSERT INTO media (post_id, kind, filename, mime, original_name, position) VALUES (?, ?, ?, ?, ?, ?)",
        )
          .bind(postId, item.kind, item.filename, item.mime, item.original_name, item.position)
          .run();
      }
    }
  } catch (error) {
    // A seed failure must not take the whole app down.
    console.error("seed failed", error);
  }
}

// --------------------------------------------------------------------------- //
// routes
// --------------------------------------------------------------------------- //
async function health(env) {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM posts").first();
  return json({ ok: true, posts: row ? row.n : 0 });
}

async function listPosts(request, env) {
  const url = new URL(request.url);
  const clientId = (url.searchParams.get("client_id") || "").trim().slice(0, 64);

  const rawLimit = url.searchParams.get("limit") ?? "6";
  const limit = Number.parseInt(rawLimit, 10);
  if (Number.isNaN(limit)) return json({ error: "limit must be a number" }, 400);
  const clamped = Math.max(1, Math.min(limit, 20));

  const beforeRaw = url.searchParams.get("before");
  let before = null;
  if (beforeRaw) {
    const parsed = Number.parseInt(beforeRaw, 10);
    if (Number.isNaN(parsed)) return json({ error: "before must be a post id" }, 400);
    before = parsed;
  }

  const where = before === null ? "" : "WHERE p.id < ?";
  const sql = `SELECT p.*,
                      (SELECT COUNT(*) FROM likes l WHERE l.post_id = p.id) AS like_count,
                      EXISTS(SELECT 1 FROM likes l2 WHERE l2.post_id = p.id AND l2.client_id = ?) AS liked
                 FROM posts p ${where}
                ORDER BY p.id DESC
                LIMIT ?`;
  const args = before === null ? [clientId, clamped + 1] : [clientId, before, clamped + 1];
  const { results } = await env.DB.prepare(sql).bind(...args).all();

  const hasMore = results.length > clamped;
  const page = hasMore ? results.slice(0, clamped) : results;
  let mediaRows = [];
  if (page.length) {
    const placeholders = page.map(() => "?").join(",");
    const mediaQuery = await env.DB.prepare(
      `SELECT * FROM media WHERE post_id IN (${placeholders}) ORDER BY post_id, position, id`,
    )
      .bind(...page.map((row) => row.id))
      .all();
    mediaRows = mediaQuery.results;
  }

  return json({
    posts: serialize(page, mediaRows),
    nextCursor: hasMore && page.length ? page[page.length - 1].id : null,
  });
}

async function createPost(request, env) {
  let form;
  try {
    form = await request.formData();
  } catch {
    return json({ error: "That upload is too large (10 MB per file, 6 files)." }, 413);
  }

  const text = String(form.get("text") ?? "").trim();
  if (text.length > MAX_TEXT) {
    return json({ error: `Text is limited to ${MAX_TEXT} characters.` }, 400);
  }

  const authorName = normalizeName(form.get("author_name"));
  const handle = slugifyHandle(authorName);

  const uploads = form
    .getAll("media")
    .filter((item) => item && typeof item === "object" && typeof item.name === "string" && item.size >= 0);

  if (uploads.length > MAX_FILES) {
    return json({ error: `Up to ${MAX_FILES} files per post.` }, 400);
  }
  if (!text && uploads.length === 0) {
    return json({ error: "Add some text, a photo, or a video." }, 400);
  }

  const total = uploads.reduce((sum, file) => sum + file.size, 0);
  if (total > MAX_TOTAL_BYTES) {
    return json({ error: "That upload is too large (10 MB per file, 6 files)." }, 413);
  }

  const saved = [];
  try {
    for (const [position, file] of uploads.entries()) {
      const resolved = resolveMedia(file);
      if (!resolved) {
        throw Object.assign(new Error(`Unsupported file type: ${file.name}`), { status: 415 });
      }
      if (file.size > MAX_FILE_BYTES) {
        throw Object.assign(new Error("Each file must be 10 MB or smaller."), { status: 413 });
      }
      const filename = `${crypto.randomUUID().replace(/-/g, "")}${resolved.ext}`;
      await env.FILES.put(`uploads/${filename}`, file.stream(), {
        httpMetadata: { contentType: resolved.mime },
      });
      saved.push({
        kind: resolved.kind,
        mime: resolved.mime,
        filename,
        original_name: String(file.name || "").split("/").pop().slice(0, 120),
        position,
      });
    }

    const createdAt = utcNow();
    const inserted = await env.DB.prepare(
      "INSERT INTO posts (author_name, author_handle, text, created_at) VALUES (?, ?, ?, ?)",
    )
      .bind(authorName, handle, text, createdAt)
      .run();
    const postId = inserted.meta.last_row_id;

    for (const item of saved) {
      await env.DB.prepare(
        "INSERT INTO media (post_id, kind, filename, mime, original_name, position) VALUES (?, ?, ?, ?, ?, ?)",
      )
        .bind(postId, item.kind, item.filename, item.mime, item.original_name, item.position)
        .run();
    }

    const clientId = String(form.get("client_id") ?? "").trim().slice(0, 64);
    return json({ post: await loadPost(env, postId, clientId) }, 201);
  } catch (error) {
    await Promise.all(saved.map((item) => env.FILES.delete(`uploads/${item.filename}`).catch(() => {})));
    const status = error.status || 500;
    return json({ error: status === 500 ? "Something went wrong." : error.message }, status);
  }
}

async function likePost(request, env, postId) {
  let data = {};
  try {
    data = (await request.json()) || {};
  } catch {
    data = {};
  }
  const clientId = String(data.client_id ?? "").trim().slice(0, 64);
  if (!clientId) return json({ error: "client_id is required" }, 400);

  const exists = await env.DB.prepare("SELECT 1 AS ok FROM posts WHERE id = ?").bind(postId).first();
  if (!exists) return json({ error: "Post not found" }, 404);

  if (data.liked) {
    await env.DB.prepare("INSERT OR IGNORE INTO likes (post_id, client_id) VALUES (?, ?)")
      .bind(postId, clientId)
      .run();
  } else {
    await env.DB.prepare("DELETE FROM likes WHERE post_id = ? AND client_id = ?")
      .bind(postId, clientId)
      .run();
  }

  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM likes WHERE post_id = ?")
    .bind(postId)
    .first();
  return json({ postId, liked: Boolean(data.liked), count: row ? row.n : 0 });
}

async function serveMedia(request, env, filename) {
  if (!/^[A-Za-z0-9._-]+$/.test(filename) || filename.includes("..")) {
    return new Response("Not found", { status: 404 });
  }

  const key = `uploads/${filename}`;
  const rangeHeader = request.headers.get("range");
  let object;
  try {
    object = rangeHeader
      ? await env.FILES.get(key, { range: request.headers })
      : await env.FILES.get(key);
  } catch {
    return new Response("Not found", { status: 404 });
  }
  if (!object) return new Response("Not found", { status: 404 });

  const headers = new Headers({
    "Content-Type": object.httpMetadata?.contentType || mimeForFile(filename),
    "Cache-Control": "public, max-age=31536000, immutable",
    "Accept-Ranges": "bytes",
  });

  // R2 objects always expose a `range` of the whole object, so only answer
  // 206 when the client actually asked for one.
  if (rangeHeader && object.range) {
    const offset = object.range.offset ?? 0;
    const length = object.range.length ?? object.size - offset;
    headers.set("Content-Range", `bytes ${offset}-${offset + length - 1}/${object.size}`);
    headers.set("Content-Length", String(length));
    return new Response(request.method === "HEAD" ? null : object.body, { status: 206, headers });
  }

  headers.set("Content-Length", String(object.size));
  return new Response(request.method === "HEAD" ? null : object.body, { status: 200, headers });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname } = url;

    try {
      if (pathname.startsWith("/api/") || pathname.startsWith("/media/")) {
        await ensureReady(env, url.origin);
      }

      if (pathname === "/api/health") return await health(env);

      if (pathname === "/api/posts") {
        if (request.method === "GET") return await listPosts(request, env);
        if (request.method === "POST") return await createPost(request, env);
        return json({ error: "Method not allowed" }, 405);
      }

      const likeMatch = pathname.match(/^\/api\/posts\/(\d+)\/like$/);
      if (likeMatch) {
        if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
        return await likePost(request, env, Number(likeMatch[1]));
      }

      if (pathname.startsWith("/media/")) {
        return await serveMedia(request, env, decodeURIComponent(pathname.slice("/media/".length)));
      }

      if (pathname.startsWith("/api/")) return json({ error: "Not found" }, 404);

      return env.ASSETS.fetch(request);
    } catch (error) {
      console.error("unhandled", error);
      return json({ error: "Something went wrong." }, 500);
    }
  },
};
