# drift

A quiet social feed: scroll through posts that can be a photo, a video, text,
or any combination of the three. Post your own, like other people's.

Runs on Freebuff Sites — the React app as static assets, the API as a
Cloudflare Worker, D1 for posts and likes, R2 for uploaded media. There is no
container and no server process to keep alive.

## Layout

| Path | What it is |
| --- | --- |
| `frontend/` | React 19 + Vite, plain JavaScript |
| `serverless/src/worker.js` | The whole API: feed, posting, likes, media with byte ranges |
| `serverless/build.sh` | Builds the site and bundles the worker for deployment |
| `serverless/seed.json` | Demo feed, written into D1 on the first request |
| `frontend/public/seed/` | The demo feed's media, copied into R2 on the first request |

## Run it locally

```bash
cd frontend && npm ci
cd ../serverless && npm install
npm run dev                 # http://localhost:8787
```

`wrangler dev` emulates D1 and R2 on disk, so the first request seeds the demo
feed and everything behaves like production. No account or login is needed.

For hot reload, run the Vite dev server alongside it — it proxies `/api` and
`/media` to the worker on port 8787:

```bash
cd serverless && npm run dev      # terminal 1
cd frontend && npm run dev        # terminal 2 — http://localhost:3000
```

## Deploy

```bash
./serverless/build.sh
```

That builds `frontend/dist`, bundles the worker (seed data inlined) and writes a
deployable tree:

```
serverless/deploy/
  worker.js        the bundled Worker
  public/          index.html, hashed assets, seed media
  manifest.json    entrypoint + assets + SPA fallback
```

Deploy `serverless/deploy/manifest.json` to the Freebuff Sites project. Preview
and production are separate environments, each with its own D1 database and R2
bucket; both seed themselves from the same bundled demo feed on first request.
Nothing is shared between them, so posts and uploads do not sync across
environments.

## API

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/api/posts?limit=6&before=<id>&client_id=<id>` | Newest first, cursor-paginated. Returns `{ posts, nextCursor }`. |
| `POST` | `/api/posts` | `multipart/form-data`: `text`, `author_name`, optional `media` files (repeatable). Returns `201 { post }`. |
| `POST` | `/api/posts/<id>/like` | JSON `{ client_id, liked }`. Idempotent. Returns `{ postId, liked, count }`. |
| `GET` | `/media/<filename>` | Stored in R2, immutable caching, byte ranges so video seeks. |
| `GET` | `/api/health` | `{ ok: true, posts: n }`. |

### Validation

- Text up to 2000 characters; a post needs text or media.
- Up to 6 files per post, **10 MB each** — a Worker parses the whole multipart
  body in memory, so the ceiling is lower than a server would allow.
- Accepted types: `jpeg`, `png`, `gif`, `webp`, `mp4`, `webm`, `mov`. The
  stored extension comes from the detected MIME type, never the client's
  filename, so an upload can't be served back as HTML.

## Data

- **D1** — `posts`, `media`, `likes`. Schema is created on first request.
- **R2** — uploads under `uploads/<uuid>.<ext>`, served through `/media/...`.

To reset a deployed environment, clear its D1 database and R2 bucket; the next
request re-seeds the demo feed.

## What the app does

- **Composer** at the top of the feed: text plus up to 6 photos/videos, upload
  progress, per-file previews, editable display name (remembered in
  `localStorage`), `⌘/Ctrl + Enter` to post.
- **Feed** with infinite scroll (`IntersectionObserver`), skeletons, empty and
  end-of-feed states, and an error state with retry.
- **Posts** render text, a single photo, a 2-up or 3-up media grid (first tile
  spans the row when the count is odd), and videos with native controls.
  Photos open in a lightbox; `Esc` closes it.
- **Likes** are optimistic and persisted per browser through a `client_id`
  stored in `localStorage`.
- Responsive down to small phones, and it honours `prefers-reduced-motion`.
