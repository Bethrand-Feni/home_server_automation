# Plex Flow Architecture

## Responsibility Split

Plex Flow deliberately does not rename or sort files itself.

- The PWA provides a mobile-friendly request surface.
- The API handles local auth and talks to Radarr/Sonarr/qBittorrent.
- Radarr owns movie matching, release selection, import, renaming, and folder layout.
- Sonarr owns series matching, season monitoring, release selection, import, renaming, and folder layout.
- Prowlarr owns indexer configuration and sync.
- qBittorrent owns transfer state.
- Plex owns library scanning and playback.

## Request Flow

```text
User searches in PWA
-> API calls Radarr movie lookup or Sonarr series lookup
-> User selects a result
-> API adds it to Radarr/Sonarr with search enabled
-> Radarr/Sonarr query synced Prowlarr indexers
-> Radarr/Sonarr send selected release to qBittorrent
-> qBittorrent downloads
-> Radarr/Sonarr import into clean media folders
-> Plex scans movies or TV
```

## Series Selection Flow

Opening a series uses `POST /api/series/details`. The API ensures the title exists in Sonarr but disables the initial missing-episode search. It reads Sonarr's episodes and groups them by `seasonNumber`, preserving separate season controls in the PWA.

There are three download paths:

- Season: `POST /api/series/search` sends Sonarr a `SeasonSearch` command for one season.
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

Sonarr may return one queue record per episode for a single season-pack torrent. The API groups queue records by `downloadId` before rendering. A successful import is shown as `Ready` while its matching qBittorrent torrent remains available; orphaned `downloadFolderImported` history is omitted, while failures remain visible.

After qBittorrent enrichment, active Sonarr torrents are grouped by `seriesId + seasonNumber`. Season progress is weighted by torrent byte size, speed is summed, and the slowest finite ETA is used. Nested children are torrent-level records, so one season pack remains one child while individually grabbed episodes remain separately controllable. Bulk controls submit up to 100 validated hashes and synchronize removals through Sonarr first.

Live qBittorrent-backed Activity rows expose pause/resume and remove controls. Removal first asks Radarr/Sonarr to clear the matching queue item, then removes the torrent and files from qBittorrent so the managers and transfer client do not drift apart.

Request completion checks both the Arr queue and fresh `grabbed`/import history. When the Arr command completes first, Plex Flow allows a short propagation window before returning `not_found`. All asynchronous buttons use one busy-state helper that swaps the idle label for a spinner and restores the final label when the operation settles.

Season requests reconcile after the broad Sonarr search. Monitored, aired episodes with neither a file nor queue record are submitted together to a targeted `EpisodeSearch`. Completed, queued, unmonitored, unaired, and future episodes are excluded. The API waits within a bounded request window and continues reconciliation in the background if Sonarr needs longer.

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
