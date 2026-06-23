# Plex Flow Architecture

## Responsibility Split

Plex Flow deliberately does not rename or sort files itself.

- The PWA provides a mobile-friendly request surface.
- The API handles local auth and talks to Radarr/Sonarr/qBittorrent.
- Radarr owns movie matching, release selection, import, renaming, and folder layout.
- Sonarr owns series matching, season monitoring, release selection, import, renaming, and folder layout.
- Prowlarr owns indexer configuration and sync.
- FlareSolverr is an internal-only Prowlarr indexer proxy for tagged Cloudflare-protected indexers.
- qBittorrent owns transfer state.
- Plex owns library scanning and playback.

## Request Flow

```text
User searches in PWA
-> API calls Radarr movie lookup or Sonarr series lookup
-> User selects a result
-> API adds it to Radarr/Sonarr with search enabled
-> Radarr/Sonarr query synced Prowlarr indexers
-> Prowlarr routes tagged Cloudflare challenges through FlareSolverr
-> Radarr/Sonarr send selected release to qBittorrent
-> qBittorrent downloads
-> Radarr/Sonarr import into clean media folders
-> Plex scans movies or TV
```

## Series Selection Flow

Opening a series uses `POST /api/series/details`. The API ensures the title exists in Sonarr but disables the initial missing-episode search. It reads Sonarr's episodes and groups them by `seasonNumber`, preserving separate season controls in the PWA.

The details response merges Sonarr's current queue and a 30-second recent-grab handoff window into every episode. The PWA renders `available`, `searching`, `downloading`, `downloaded`, `needs_attention`, and `unavailable` states and disables every state except `available`. Repeated checks in `POST /api/series/search` and `POST /api/series/grab`, plus in-process request locks, enforce the same rule when a browser has stale data or requests arrive concurrently.

There are three download paths:

- Season: `POST /api/series/search` starts a background coordinator and returns immediately. It sends Sonarr's native `SeasonSearch`, waits for command completion plus a 10-second queue-settlement window, then runs `EpisodeSearch` only for monitored, aired episodes that remain uncovered. Fallback commands run two at a time with three seconds between batches.
- Episode: the same route sends an `EpisodeSearch` command for one episode.
- Exact release: `GET /api/series/releases` asks Sonarr for candidates, returns at most five safe summaries, and stores each full release server-side for 15 minutes. `POST /api/series/grab` sends the selected full release back to Sonarr.

Full release download URLs are not returned to the browser. Sonarr rejection reasons are returned so the PWA can explain why an oversized, low-seeder, or unwanted-quality release cannot be selected.

## Movie Selection Flow

Title lookup results are normalized and capped at four before reaching the PWA. The movie release-list action calls `POST /api/movie/details`, which ensures the movie exists in Radarr without launching an automatic search. `GET /api/movie/releases` returns at most five ranked, browser-safe summaries. `POST /api/movie/grab` sends the selected server-side release back to Radarr.

Movie and episode release selections share the same 15-minute server-side selection store, but each selection is bound to Radarr or Sonarr so it cannot be submitted to the wrong service.

The release picker preserves the native Radarr/Sonarr accepted-release order. It marks the first accepted candidate as recommended and exposes codec, custom-format score, language, age, size, seeders, indexer, and rejection reasons without exposing download URLs.

## Activity Model

`GET /api/activity` combines three state sources:

- qBittorrent supplies transfer progress, speed, ETA, stalled, and seeding states.
- Radarr/Sonarr queues supply tracked download and import state.
- Radarr/Sonarr history supplies recent successful imports and failures.

The PWA maps them into `Downloading`, `Importing`, `Ready`, `Seeding`, and `Needs attention` phases.

Sonarr may return one queue record per episode for a single season-pack torrent. The API groups queue records by `downloadId` before rendering. It uses up to four recent season references from Sonarr history, then merges Sonarr's current episode file inventory into active and recently completed season groups. Completed episodes therefore remain visible after their torrent queue rows disappear, while a history-only group with no files or live transfers is removed. Orphaned standalone `downloadFolderImported` history is omitted, while failures remain visible.

After qBittorrent enrichment, active Sonarr torrents are grouped by `seriesId + seasonNumber`. Season progress is the equal-weight average across all monitored aired episodes: files/imports are 100%, active transfers use their percentage, and queued/missing episodes are 0%. A season pack applies its percentage to each covered episode. Duplicate hashes for one episode use the highest percentage once and render as one expandable episode row with individual transfer controls. Speed is summed, while ETA uses the slowest finite child value and gains a `+` marker when queued or missing work makes it a lower bound. Bulk controls submit up to 100 validated hashes and synchronize removals through Sonarr first.

When an imported torrent leaves Sonarr's queue but remains in qBittorrent, its download hash is matched back to recent Sonarr history before grouping. This keeps imported and seeding episode torrents inside their season instead of rendering them as standalone qBittorrent cards. Activity children display the normalized episode label only; raw torrent release names remain backend metadata.

The hash-to-episode association uses a bounded in-memory index. Its first lookup loads up to 1,000 Sonarr history records; subsequent refreshes read only the newest 100 and run at most once per minute. Entries expire after 30 days and the index is capped at 1,000 hashes, keeping the 10-second Activity poll independent from deep Sonarr history scans.

Live qBittorrent-backed Activity rows expose pause/resume and remove controls. Removal first asks Radarr/Sonarr to clear the matching queue item, then removes the torrent and files from qBittorrent so the managers and transfer client do not drift apart.

Request completion checks both the Arr queue and fresh `grabbed`/import history. When the Arr command completes first, Plex Flow allows a short propagation window before returning `not_found`. All asynchronous buttons use one busy-state helper that swaps the idle label for a spinner and restores the final label when the operation settles.

Completed episode deletion uses Sonarr's `episodefile` endpoint. This removes the media file through the service that owns its library record, allowing Sonarr to mark that episode missing again. Season-level pause, resume, and remove controls continue to target only live qBittorrent hashes.

## Why Radarr/Sonarr Instead of Manual Sorting

Movie and TV organization is deceptively hard:

- Movie folders need title/year matching.
- TV needs season/episode parsing.
- Downloads often contain extras, samples, nested folders, and inconsistent names.
- Plex matching improves when files follow established naming conventions.

Radarr and Sonarr already solve these problems and expose stable APIs, so Plex Flow stays small.

## Important Paths

Inside containers:

```text
/data/torrents/incomplete
/data/torrents/complete/movies
/data/torrents/complete/tv
/data/media/movies
/data/media/tv
```

qBittorrent writes incomplete data to `/data/torrents/incomplete` and completed category data to `/data/torrents/complete/movies` or `/data/torrents/complete/tv`. Radarr/Sonarr hardlink completed media into the separate `/data/media` libraries. All paths share one `/data` mount so hardlinks are available without exposing raw torrent layouts to Plex.

On this Mac:

```text
/Users/bethrand/Desktop/Home server/data
```

## Environment Variables

- `APP_PASSWORD`: password for the PWA login.
- `SESSION_SECRET`: signs local session tokens.
- `PROWLARR_API_KEY`: used by legacy direct torrent search.
- `RADARR_API_KEY`: required for movie search/add.
- `SONARR_API_KEY`: required for series search/add.
- `RADARR_QUALITY_PROFILE`: optional exact profile name. The API prefers `Plex Flow 1080p`, then `HD-1080p`, if blank.
- `SONARR_QUALITY_PROFILE`: exact profile used for automatic series searches. The default `HD - 720p/1080p` preserves 1080p preference while allowing a size-capped 720p fallback.
- `MOVIES_PATH`: Radarr root folder inside containers.
- `TV_PATH`: Sonarr root folder inside containers.
- `MOVIES_DOWNLOAD_PATH`: qBittorrent completed movie download path.
- `TV_DOWNLOAD_PATH`: qBittorrent completed series download path.

## Reliability

- Docker health checks gate API startup on qBittorrent, Prowlarr, Radarr, and Sonarr readiness.
- Startup configuration retries with exponential backoff.
- Upstream requests have explicit timeouts.
- Lookup results cache for five minutes and expensive release searches cache for 90 seconds.
- Session tokens carry signed expirations and survive API container restarts.
- Repeated failed logins are rate limited.
- The service worker uses network-first assets with immediate activation to prevent stale PWA releases.
- New Sonarr series use a short, bounded episode-metadata poll. The PWA exposes a fresh **Check again** request when Sonarr's refresh exceeds that window.

## Testing Strategy

The included automated tests cover local helper behavior that should not depend on running containers:

- Radarr movie lookup normalization.
- Sonarr series lookup normalization.
- Quality profile selection.
- Magnet and URL parsing helpers.
- Separate season grouping and ordered episodes.
- Release ranking, five-result limits, and browser-safe release summaries.
- Four-result title lookup limits and richer media metadata normalization.

Container and integration checks are manual because they depend on configured API keys, indexers, and external services.
