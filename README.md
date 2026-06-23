# Plex Flow

Plex Flow is a local Wi-Fi PWA for requesting movies and series from a home server.

The current flow uses the standard Plex automation stack:

```text
Plex Flow PWA
-> Plex Flow API
-> Radarr for movies / Sonarr for series
-> Prowlarr indexers
-> qBittorrent downloads
-> Radarr/Sonarr import clean files
-> Plex scans organized libraries
```

Only configure indexers and download sources that you have the right to use.

## Services

- PWA: `http://127.0.0.1:8088`
- API: `http://127.0.0.1:3000`
- qBittorrent: `http://127.0.0.1:8080`
- Prowlarr: `http://127.0.0.1:9696`
- Radarr: `http://127.0.0.1:7878`
- Sonarr: `http://127.0.0.1:8989`

On a phone, replace `127.0.0.1` with the home server LAN IP.

## Folders

Docker Desktop maps the project `./data` folder into every media container as `/data`.

```text
./data/media/movies              -> /data/media/movies
./data/media/tv                  -> /data/media/tv
./data/torrents/incomplete       -> /data/torrents/incomplete
./data/torrents/complete/movies  -> /data/torrents/complete/movies
./data/torrents/complete/tv      -> /data/torrents/complete/tv
```

Point Plex libraries at:

```text
/Users/bethrand/Desktop/Home server/data/media/movies
/Users/bethrand/Desktop/Home server/data/media/tv
```

If Plex runs in Docker, mount this project `./data` folder into the Plex container as `/data`.

## First Run

1. Start the stack:

   ```sh
   cd "/Users/bethrand/Desktop/Home server"
   docker compose up -d
   ```

2. Open qBittorrent and confirm login:

   ```text
   http://127.0.0.1:8080
   username: admin
   password: adminadmin
   ```

3. Open Prowlarr, Radarr, and Sonarr once so they finish first-run setup.

4. Copy API keys into `.env`:

   - Prowlarr: `Settings -> General -> API Key`
   - Radarr: `Settings -> General -> API Key`
   - Sonarr: `Settings -> General -> API Key`

5. Restart the API after editing `.env`:

   ```sh
   docker compose up -d --build --force-recreate plex-flow-api
   ```

## Required App Wiring

Radarr and Sonarr must be connected to qBittorrent and Prowlarr before Plex Flow can complete requests.

### qBittorrent Download Clients

In Radarr:

- Go to `Settings -> Download Clients`.
- Add qBittorrent.
- Host: `qbittorrent`
- Port: `8080`
- Username: `admin`
- Password: `adminadmin`
- Category: `movies`

In Sonarr:

- Go to `Settings -> Download Clients`.
- Add qBittorrent.
- Host: `qbittorrent`
- Port: `8080`
- Username: `admin`
- Password: `adminadmin`
- Category: `series`

### Root Folders

Plex Flow will try to create these Radarr/Sonarr root folder entries automatically when you add a movie or series. If an app refuses the request, add them manually.

In Radarr, the root folder should be:

```text
/data/media/movies
```

In Sonarr, the root folder should be:

```text
/data/media/tv
```

### Prowlarr Apps

In Prowlarr:

- Add your working indexers.
- Add Radarr under `Settings -> Apps`.
- Add Sonarr under `Settings -> Apps`.
- Use these URLs from inside Docker:

```text
http://radarr:7878
http://sonarr:8989
```

- Use the Radarr and Sonarr API keys.
- Sync indexers to both apps.

### FlareSolverr For Cloudflare Indexers

The Compose stack includes the official pinned FlareSolverr container. It is available only inside the Docker network at `http://flaresolverr:8191`; port `8191` is not exposed to the LAN.

In Prowlarr:

1. Open `Settings -> Indexer Proxies` and add a FlareSolverr proxy.
2. Set the host to `http://flaresolverr:8191`.
3. Add a tag such as `cloudflare` to the proxy.
4. Add the same tag only to indexers that fail with Cloudflare protection.
5. Test the proxy, then test each tagged indexer.

FlareSolverr addresses supported Cloudflare/DDoS-GUARD challenges. It does not fix indexer `429 TooManyRequests` limits, dead domains, ISP blocks, missing categories, or torrents with no seeders. Chromium is launched for challenged requests, so avoid assigning the proxy to indexers that already work normally.

## PWA Login

Open:

```text
http://127.0.0.1:8088
```

Use:

```text
API URL: http://127.0.0.1:3000
Password: value of APP_PASSWORD in .env
```

Your current local `.env` uses `APP_PASSWORD=1234`.

The Activity tab polls qBittorrent, Radarr, and Sonarr every 10 seconds while that tab is open and the browser is visible. It reports downloading, importing, ready, seeding, and attention states. The manual refresh button appears on Activity and updates immediately.

Season-pack queue records are grouped by torrent download ID, so one torrent appears once with an episode count. Separate episode torrents from the same `seriesId + seasonNumber` are then grouped into one expandable season entry. Its parent shows byte-weighted progress, combined speed, episode/torrent counts, and bulk controls; expanding it shows each underlying torrent. Open season groups remain expanded across polling refreshes. Imported-history records do not remain as stale `Ready` cards after the matching torrent has been removed from qBittorrent; failed history remains visible because it may still need attention.

## Search And Movie Selection

Movie and series title searches return at most four matches. Each result includes available year, runtime, rating, certification, studio or network, status, season count, and genres so similarly named titles are easier to distinguish.

Movies have two actions:

- The download arrow adds the movie to Radarr and lets Radarr choose automatically.
- The release-list icon explicitly selects the movie, adds it to Radarr without starting an automatic search, then shows at most five release candidates. Choosing one sends that exact release back through Radarr.

Release candidates show quality, size, seeders, indexer, and Radarr rejection reasons. Radarr still owns qBittorrent tracking, failed-download handling, import, renaming, and the final Plex folder.

## Series And Season Flow

Series requests keep batch controls out of the way until they are needed:

1. Search for a series and select `Select series`.
2. Plex Flow adds the series to Sonarr without automatically searching the entire show. Existing Sonarr series are reused.
3. Seasons are displayed separately. Expanding a season shows only that season's episodes and their current state.
4. `Download season` asks Sonarr to search only that season. Sonarr may choose a season pack or several episode releases.
5. `Download` beside an episode asks Sonarr to search only that episode.
6. `Choose release` asks Sonarr for episode releases and displays at most five choices, with accepted releases first and higher seeder counts next.
7. Choosing a release sends that exact choice back through Sonarr, preserving qBittorrent tracking, import, renaming, season folders, and Plex-ready organization.

Rejected choices remain visible with Sonarr's reason, such as excessive size, unwanted quality, or too few seeders, but cannot be selected. Manual choices expire after 15 minutes and can be refreshed by reopening `Choose release`.

## Quality Defaults

Plex Flow uses Radarr/Sonarr to choose the actual release. The PWA only adds the movie or series and asks the correct app to search.

For sane default grabs, the API applies compact 1080p release rules on startup and from `Settings -> Apply rules`:

- Radarr uses `Plex Flow 1080p` for movies.
- Sonarr uses `HD-1080p` for series.
- 1080p quality definition size caps are tightened so massive episode/movie files are rejected.
- Prowlarr's application profile is the source of truth for minimum seeders.
- Torrent indexers synced into Radarr/Sonarr require at least `MINIMUM_SEEDERS`.
- qBittorrent pauses completed torrents at ratio `1.0` or 24 hours so Radarr/Sonarr can remove them after import.

Current defaults:

```text
MINIMUM_SEEDERS=10
APPLY_RELEASE_RULES_ON_STARTUP=true
```

The size caps are expressed in Radarr/Sonarr's quality-definition units, which are MB per minute. Roughly, this keeps a normal 1080p TV episode around the sub-1.5 GB range and keeps a 2-hour 1080p movie in the normal Plex-friendly range instead of allowing 30-70 GB releases. Series use the `HD - 720p/1080p` profile: Sonarr still prefers an acceptable 1080p result but can fall back to a size-capped 720p release when indexer coverage is thin. `MINIMUM_SEEDERS=10` remains the balanced default; lowering it admits more older results but materially increases stalled and stale grabs.

Series more than five years old display an **Older series** availability tag. This is guidance, not a rejection rule: older public torrents often have fewer live seeders, incomplete season coverage, and slower searches. Use per-episode **Choose release** for these titles rather than lowering the global seeder floor.

Season downloads use Sonarr's native `SeasonSearch`. Sonarr decides whether an accepted season pack or individual episode releases best cover the monitored, missing episodes, then keeps responsibility for importing and naming them. Activity groups the resulting transfers by season and adds Sonarr's file inventory, so downloaded, active, and missing episode counts remain distinct. Expand a season to see completed files alongside active torrents; completed episodes can be deleted individually through Sonarr.

After a native season search completes, Plex Flow waits 10 seconds for Sonarr's queue and grab history to settle. It then searches only monitored, aired episodes that still have no file, queue row, or recent grab. Fallback `EpisodeSearch` commands run in batches of two, with a three-second pause between batches, reducing broad-search omissions without flooding Prowlarr. The season request returns immediately while this work continues in the background.

Series controls are queue-aware. Downloaded, queued, recently grabbed, unaired, unmonitored, and attention-state episodes are disabled in the season browser. Partially covered seasons use **Download missing**; fully queued or downloaded seasons cannot be requested again. The API repeats these checks immediately before automatic searches and exact-release grabs, and applies a per-season or per-episode request lock so stale tabs and simultaneous users cannot create duplicate searches.

Season Activity progress is episode-based: downloaded or imported episodes count as 100%, active episodes use their transfer percentage, and queued or missing episodes count as 0%. Duplicate torrent hashes for one episode are consolidated into one expandable row and contribute only their highest progress once. Parent ETA is marked with `+` when queued or missing work means the displayed time is only a lower bound.

## API Routes

- `POST /api/login`
- `GET /api/media/search?type=movie&query=...`
- `GET /api/media/search?type=series&query=...`
- `POST /api/media/add`
- `POST /api/movie/details`
- `GET /api/movie/releases?movieId=...`
- `POST /api/movie/grab`
- `POST /api/series/details`
- `POST /api/series/search`
- `GET /api/series/releases?episodeId=...`
- `POST /api/series/grab`
- `POST /api/setup/release-rules`
- `GET /api/setup/status`
- `GET /api/activity`
- `POST /api/activity/control` pauses, resumes, or removes a live qBittorrent transfer. Removal also clears the matching Radarr/Sonarr queue item and downloaded files.
- `POST /api/series/episode-file/delete` deletes one completed episode through Sonarr so its library state stays synchronized.
- `GET /api/downloads`
- `GET /api/health`

## qBittorrent Categories

Plex Flow configures qBittorrent with two categories:

```text
movies -> /data/torrents/complete/movies
series -> /data/torrents/complete/tv
```

Radarr uses the `movies` category and imports/hardlinks into `/data/media/movies`. Sonarr uses `series` and imports/hardlinks into `/data/media/tv`. Completed download folders and Plex library folders must remain separate even though they share the same `/data` mount. This permits efficient hardlinks while keeping raw release folders away from Plex.

Existing torrents retain the save path they had when added; category edits affect new grabs. Plex Flow retries category and release-policy configuration during startup if dependent services are still starting.

## Settings And Health

The gear button opens the admin settings surface. It shows service connectivity, Prowlarr indexer health, current seeder policy, and release-rule controls. Unhealthy public indexers remain visible rather than silently disappearing from the request experience.

## Release Ranking

The five-choice picker preserves Radarr/Sonarr's native accepted-release order instead of re-sorting solely by seeders. The first accepted result is marked `Recommended`. Cards include quality, codec, size, seeders, age, language, custom-format score, indexer, and rejection reasons when supplied by Radarr/Sonarr.

Automatic requests show an icon-only loading indicator while Radarr/Sonarr search. Plex Flow reports **Download started** after either a matching queue item or a fresh grabbed/imported history event appears. A short grace window handles the delay between an Arr search command completing and its queue updating. **Download not found** is shown only after that window ends without evidence of a grab. Use **Choose release** to inspect whether size, seeders, quality, or another rule rejected the available candidates before loosening global limits.

## Redownload And State Recovery

Radarr and Sonarr are the source of truth for requested movies and series. qBittorrent is only the transfer tool. If you delete a torrent directly in qBittorrent, Radarr/Sonarr may still think the title is already added or recently grabbed.

Recommended process:

1. Prefer removing or blocklisting failed downloads from Radarr/Sonarr Activity instead of deleting only in qBittorrent.
2. If you already deleted the torrent from qBittorrent, request the same movie/series again from Plex Flow.
3. Plex Flow checks the Radarr/Sonarr library and queue before doing anything.
4. If the title is not in Radarr/Sonarr, Plex Flow adds it and starts a search.
5. If the title is already in Radarr/Sonarr and has an active queue item, Plex Flow returns `already downloading` and does not start another search.
6. If the title is already in Radarr/Sonarr but has no active queue item, Plex Flow restarts the Radarr/Sonarr search.
7. If it still refuses to grab, open Radarr/Sonarr Activity or Blocklist and remove the failed/stale grab, then search again.

This avoids the common data discrepancy where qBittorrent is empty but Radarr/Sonarr still hold the library and history state.

Legacy direct torrent endpoints still exist:

- `GET /api/search?query=...`
- `POST /api/download`

## Tests

Run local API syntax and unit tests:

```sh
cd "/Users/bethrand/Desktop/Home server/api"
npm test
npm run check
```

Validate Compose:

```sh
cd "/Users/bethrand/Desktop/Home server"
docker compose config
docker compose ps
```

## Troubleshooting

- If PWA search says `RADARR_API_KEY is not configured`, paste the Radarr API key into `.env` and recreate `plex-flow-api`.
- If series search says `SONARR_API_KEY is not configured`, paste the Sonarr API key into `.env` and recreate `plex-flow-api`.
- If Radarr/Sonarr cannot find releases, check Prowlarr app sync and indexer tests.
- If downloads do not start, check Radarr/Sonarr download client settings.
- If Sonarr says `Report sent to qBittorrent` but nothing appears, check qBittorrent categories. `series` should save to `/data/torrents/complete/tv`; Sonarr then imports into `/data/media/tv`.
- If files download but do not appear in Plex, check Radarr/Sonarr activity and import errors first.
- When a newly selected series is still refreshing in Sonarr, Plex Flow briefly retries the episode lookup. If Sonarr needs longer, use **Check again** in the season panel; it performs a fresh lookup instead of reopening cached empty data.
