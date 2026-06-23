import http from "node:http";
import crypto from "node:crypto";
import { booleanFromValue, calculateProgress, chooseQualityProfile, enrichDownloadWithHistory, filterEmptySeasonActivity, findUncoveredAiredEpisodes, groupQueueItems, groupSeasonActivity, groupSeriesSeasons, historyPhase, isMagnetUrl, isTorrentHash, limitTitleResults, matchesServarrRecord, mergeSeasonEpisodeActivity, normalizeMovie, normalizeRelease, normalizeSeries, parseUrl, pollForEpisodes, rankAndLimitReleases, stableId } from "./media.js";

const config = {
  port: numberFromEnv("PORT", 3000),
  appPassword: process.env.APP_PASSWORD || "change-me",
  sessionSecret: process.env.SESSION_SECRET || "change-me-local-secret",
  prowlarrUrl: trimTrailingSlash(process.env.PROWLARR_URL || "http://prowlarr:9696"),
  prowlarrApiKey: process.env.PROWLARR_API_KEY || "",
  qbittorrentUrl: trimTrailingSlash(process.env.QBITTORRENT_URL || "http://qbittorrent:8080"),
  qbittorrentUser: process.env.QBITTORRENT_USER || "admin",
  qbittorrentPass: process.env.QBITTORRENT_PASS || "adminadmin",
  qbittorrentCategory: process.env.QBITTORRENT_CATEGORY || "movies",
  qbittorrentTvCategory: process.env.QBITTORRENT_TV_CATEGORY || "series",
  moviesPath: process.env.MOVIES_PATH || "/data/media/movies",
  tvPath: process.env.TV_PATH || "/data/media/tv",
  moviesDownloadPath: process.env.MOVIES_DOWNLOAD_PATH || "/data/torrents/complete/movies",
  tvDownloadPath: process.env.TV_DOWNLOAD_PATH || "/data/torrents/complete/tv",
  incompletePath: process.env.INCOMPLETE_PATH || "/data/torrents/incomplete",
  radarrUrl: trimTrailingSlash(process.env.RADARR_URL || "http://radarr:7878"),
  radarrApiKey: process.env.RADARR_API_KEY || "",
  radarrQualityProfile: process.env.RADARR_QUALITY_PROFILE || "",
  sonarrUrl: trimTrailingSlash(process.env.SONARR_URL || "http://sonarr:8989"),
  sonarrApiKey: process.env.SONARR_API_KEY || "",
  sonarrQualityProfile: process.env.SONARR_QUALITY_PROFILE || "HD - 720p/1080p",
  minimumSeeders: numberFromEnv("MINIMUM_SEEDERS", 10),
  applyReleaseRulesOnStartup: booleanFromValue(process.env.APPLY_RELEASE_RULES_ON_STARTUP, true)
};

const releaseSelections = new Map();
const requestCache = new Map();
const downloadHistoryIndex = new Map();
const loginAttempts = new Map();
const seriesSearchLocks = new Map();
const seasonSearchJobs = new Map();
let qbitCookie = "";
let downloadHistoryRefreshedAt = 0;
let downloadHistoryRefreshPromise = null;

const DOWNLOAD_HISTORY_REFRESH_MS = 1000 * 60;
const DOWNLOAD_HISTORY_RETENTION_MS = 1000 * 60 * 60 * 24 * 30;
const DOWNLOAD_HISTORY_MAX_ENTRIES = 1000;

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === "OPTIONS") return sendNoContent(res);

    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

    if (req.method === "GET" && url.pathname === "/api/health") {
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === "POST" && url.pathname === "/api/login") {
      const clientId = req.socket.remoteAddress || "local";
      if (isLoginRateLimited(clientId)) return sendJson(res, 429, { error: "Too many login attempts. Try again shortly." });
      const body = await readJson(req);
      if (!body.password || body.password !== config.appPassword) {
        recordLoginFailure(clientId);
        return sendJson(res, 401, { error: "Invalid password" });
      }

      loginAttempts.delete(clientId);
      const token = signToken(crypto.randomUUID(), Date.now() + 1000 * 60 * 60 * 24 * 14);
      return sendJson(res, 200, { token });
    }

    if (!isAuthenticated(req)) {
      return sendJson(res, 401, { error: "Unauthorized" });
    }

    if (req.method === "GET" && url.pathname === "/api/search") {
      const query = (url.searchParams.get("query") || "").trim();
      if (query.length < 2) return sendJson(res, 400, { error: "Search query must be at least 2 characters" });
      const results = await searchProwlarr(query);
      return sendJson(res, 200, { results });
    }

    if (req.method === "GET" && url.pathname === "/api/media/search") {
      const query = (url.searchParams.get("query") || "").trim();
      const type = (url.searchParams.get("type") || "movie").trim();
      if (query.length < 2) return sendJson(res, 400, { error: "Search query must be at least 2 characters" });
      if (!["movie", "series"].includes(type)) return sendJson(res, 400, { error: "type must be movie or series" });

      const results = type === "movie" ? await searchRadarr(query) : await searchSonarr(query);
      return sendJson(res, 200, { results });
    }

    if (req.method === "POST" && url.pathname === "/api/media/add") {
      const body = await readJson(req);
      if (!["movie", "series"].includes(body.type)) return sendJson(res, 400, { error: "type must be movie or series" });
      if (!body.item) return sendJson(res, 400, { error: "item is required" });

      const result = body.type === "movie" ? await addMovie(body.item) : await addSeries(body.item);
      return sendJson(res, 202, result);
    }

    if (req.method === "POST" && url.pathname === "/api/movie/details") {
      const body = await readJson(req);
      if (!body.item) return sendJson(res, 400, { error: "item is required" });
      const details = await prepareMovie(body.item);
      return sendJson(res, 200, details);
    }

    if (req.method === "GET" && url.pathname === "/api/movie/releases") {
      const movieId = Number(url.searchParams.get("movieId"));
      if (!movieId) return sendJson(res, 400, { error: "movieId is required" });
      const releases = await getMovieReleases(movieId);
      return sendJson(res, 200, { releases, limit: 5 });
    }

    if (req.method === "POST" && url.pathname === "/api/movie/grab") {
      const body = await readJson(req);
      const result = await grabRelease(body.selectionId, "radarr");
      return sendJson(res, 202, result);
    }

    if (req.method === "POST" && url.pathname === "/api/series/details") {
      const body = await readJson(req);
      if (!body.item) return sendJson(res, 400, { error: "item is required" });
      const details = await prepareSeries(body.item);
      return sendJson(res, 200, details);
    }

    if (req.method === "POST" && url.pathname === "/api/series/search") {
      const body = await readJson(req);
      const result = await searchSeriesSelection(body);
      return sendJson(res, 202, result);
    }

    if (req.method === "GET" && url.pathname === "/api/series/releases") {
      const episodeId = Number(url.searchParams.get("episodeId"));
      if (!episodeId) return sendJson(res, 400, { error: "episodeId is required" });
      const releases = await getEpisodeReleases(episodeId);
      return sendJson(res, 200, { releases, limit: 5 });
    }

    if (req.method === "POST" && url.pathname === "/api/series/grab") {
      const body = await readJson(req);
      const result = await grabRelease(body.selectionId, "sonarr");
      return sendJson(res, 202, result);
    }

    if (req.method === "POST" && url.pathname === "/api/download") {
      const body = await readJson(req);
      if (!body.downloadUrl && !body.magnetUrl) {
        return sendJson(res, 400, { error: "downloadUrl or magnetUrl is required" });
      }

      await addTorrent(body.magnetUrl || body.downloadUrl);
      return sendJson(res, 202, { ok: true, category: config.qbittorrentCategory, savePath: config.moviesDownloadPath });
    }

    if (req.method === "GET" && url.pathname === "/api/downloads") {
      const downloads = await getDownloads();
      return sendJson(res, 200, { downloads });
    }

    if (req.method === "GET" && url.pathname === "/api/activity") {
      const activity = await getActivity();
      return sendJson(res, 200, { activity });
    }

    if (req.method === "POST" && url.pathname === "/api/activity/control") {
      const body = await readJson(req);
      const result = await controlDownload(body.hashes || body.hash, body.action);
      return sendJson(res, 200, result);
    }

    if (req.method === "POST" && url.pathname === "/api/series/episode-file/delete") {
      const body = await readJson(req);
      const episodeFileId = Number(body.episodeFileId);
      if (!Number.isInteger(episodeFileId) || episodeFileId <= 0) {
        return sendJson(res, 400, { error: "episodeFileId is required" });
      }
      await deleteEpisodeFile(episodeFileId);
      return sendJson(res, 200, { ok: true, message: "Completed episode deleted from the Plex library." });
    }

    if (req.method === "POST" && url.pathname === "/api/setup/release-rules") {
      const result = await configureServarrReleaseRules();
      return sendJson(res, 200, result);
    }

    if (req.method === "GET" && url.pathname === "/api/setup/status") {
      const status = await getSetupStatus();
      return sendJson(res, 200, status);
    }

    return sendJson(res, 404, { error: "Not found" });
  } catch (error) {
    console.error(error);
    return sendJson(res, error.statusCode || 500, { error: error.publicMessage || "Server error" });
  }
});

server.listen(config.port, "0.0.0.0", async () => {
  console.log(`plex-flow-api listening on ${config.port}`);
  await retryStartupTask("qBittorrent configuration", configureQbittorrent);
  if (config.applyReleaseRulesOnStartup) {
    await retryStartupTask("release rule configuration", configureServarrReleaseRules);
  }
});

async function searchProwlarr(query) {
  requireProwlarrKey();

  const url = new URL(`${config.prowlarrUrl}/api/v1/search`);
  url.searchParams.set("query", query);
  url.searchParams.set("type", "search");
  url.searchParams.set("categories", "2000");

  const response = await fetchWithTimeout(url, {
    headers: { "X-Api-Key": config.prowlarrApiKey }
  });

  if (!response.ok) throw publicError(response.status, "Prowlarr search failed");
  const items = await response.json();

  return items
    .filter((item) => item.downloadUrl || item.magnetUrl)
    .map((item) => ({
      id: stableId(item.guid || item.downloadUrl || item.magnetUrl || item.title),
      title: item.title || "Untitled result",
      indexer: item.indexer || "Unknown",
      seeders: item.seeders ?? 0,
      leechers: item.leechers ?? 0,
      size: item.size ?? 0,
      publishDate: item.publishDate || null,
      infoUrl: item.infoUrl || null,
      downloadUrl: item.downloadUrl || null,
      magnetUrl: item.magnetUrl || null
    }))
    .sort((a, b) => Number(b.seeders) - Number(a.seeders));
}

async function searchRadarr(query) {
  requireServarrKey(config.radarrApiKey, "RADARR_API_KEY");
  const items = await cached(`movie-lookup:${query.toLowerCase()}`, 1000 * 60 * 5, () => servarrRequest(config.radarrUrl, config.radarrApiKey, "/api/v3/movie/lookup", {
    query: { term: query }
  }));
  return limitTitleResults(items, normalizeMovie);
}

async function searchSonarr(query) {
  requireServarrKey(config.sonarrApiKey, "SONARR_API_KEY");
  const items = await cached(`series-lookup:${query.toLowerCase()}`, 1000 * 60 * 5, () => servarrRequest(config.sonarrUrl, config.sonarrApiKey, "/api/v3/series/lookup", {
    query: { term: query }
  }));
  return limitTitleResults(items, normalizeSeries);
}

async function addMovie(item) {
  requireServarrKey(config.radarrApiKey, "RADARR_API_KEY");
  if (!item.tmdbId) throw publicError(400, "Selected movie is missing tmdbId");

  const existing = await findExistingMovie(item.tmdbId);
  if (existing) {
    const activeQueueItem = await findActiveQueueItem(config.radarrUrl, config.radarrApiKey, { movieId: existing.id });
    if (activeQueueItem) {
      return {
        ok: true,
        type: "movie",
        status: "downloading",
        title: existing.title || item.title,
        message: "Movie already has an active Radarr download, so Plex Flow did not start another search."
      };
    }

    const command = await triggerMovieSearch(existing.id);
    return completeSearchRequest(config.radarrUrl, config.radarrApiKey, command, { movieId: existing.id }, "movie", existing.title || item.title);
  }

  const movie = await createRadarrMovie(item, false);
  const command = await triggerMovieSearch(movie.id);
  return completeSearchRequest(config.radarrUrl, config.radarrApiKey, command, { movieId: movie.id }, "movie", movie.title || item.title);
}

async function prepareMovie(item) {
  requireServarrKey(config.radarrApiKey, "RADARR_API_KEY");
  if (!item.tmdbId) throw publicError(400, "Selected movie is missing tmdbId");
  let movie = await findExistingMovie(item.tmdbId);
  if (!movie) movie = await createRadarrMovie(item, false);
  return { id: movie.id, tmdbId: movie.tmdbId, title: movie.title, hasFile: Boolean(movie.hasFile) };
}

async function createRadarrMovie(item, searchForMovie) {
  const profile = await getQualityProfile(config.radarrUrl, config.radarrApiKey, config.radarrQualityProfile);
  if (!profile) throw publicError(500, "Radarr has no quality profiles configured");
  await ensureRootFolder(config.radarrUrl, config.radarrApiKey, config.moviesPath);

  return servarrRequest(config.radarrUrl, config.radarrApiKey, "/api/v3/movie", {
    method: "POST",
    body: {
      title: item.title,
      qualityProfileId: profile.id,
      titleSlug: item.titleSlug,
      images: item.images || [],
      tmdbId: item.tmdbId,
      year: item.year,
      rootFolderPath: config.moviesPath,
      monitored: true,
      minimumAvailability: "released",
      addOptions: { searchForMovie }
    }
  });
}

async function addSeries(item) {
  requireServarrKey(config.sonarrApiKey, "SONARR_API_KEY");
  if (!item.tvdbId) throw publicError(400, "Selected series is missing tvdbId");

  const existing = await findExistingSeries(item.tvdbId);
  if (existing) {
    const configuredSeries = await ensureSeriesQualityProfile(existing.id);
    const activeQueueItem = await findActiveQueueItem(config.sonarrUrl, config.sonarrApiKey, { seriesId: configuredSeries.id });
    if (activeQueueItem) {
      return {
        ok: true,
        type: "series",
        status: "downloading",
        title: configuredSeries.title || item.title,
        message: "Series already has an active Sonarr download, so Plex Flow did not start another search."
      };
    }

    const command = await triggerSeriesSearch(configuredSeries.id);
    return completeSearchRequest(config.sonarrUrl, config.sonarrApiKey, command, { seriesId: configuredSeries.id }, "series", configuredSeries.title || item.title);
  }

  const series = await createSonarrSeries(item, false);
  await pollForEpisodes(() => servarrRequest(config.sonarrUrl, config.sonarrApiKey, "/api/v3/episode", {
    query: { seriesId: series.id }
  }), { attempts: 6, delayMs: 1000 });
  const command = await triggerSeriesSearch(series.id);
  return completeSearchRequest(config.sonarrUrl, config.sonarrApiKey, command, { seriesId: series.id }, "series", series.title || item.title);
}

async function prepareSeries(item) {
  requireServarrKey(config.sonarrApiKey, "SONARR_API_KEY");
  if (!item.tvdbId) throw publicError(400, "Selected series is missing tvdbId");

  let series = await findExistingSeries(item.tvdbId);
  if (!series) series = await createSonarrSeries(item, false);

  const episodes = await pollForEpisodes(() => servarrRequest(config.sonarrUrl, config.sonarrApiKey, "/api/v3/episode", {
    query: { seriesId: series.id, includeEpisodeFile: "true" }
  }));
  const [queue, history] = await Promise.all([
    getSonarrQueue(),
    servarrRequest(config.sonarrUrl, config.sonarrApiKey, "/api/v3/history", {
      query: { page: "1", pageSize: "100", sortKey: "date", sortDirection: "descending", includeEpisode: "true" }
    })
  ]);
  const recentGrabbedEpisodeIds = [
    ...recentEpisodeGrabs(Array.isArray(history) ? history : history.records || []),
    ...activeSeasonJobEpisodeIds(series.id)
  ];

  return {
    id: series.id,
    tvdbId: series.tvdbId,
    title: series.title,
    syncing: episodes.length === 0,
    seasons: groupSeriesSeasons(series, episodes, queue, recentGrabbedEpisodeIds)
  };
}

async function createSonarrSeries(item, searchForMissingEpisodes) {
  const profile = await getQualityProfile(config.sonarrUrl, config.sonarrApiKey, config.sonarrQualityProfile);
  if (!profile) throw publicError(500, "Sonarr has no quality profiles configured");
  await ensureRootFolder(config.sonarrUrl, config.sonarrApiKey, config.tvPath);

  const seasons = (item.seasons || []).map((season) => ({
    ...season,
    monitored: season.seasonNumber !== 0
  }));

  return servarrRequest(config.sonarrUrl, config.sonarrApiKey, "/api/v3/series", {
    method: "POST",
    body: {
      title: item.title,
      qualityProfileId: profile.id,
      titleSlug: item.titleSlug,
      images: item.images || [],
      tvdbId: item.tvdbId,
      year: item.year,
      rootFolderPath: config.tvPath,
      seriesType: item.seriesType || "standard",
      seasonFolder: true,
      monitored: true,
      seasons,
      addOptions: { searchForMissingEpisodes }
    }
  });
}

async function searchSeriesSelection(body) {
  requireServarrKey(config.sonarrApiKey, "SONARR_API_KEY");
  const seriesId = Number(body.seriesId);
  if (!seriesId) throw publicError(400, "seriesId is required");
  await ensureSeriesQualityProfile(seriesId);

  if (body.episodeId) {
    const episodeId = Number(body.episodeId);
    const state = await getSeriesRequestState(seriesId);
    const episode = state.episodes.find((item) => Number(item.id) === episodeId);
    if (!episode) throw publicError(404, "Episode was not found in Sonarr");
    if (episode.hasFile) return duplicateSeriesResult("downloaded", "Episode is already downloaded.");
    if (!episode.monitored) return duplicateSeriesResult("unavailable", "Episode is not monitored in Sonarr.");
    if (episode.airDateUtc && new Date(episode.airDateUtc).getTime() > Date.now()) return duplicateSeriesResult("unavailable", "Episode has not aired yet.");
    if (isEpisodeInActiveSeasonJob(seriesId, episodeId)) return duplicateSeriesResult("searching", "This episode is already covered by the running season search.");
    const queued = state.queue.find((record) => Number(record.episodeId || record.episode?.id) === episodeId);
    if (queued) return duplicateSeriesResult(queueNeedsAttention(queued) ? "needs_attention" : "downloading", queueNeedsAttention(queued) ? "Episode download needs attention in Activity." : "Episode is already downloading.");
    if (state.recentGrabbedEpisodeIds.includes(episodeId)) return duplicateSeriesResult("searching", "Episode was just sent to Sonarr and is waiting to appear in Activity.");
    return withSeriesSearchLock(`episode:${episodeId}`, async () => {
      const command = await runFirstSuccessfulCommand(config.sonarrUrl, config.sonarrApiKey, [
        { name: "EpisodeSearch", episodeIds: [episodeId] }
      ]);
      return completeSearchRequest(config.sonarrUrl, config.sonarrApiKey, command, { episodeId }, "series", "Episode");
    });
  }

  if (body.seasonNumber === undefined || body.seasonNumber === null) {
    throw publicError(400, "seasonNumber or episodeId is required");
  }
  const seasonNumber = Number(body.seasonNumber);
  const existingJob = activeSeasonSearchJob(seriesId, seasonNumber);
  if (existingJob) return duplicateSeriesResult("searching", "Season search and missing-episode checks are already running.");
  const state = await getSeriesRequestState(seriesId);
  const airedMissing = state.episodes.filter((episode) => Number(episode.seasonNumber) === seasonNumber)
    .filter((episode) => episode.monitored && !episode.hasFile)
    .filter((episode) => !episode.airDateUtc || new Date(episode.airDateUtc).getTime() <= Date.now());
  if (!airedMissing.length) return duplicateSeriesResult("downloaded", "Season is already downloaded.");
  const missingIds = new Set(airedMissing.map((episode) => Number(episode.id)));
  const queuedIds = new Set(state.queue.map((record) => Number(record.episodeId || record.episode?.id)).filter(Boolean));
  const coveredIds = new Set([...queuedIds, ...state.recentGrabbedEpisodeIds]);
  const uncovered = airedMissing.filter((episode) => !coveredIds.has(Number(episode.id)));
  if (!uncovered.length) {
    const attention = state.queue.some((record) => missingIds.has(Number(record.episodeId || record.episode?.id)) && queueNeedsAttention(record));
    return duplicateSeriesResult(attention ? "needs_attention" : "downloading", attention ? "Season download needs attention in Activity." : "All missing episodes in this season are already downloading.");
  }
  startSeasonSearchJob(seriesId, seasonNumber, uncovered.map((episode) => Number(episode.id)));
  return duplicateSeriesResult("searching", "Season search started. Missing episodes will be checked automatically in the background.");
}

function startSeasonSearchJob(seriesId, seasonNumber, episodeIds) {
  const key = seasonJobKey(seriesId, seasonNumber);
  const job = { key, seriesId, seasonNumber, episodeIds, status: "running", startedAt: Date.now() };
  seasonSearchJobs.set(key, job);
  runSeasonSearchJob(job).catch((error) => {
    job.status = "failed";
    job.message = error.publicMessage || error.message;
    console.error(`Season fallback failed for ${key}:`, error);
  }).finally(() => {
    setTimeout(() => {
      if (seasonSearchJobs.get(key) === job) seasonSearchJobs.delete(key);
    }, 1000 * 60 * 5);
  });
}

async function runSeasonSearchJob(job) {
  const seasonCommand = await runFirstSuccessfulCommand(config.sonarrUrl, config.sonarrApiKey, [
    { name: "SeasonSearch", seriesId: job.seriesId, seasonNumber: job.seasonNumber }
  ]);
  try {
    await waitForCommandTerminal(seasonCommand?.id, 90);
  } catch (error) {
    console.warn(`Could not poll native season search ${job.key}: ${error.publicMessage || error.message}`);
  }
  await delay(10000);

  let state = await getSeriesRequestState(job.seriesId);
  let uncovered = findUncoveredAiredEpisodes(state.episodes, state.queue, state.recentGrabbedEpisodeIds, job.seasonNumber);
  job.episodeIds = uncovered.map((episode) => Number(episode.id));

  for (let index = 0; index < uncovered.length; index += 2) {
    state = await getSeriesRequestState(job.seriesId);
    const stillUncovered = new Set(findUncoveredAiredEpisodes(
      state.episodes,
      state.queue,
      state.recentGrabbedEpisodeIds,
      job.seasonNumber
    ).map((episode) => Number(episode.id)));
    const batch = uncovered.slice(index, index + 2).filter((episode) => stillUncovered.has(Number(episode.id)));
    const commands = await Promise.allSettled(batch.map((episode) => runFirstSuccessfulCommand(
      config.sonarrUrl,
      config.sonarrApiKey,
      [{ name: "EpisodeSearch", episodeIds: [Number(episode.id)] }]
    )));
    await Promise.allSettled(commands.filter((result) => result.status === "fulfilled")
      .map((result) => waitForCommandTerminal(result.value?.id, 60)));
    if (index + 2 < uncovered.length) await delay(3000);
  }

  job.status = "complete";
  job.episodeIds = [];
}

async function waitForCommandTerminal(commandId, maxSeconds) {
  if (!commandId) return "unknown";
  for (let attempt = 0; attempt < maxSeconds; attempt += 1) {
    const command = await servarrRequest(config.sonarrUrl, config.sonarrApiKey, `/api/v3/command/${commandId}`);
    const status = String(command.status || command.state || "").toLowerCase();
    if (["completed", "failed", "aborted", "cancelled"].includes(status)) return status;
    await delay(1000);
  }
  return "timeout";
}

function seasonJobKey(seriesId, seasonNumber) {
  return `${seriesId}:${seasonNumber}`;
}

function activeSeasonSearchJob(seriesId, seasonNumber) {
  const job = seasonSearchJobs.get(seasonJobKey(seriesId, seasonNumber));
  return job?.status === "running" ? job : null;
}

function activeSeasonJobEpisodeIds(seriesId) {
  return [...seasonSearchJobs.values()]
    .filter((job) => job.status === "running" && Number(job.seriesId) === Number(seriesId))
    .flatMap((job) => job.episodeIds);
}

function isEpisodeInActiveSeasonJob(seriesId, episodeId) {
  return activeSeasonJobEpisodeIds(seriesId).includes(Number(episodeId));
}

async function getSeriesRequestState(seriesId) {
  const [episodes, queue, history] = await Promise.all([
    servarrRequest(config.sonarrUrl, config.sonarrApiKey, "/api/v3/episode", { query: { seriesId: String(seriesId), includeEpisodeFile: "true" } }),
    getSonarrQueue(),
    servarrRequest(config.sonarrUrl, config.sonarrApiKey, "/api/v3/history", {
      query: { page: "1", pageSize: "100", sortKey: "date", sortDirection: "descending", includeEpisode: "true" }
    })
  ]);
  return {
    episodes,
    queue: queue.filter((record) => Number(record.seriesId || record.series?.id) === Number(seriesId)),
    recentGrabbedEpisodeIds: recentEpisodeGrabs(Array.isArray(history) ? history : history.records || [])
  };
}

async function getSonarrQueue() {
  const queue = await servarrRequest(config.sonarrUrl, config.sonarrApiKey, "/api/v3/queue", {
    query: { page: "1", pageSize: "1000", includeUnknownMovieItems: "true", includeSeries: "true", includeEpisode: "true" }
  });
  return Array.isArray(queue) ? queue : queue.records || [];
}

function recentEpisodeGrabs(records, now = Date.now()) {
  return records.filter((record) => String(record.eventType || "").toLowerCase() === "grabbed")
    .filter((record) => now - new Date(record.date || 0).getTime() <= 30000)
    .map((record) => Number(record.episodeId || record.episode?.id)).filter(Boolean);
}

function queueNeedsAttention(record) {
  return record.status === "warning" || record.trackedDownloadStatus === "warning";
}

function duplicateSeriesResult(status, message) {
  return { ok: true, type: "series", status, message };
}

async function withSeriesSearchLock(key, operation) {
  if (seriesSearchLocks.has(key)) return duplicateSeriesResult("searching", "This search is already running.");
  seriesSearchLocks.set(key, Date.now());
  try {
    return await operation();
  } finally {
    seriesSearchLocks.delete(key);
  }
}

async function ensureSeriesQualityProfile(seriesId) {
  const [series, profile] = await Promise.all([
    servarrRequest(config.sonarrUrl, config.sonarrApiKey, `/api/v3/series/${seriesId}`),
    getQualityProfile(config.sonarrUrl, config.sonarrApiKey, config.sonarrQualityProfile)
  ]);
  if (!profile || Number(series.qualityProfileId) === Number(profile.id)) return series;
  return servarrRequest(config.sonarrUrl, config.sonarrApiKey, `/api/v3/series/${seriesId}`, {
    method: "PUT",
    body: { ...series, qualityProfileId: profile.id }
  });
}

async function getEpisodeReleases(episodeId) {
  requireServarrKey(config.sonarrApiKey, "SONARR_API_KEY");
  pruneReleaseSelections();
  const items = await cached(`episode-releases:${episodeId}`, 1000 * 90, () => servarrRequest(config.sonarrUrl, config.sonarrApiKey, "/api/v3/release", {
    query: { episodeId }
  }));

  return rankAndLimitReleases(items, 5).map((release, index) => {
    const selectionId = crypto.randomUUID();
    releaseSelections.set(selectionId, { release, service: "sonarr", episodeId, expiresAt: Date.now() + 1000 * 60 * 15 });
    return normalizeRelease(release, selectionId, index === 0 && !release.rejected && !(release.rejections || []).length);
  });
}

async function getMovieReleases(movieId) {
  requireServarrKey(config.radarrApiKey, "RADARR_API_KEY");
  pruneReleaseSelections();
  const items = await cached(`movie-releases:${movieId}`, 1000 * 90, () => servarrRequest(config.radarrUrl, config.radarrApiKey, "/api/v3/release", {
    query: { movieId }
  }));

  return rankAndLimitReleases(items, 5).map((release, index) => {
    const selectionId = crypto.randomUUID();
    releaseSelections.set(selectionId, { release, service: "radarr", expiresAt: Date.now() + 1000 * 60 * 15 });
    return normalizeRelease(release, selectionId, index === 0 && !release.rejected && !(release.rejections || []).length);
  });
}

async function grabRelease(selectionId, expectedService) {
  pruneReleaseSelections();
  const selection = releaseSelections.get(selectionId);
  if (!selection) throw publicError(410, "This release choice expired. Refresh the five release options and try again.");
  if (selection.service !== expectedService) throw publicError(400, "Release choice does not match this media type");
  if (selection.release.rejected) {
    const reason = (selection.release.rejections || []).map((item) => item.reason || item).filter(Boolean).join("; ");
    throw publicError(409, reason || `${expectedService === "radarr" ? "Radarr" : "Sonarr"} rejected this release`);
  }

  const baseUrl = expectedService === "radarr" ? config.radarrUrl : config.sonarrUrl;
  const apiKey = expectedService === "radarr" ? config.radarrApiKey : config.sonarrApiKey;
  requireServarrKey(apiKey, expectedService === "radarr" ? "RADARR_API_KEY" : "SONARR_API_KEY");
  if (expectedService === "sonarr" && selection.episodeId) {
    const episode = await servarrRequest(config.sonarrUrl, config.sonarrApiKey, `/api/v3/episode/${selection.episodeId}`);
    if (episode.hasFile) return duplicateSeriesResult("downloaded", "Episode is already downloaded.");
    if (!episode.monitored) return duplicateSeriesResult("unavailable", "Episode is not monitored in Sonarr.");
    if (episode.airDateUtc && new Date(episode.airDateUtc).getTime() > Date.now()) return duplicateSeriesResult("unavailable", "Episode has not aired yet.");
    if (isEpisodeInActiveSeasonJob(episode.seriesId, selection.episodeId)) return duplicateSeriesResult("searching", "This episode is already covered by the running season search.");
    const queue = await getSonarrQueue();
    const queued = queue.find((record) => Number(record.episodeId || record.episode?.id) === Number(selection.episodeId));
    if (queued) return duplicateSeriesResult(queueNeedsAttention(queued) ? "needs_attention" : "downloading", queueNeedsAttention(queued) ? "Episode download needs attention in Activity." : "Episode is already downloading.");
  }
  await servarrRequest(baseUrl, apiKey, "/api/v3/release", {
    method: "POST",
    body: selection.release
  });
  releaseSelections.delete(selectionId);
  return { ok: true, message: `Selected release sent to ${expectedService === "radarr" ? "Radarr" : "Sonarr"} and qBittorrent.` };
}

function pruneReleaseSelections() {
  const now = Date.now();
  for (const [id, selection] of releaseSelections) {
    if (selection.expiresAt <= now) releaseSelections.delete(id);
  }
}

async function findExistingMovie(tmdbId) {
  const movies = await servarrRequest(config.radarrUrl, config.radarrApiKey, "/api/v3/movie");
  return movies.find((movie) => Number(movie.tmdbId) === Number(tmdbId));
}

async function findExistingSeries(tvdbId) {
  const series = await servarrRequest(config.sonarrUrl, config.sonarrApiKey, "/api/v3/series");
  return series.find((item) => Number(item.tvdbId) === Number(tvdbId));
}

async function findActiveQueueItem(baseUrl, apiKey, ids) {
  const queue = await servarrRequest(baseUrl, apiKey, "/api/v3/queue", {
    query: { page: "1", pageSize: "250", includeUnknownMovieItems: "true", includeSeries: "true", includeMovie: "true" }
  });
  const records = Array.isArray(queue) ? queue : queue.records || [];
  return records.find((record) => matchesServarrRecord(record, ids));
}

async function triggerMovieSearch(movieId) {
  return runFirstSuccessfulCommand(config.radarrUrl, config.radarrApiKey, [
    { name: "MoviesSearch", movieIds: [movieId] },
    { name: "MovieSearch", movieId }
  ]);
}

async function triggerSeriesSearch(seriesId) {
  return runFirstSuccessfulCommand(config.sonarrUrl, config.sonarrApiKey, [
    { name: "SeriesSearch", seriesId },
    { name: "MissingEpisodeSearch", seriesId }
  ]);
}

async function completeSearchRequest(baseUrl, apiKey, command, ids, type, title) {
  const outcome = await waitForSearchOutcome(baseUrl, apiKey, command?.id, ids);
  if (outcome === "started") {
    return { ok: true, type, status: "started", title, message: "Download started." };
  }
  if (outcome === "not_found") {
    return {
      ok: false,
      type,
      status: "not_found",
      title,
      message: "Download not found. Try Choose release to inspect size, seeder, and quality rejections."
    };
  }
  return { ok: true, type, status: "searching", title, message: "Search is still running in Radarr/Sonarr. Check Activity shortly." };
}

async function waitForSearchOutcome(baseUrl, apiKey, commandId, ids) {
  const startedAt = Date.now();
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (await hasSearchProducedDownload(baseUrl, apiKey, ids, startedAt)) return "started";
    if (commandId) {
      const command = await servarrRequest(baseUrl, apiKey, `/api/v3/command/${commandId}`);
      const status = String(command.status || command.state || "").toLowerCase();
      if (["failed", "aborted", "cancelled"].includes(status)) return "not_found";
      if (status === "completed") {
        for (let graceAttempt = 0; graceAttempt < 6; graceAttempt += 1) {
          if (await hasSearchProducedDownload(baseUrl, apiKey, ids, startedAt)) return "started";
          await delay(1000);
        }
        return "not_found";
      }
    }
    await delay(2000);
  }
  return "searching";
}

async function hasSearchProducedDownload(baseUrl, apiKey, ids, startedAt) {
  if (await findActiveQueueItem(baseUrl, apiKey, ids)) return true;
  const history = await servarrRequest(baseUrl, apiKey, "/api/v3/history", {
    query: { page: "1", pageSize: "100", sortKey: "date", sortDirection: "descending" }
  });
  const records = Array.isArray(history) ? history : history.records || [];
  return records.some((record) => {
    const eventType = String(record.eventType || "").toLowerCase();
    const eventTime = new Date(record.date || 0).getTime();
    return eventTime >= startedAt - 5000
      && (eventType.includes("grabbed") || eventType.includes("import"))
      && matchesServarrRecord(record, ids);
  });
}

async function runFirstSuccessfulCommand(baseUrl, apiKey, commands) {
  const errors = [];
  for (const command of commands) {
    try {
      return await servarrRequest(baseUrl, apiKey, "/api/v3/command", {
        method: "POST",
        body: command
      });
    } catch (error) {
      errors.push(error.publicMessage || error.message);
    }
  }
  throw publicError(502, errors[0] || `${serviceName(baseUrl)} search command failed`);
}

async function getQualityProfile(baseUrl, apiKey, preferredName) {
  const profiles = await servarrRequest(baseUrl, apiKey, "/api/v3/qualityprofile");
  return chooseQualityProfile(profiles, preferredName);
}

async function ensureRootFolder(baseUrl, apiKey, path) {
  const folders = await servarrRequest(baseUrl, apiKey, "/api/v3/rootfolder");
  const exists = folders.some((folder) => folder.path === path);
  if (exists) return;

  await servarrRequest(baseUrl, apiKey, "/api/v3/rootfolder", {
    method: "POST",
    body: { path }
  });
}

async function configureServarrReleaseRules() {
  const result = {};

  requireProwlarrKey();
  requireServarrKey(config.radarrApiKey, "RADARR_API_KEY");
  requireServarrKey(config.sonarrApiKey, "SONARR_API_KEY");

  result.prowlarr = await configureProwlarrAppProfiles();

  result.radarr = await configureServiceReleaseRules(config.radarrUrl, config.radarrApiKey, {
    service: "Radarr",
    caps: {
      "HDTV-1080p": { maxSize: 35, preferredSize: 28 },
      "WEBDL-1080p": { maxSize: 42, preferredSize: 34 },
      "WEBRip-1080p": { maxSize: 42, preferredSize: 34 },
      "Bluray-1080p": { maxSize: 55, preferredSize: 45 },
      "Remux-1080p": { maxSize: 60, preferredSize: 55 }
    }
  });
  result.sonarr = await configureServiceReleaseRules(config.sonarrUrl, config.sonarrApiKey, {
    service: "Sonarr",
    caps: {
      "HDTV-720p": { maxSize: 18, preferredSize: 14 },
      "WEBDL-720p": { maxSize: 22, preferredSize: 18 },
      "WEBRip-720p": { maxSize: 22, preferredSize: 18 },
      "Bluray-720p": { maxSize: 28, preferredSize: 22 },
      "HDTV-1080p": { maxSize: 22, preferredSize: 18 },
      "WEBDL-1080p": { maxSize: 30, preferredSize: 24 },
      "WEBRip-1080p": { maxSize: 30, preferredSize: 24 },
      "Bluray-1080p": { maxSize: 38, preferredSize: 32 },
      "Bluray-1080p Remux": { maxSize: 45, preferredSize: 40 }
    }
  });

  return {
    ok: true,
    minimumSeeders: config.minimumSeeders,
    ...result
  };
}

async function configureProwlarrAppProfiles() {
  const profiles = await prowlarrRequest("/api/v1/appprofile");
  const updatedProfiles = [];

  for (const profile of profiles) {
    const desired = {
      ...profile,
      minimumSeeders: config.minimumSeeders
    };
    const changed = profile.minimumSeeders !== desired.minimumSeeders;
    if (!changed) continue;

    await prowlarrRequest(`/api/v1/appprofile/${profile.id}`, { method: "PUT", body: desired });
    updatedProfiles.push(profile.name);
  }

  return { updatedProfiles, minimumSeeders: config.minimumSeeders };
}

async function getSetupStatus() {
  requireProwlarrKey();
  requireServarrKey(config.radarrApiKey, "RADARR_API_KEY");
  requireServarrKey(config.sonarrApiKey, "SONARR_API_KEY");
  await ensureQbitSession();
  const [prowlarrStatus, radarrStatus, sonarrStatus, indexers, health, profiles, categoriesResponse, preferencesResponse] = await Promise.all([
    prowlarrRequest("/api/v1/system/status"),
    servarrRequest(config.radarrUrl, config.radarrApiKey, "/api/v3/system/status"),
    servarrRequest(config.sonarrUrl, config.sonarrApiKey, "/api/v3/system/status"),
    prowlarrRequest("/api/v1/indexer"),
    prowlarrRequest("/api/v1/health"),
    prowlarrRequest("/api/v1/appprofile"),
    qbitRequest("/api/v2/torrents/categories"),
    qbitRequest("/api/v2/app/preferences")
  ]);
  const categories = await categoriesResponse.json();
  const preferences = await preferencesResponse.json();
  const warnings = health.map((item) => item.message).filter(Boolean);
  return {
    services: [
      { name: "Plex Flow API", ok: true, version: "local" },
      { name: "Prowlarr", ok: true, version: prowlarrStatus.version },
      { name: "Radarr", ok: true, version: radarrStatus.version },
      { name: "Sonarr", ok: true, version: sonarrStatus.version },
      { name: "qBittorrent", ok: true, version: "connected" }
    ],
    indexers: indexers.map((indexer) => ({
      name: indexer.name,
      enabled: Boolean(indexer.enable),
      healthy: !warnings.some((warning) => warning.toLowerCase().includes(indexer.name.toLowerCase()))
    })),
    warnings,
    policy: profiles.map((profile) => ({
      name: profile.name,
      minimumSeeders: profile.minimumSeeders,
      seedRatio: preferences.max_ratio_enabled ? preferences.max_ratio : null,
      seedTime: preferences.max_seeding_time_enabled ? preferences.max_seeding_time : null
    })),
    paths: {
      incomplete: config.incompletePath,
      movieDownloads: categories[config.qbittorrentCategory]?.savePath || config.moviesDownloadPath,
      seriesDownloads: categories[config.qbittorrentTvCategory]?.savePath || config.tvDownloadPath,
      movieLibrary: config.moviesPath,
      seriesLibrary: config.tvPath
    }
  };
}

async function configureServiceReleaseRules(baseUrl, apiKey, options) {
  const qualityDefinitions = await servarrRequest(baseUrl, apiKey, "/api/v3/qualitydefinition");
  const updatedQualities = [];

  for (const definition of qualityDefinitions) {
    const cap = options.caps[definition.title] || options.caps[definition.quality?.name];
    if (!cap) continue;

    await servarrRequest(baseUrl, apiKey, `/api/v3/qualitydefinition/${definition.id}`, {
      method: "PUT",
      body: {
        ...definition,
        minSize: definition.minSize ?? 0,
        maxSize: cap.maxSize,
        preferredSize: cap.preferredSize
      }
    });
    updatedQualities.push(definition.title);
  }

  const indexers = await servarrRequest(baseUrl, apiKey, "/api/v3/indexer");
  const updatedIndexers = [];
  for (const indexer of indexers.filter((item) => item.protocol === "torrent")) {
    const changed = setIndexerField(indexer, "minimumSeeders", config.minimumSeeders);
    if (!changed) continue;

    await servarrRequest(baseUrl, apiKey, `/api/v3/indexer/${indexer.id}`, {
      method: "PUT",
      body: indexer
    });
    updatedIndexers.push(indexer.name);
  }

  return {
    service: options.service,
    updatedQualities,
    updatedIndexers
  };
}

function setIndexerField(indexer, name, value) {
  const field = (indexer.fields || []).find((item) => item.name === name);
  if (!field || field.value === value) return false;
  field.value = value;
  return true;
}

async function servarrRequest(baseUrl, apiKey, path, options = {}) {
  const url = new URL(`${baseUrl}${path}`);
  for (const [key, value] of Object.entries(options.query || {})) {
    url.searchParams.set(key, value);
  }

  const headers = { "X-Api-Key": apiKey };
  let body;
  if (options.body) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(options.body);
  }

  const response = await fetchWithTimeout(url, { method: options.method || "GET", headers, body }, options.timeoutMs || 30000);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = Array.isArray(data) ? data.map((item) => item.errorMessage).filter(Boolean).join("; ") : data.message;
    throw publicError(response.status, message || `${serviceName(baseUrl)} request failed`);
  }
  return data;
}

function prowlarrRequest(path, options = {}) {
  return servarrRequest(config.prowlarrUrl, config.prowlarrApiKey, path, options);
}

async function configureQbittorrent() {
  await ensureQbitSession();
  await qbitRequest("/api/v2/app/setPreferences", {
    method: "POST",
    form: {
      json: JSON.stringify({
        temp_path_enabled: true,
        temp_path: config.incompletePath,
        save_path: config.moviesDownloadPath,
        max_ratio_enabled: true,
        max_ratio: 1,
        max_seeding_time_enabled: true,
        max_seeding_time: 1440,
        max_ratio_act: 0
      })
    }
  });

  await ensureQbitCategory(config.qbittorrentCategory, config.moviesDownloadPath);
  await ensureQbitCategory(config.qbittorrentTvCategory, config.tvDownloadPath);
}

async function ensureQbitCategory(category, savePath) {
  await qbitRequest("/api/v2/torrents/createCategory", {
    method: "POST",
    form: {
      category,
      savePath
    },
    tolerateConflict: true
  });

  await qbitRequest("/api/v2/torrents/editCategory", {
    method: "POST",
    form: {
      category,
      savePath
    }
  });
}

async function addTorrent(url) {
  await configureQbittorrent();
  if (isMagnetUrl(url)) return addTorrentUrl(url);

  const parsed = parseUrl(url);
  if (parsed && ["http:", "https:"].includes(parsed.protocol)) return addTorrentFile(url);

  return addTorrentUrl(url);
}

async function addTorrentFile(downloadUrl) {
  const response = await fetchWithTimeout(downloadUrl, {
    redirect: "manual",
    headers: config.prowlarrApiKey ? { "X-Api-Key": config.prowlarrApiKey } : {}
  });

  if ([301, 302, 303, 307, 308].includes(response.status)) {
    const location = response.headers.get("location");
    if (location && isMagnetUrl(location)) return addTorrentUrl(location);
    if (location) return addTorrentFile(new URL(location, downloadUrl).toString());
  }

  if (!response.ok) throw publicError(502, "Could not fetch torrent file from Prowlarr");

  const bytes = await response.arrayBuffer();
  const form = new FormData();
  form.set("torrents", new Blob([bytes], { type: "application/x-bittorrent" }), "movie.torrent");
  form.set("category", config.qbittorrentCategory);
  form.set("savepath", config.moviesDownloadPath);

  await qbitRequest("/api/v2/torrents/add", {
    method: "POST",
    body: form
  });
}

async function addTorrentUrl(url) {
  await qbitRequest("/api/v2/torrents/add", {
    method: "POST",
    form: {
      urls: url,
      category: config.qbittorrentCategory,
      savepath: config.moviesDownloadPath
    }
  });
}

async function getDownloads() {
  await ensureQbitSession();
  const response = await qbitRequest("/api/v2/torrents/info", {
    query: {}
  });
  const torrents = await response.json();

  return torrents.map((torrent) => ({
    hash: torrent.hash || "",
    name: torrent.name,
    state: torrent.state,
    progress: torrent.progress,
    percent: Math.round((torrent.progress || 0) * 1000) / 10,
    size: torrent.size,
    downloaded: torrent.downloaded,
    dlspeed: torrent.dlspeed,
    eta: torrent.eta,
    savePath: torrent.save_path,
    category: torrent.category
  }));
}

async function controlDownload(hashInput, action) {
  const hashes = (Array.isArray(hashInput) ? hashInput : [hashInput])
    .map((hash) => String(hash || "").trim().toLowerCase())
    .filter(Boolean);
  if (!hashes.length || hashes.length > 100 || hashes.some((hash) => !isTorrentHash(hash))) {
    throw publicError(400, "One or more valid torrent hashes are required");
  }
  if (!["pause", "resume", "remove"].includes(action)) throw publicError(400, "action must be pause, resume, or remove");

  if (action === "remove") {
    for (const hash of hashes) await removeServarrQueueItem(hash);
    await qbitRequest("/api/v2/torrents/delete", {
      method: "POST",
      form: { hashes: hashes.join("|"), deleteFiles: "true" }
    });
    return { ok: true, action, message: hashes.length === 1 ? "Download removed." : `${hashes.length} downloads removed.` };
  }

  const endpoint = action === "pause" ? "stop" : "start";
  await qbitRequest(`/api/v2/torrents/${endpoint}`, {
    method: "POST",
    form: { hashes: hashes.join("|") }
  });
  return {
    ok: true,
    action,
    message: hashes.length === 1
      ? action === "pause" ? "Download paused." : "Download resumed."
      : `${hashes.length} downloads ${action === "pause" ? "paused" : "resumed"}.`
  };
}

async function removeServarrQueueItem(hash) {
  for (const [baseUrl, apiKey] of [[config.radarrUrl, config.radarrApiKey], [config.sonarrUrl, config.sonarrApiKey]]) {
    const queue = await servarrRequest(baseUrl, apiKey, "/api/v3/queue", {
      query: { page: "1", pageSize: "250", includeUnknownMovieItems: "true", includeSeries: "true", includeMovie: "true" }
    });
    const records = Array.isArray(queue) ? queue : queue.records || [];
    const match = records.find((record) => String(record.downloadId || "").toLowerCase() === hash);
    if (!match) continue;
    await servarrRequest(baseUrl, apiKey, `/api/v3/queue/${match.id}`, {
      method: "DELETE",
      query: { removeFromClient: "true", blocklist: "false", skipRedownload: "true" }
    });
    return;
  }
}

async function getActivity() {
  requireServarrKey(config.radarrApiKey, "RADARR_API_KEY");
  requireServarrKey(config.sonarrApiKey, "SONARR_API_KEY");
  const [downloads, radarr, sonarr] = await Promise.all([
    getDownloads(),
    getServarrActivity(config.radarrUrl, config.radarrApiKey, "movie"),
    getServarrActivity(config.sonarrUrl, config.sonarrApiKey, "series"),
    ensureDownloadHistoryIndex()
  ]);

  const downloadsById = new Map(downloads.filter((item) => item.hash).map((item) => [item.hash.toLowerCase(), item]));
  const allHistory = [...radarr.history, ...sonarr.history];
  const importedIds = new Set([
    ...allHistory.filter((item) => item.phase === "ready" && item.downloadId).map((item) => item.downloadId.toLowerCase()),
    ...[...downloadHistoryIndex.entries()].filter(([, item]) => item.phase === "ready").map(([hash]) => hash)
  ]);
  const activeDownloadIds = new Set();
  const activeRows = [...radarr.queue, ...sonarr.queue].map((item) => {
    const download = item.downloadId ? downloadsById.get(item.downloadId.toLowerCase()) : null;
    if (item.downloadId) activeDownloadIds.add(item.downloadId.toLowerCase());
    return {
      ...item,
      hash: download?.hash || item.downloadId || "",
      controllable: Boolean(download),
      torrentState: download?.state || "",
      size: download?.size || item.size || 0,
      progress: download?.percent ?? item.progress,
      speed: download?.dlspeed || 0,
      eta: download?.eta ?? null,
      phase: item.hasWarning ? "attention" : (download?.percent ?? item.progress) >= 100 ? "importing" : "downloading"
    };
  });
  const unmatchedRows = downloads
    .filter((download) => !activeDownloadIds.has(download.hash.toLowerCase()))
    .map((download) => {
      const imported = importedIds.has(download.hash.toLowerCase());
      const stalledDownload = download.percent < 100 && download.state.toLowerCase().includes("stall");
      return enrichDownloadWithHistory({
      id: `qbit:${download.hash}`,
      hash: download.hash,
      downloadId: download.hash,
      controllable: true,
      torrentState: download.state,
      title: download.name,
      mediaType: download.category === config.qbittorrentTvCategory ? "series" : "movie",
      source: "qBittorrent",
      phase: imported ? "ready" : download.percent >= 100 ? "seeding" : stalledDownload ? "attention" : "downloading",
      status: imported ? "Imported · seeding" : download.state,
      progress: download.percent,
      size: download.size,
      speed: download.dlspeed,
      eta: download.eta,
      message: stalledDownload ? "Transfer is stalled." : ""
      }, downloadHistoryIndex);
    });
  const groupableUnmatched = unmatchedRows.filter((item) => item.mediaType === "series" && item.seriesId && item.seasonNumber !== null && item.seasonNumber !== undefined);
  const groupedActive = groupSeasonActivity(groupQueueItems([...activeRows, ...groupableUnmatched]));
  const active = await enrichSeasonActivity(addRecentSeasonGroups(groupedActive, sonarr.seasonHints));
  const unmatched = unmatchedRows.filter((item) => !groupableUnmatched.includes(item));

  const recent = allHistory
    .filter((item) => item.phase !== "ready")
    .filter((item) => !item.downloadId || !activeDownloadIds.has(item.downloadId.toLowerCase()))
    .filter((item) => !item.downloadId || !downloadsById.has(item.downloadId.toLowerCase()))
    .sort((a, b) => new Date(b.date) - new Date(a.date))
    .slice(0, 12);

  return [...active, ...unmatched, ...recent];
}

async function ensureDownloadHistoryIndex() {
  if (downloadHistoryRefreshPromise) return downloadHistoryRefreshPromise;
  if (Date.now() - downloadHistoryRefreshedAt < DOWNLOAD_HISTORY_REFRESH_MS) return;
  downloadHistoryRefreshPromise = refreshDownloadHistoryIndex(downloadHistoryIndex.size === 0 ? 1000 : 100)
    .catch((error) => {
      downloadHistoryRefreshedAt = Date.now();
      console.warn(`Sonarr history index refresh failed: ${error.publicMessage || error.message}`);
    })
    .finally(() => { downloadHistoryRefreshPromise = null; });
  return downloadHistoryRefreshPromise;
}

async function refreshDownloadHistoryIndex(pageSize) {
  const history = await servarrRequest(config.sonarrUrl, config.sonarrApiKey, "/api/v3/history", {
    query: { page: "1", pageSize: String(pageSize), sortKey: "date", sortDirection: "descending", includeSeries: "true", includeEpisode: "true" }
  });
  const records = Array.isArray(history) ? history : history.records || [];
  const now = Date.now();

  for (const record of [...records].reverse()) {
    const hash = String(record.downloadId || "").toLowerCase();
    const seriesId = Number(record.seriesId || record.series?.id || 0);
    const eventTime = new Date(record.date || 0).getTime();
    if (!hash || !seriesId || !record.episode || !eventTime || now - eventTime > DOWNLOAD_HISTORY_RETENTION_MS) continue;
    const existing = downloadHistoryIndex.get(hash);
    downloadHistoryIndex.delete(hash);
    downloadHistoryIndex.set(hash, {
      downloadId: hash,
      mediaType: "series",
      source: "Sonarr",
      seriesId,
      seriesTitle: record.series?.title || existing?.seriesTitle || "Series",
      seasonNumber: record.episode.seasonNumber,
      episodeNumber: record.episode.episodeNumber,
      episodeId: record.episodeId || record.episode.id || existing?.episodeId || null,
      displayTitle: `S${String(record.episode.seasonNumber).padStart(2, "0")}E${String(record.episode.episodeNumber).padStart(2, "0")} · ${record.episode.title || "Episode"}`,
      phase: historyPhase(record.eventType) || existing?.phase || "",
      seenAt: eventTime
    });
  }

  for (const [hash, item] of downloadHistoryIndex) {
    if (now - item.seenAt > DOWNLOAD_HISTORY_RETENTION_MS) downloadHistoryIndex.delete(hash);
  }
  while (downloadHistoryIndex.size > DOWNLOAD_HISTORY_MAX_ENTRIES) {
    downloadHistoryIndex.delete(downloadHistoryIndex.keys().next().value);
  }
  downloadHistoryRefreshedAt = now;
}

async function getServarrActivity(baseUrl, apiKey, mediaType) {
  const [queue, history] = await Promise.all([
    servarrRequest(baseUrl, apiKey, "/api/v3/queue", {
      query: { page: "1", pageSize: "100", includeUnknownMovieItems: "true", includeSeries: "true", includeEpisode: "true", includeMovie: "true" }
    }),
    servarrRequest(baseUrl, apiKey, "/api/v3/history", {
      query: { page: "1", pageSize: "50", sortKey: "date", sortDirection: "descending", includeSeries: "true", includeEpisode: "true" }
    })
  ]);

  const queueRecords = Array.isArray(queue) ? queue : queue.records || [];
  const historyRecords = Array.isArray(history) ? history : history.records || [];
  return {
    queue: queueRecords.map((record) => ({
      id: `${mediaType}:queue:${record.id}`,
      title: record.title || record.movie?.title || record.series?.title || "Untitled download",
      displayTitle: record.episode
        ? `S${String(record.episode.seasonNumber).padStart(2, "0")}E${String(record.episode.episodeNumber).padStart(2, "0")} · ${record.episode.title || "Episode"}`
        : record.title || record.movie?.title || record.series?.title || "Untitled download",
      mediaType,
      source: mediaType === "movie" ? "Radarr" : "Sonarr",
      downloadId: record.downloadId || "",
      seriesId: record.seriesId || record.series?.id || null,
      seriesTitle: record.series?.title || "",
      seasonNumber: record.episode?.seasonNumber ?? null,
      episodeNumber: record.episode?.episodeNumber ?? null,
      episodeId: record.episodeId || record.episode?.id || null,
      size: Number(record.size || 0),
      status: record.status || record.trackedDownloadState || "queued",
      progress: calculateProgress(record.size, record.sizeleft),
      hasWarning: record.status === "warning" || record.trackedDownloadStatus === "warning",
      message: flattenStatusMessages(record.statusMessages)
    })),
    history: uniqueRecentHistory(historyRecords, mediaType),
    seasonHints: mediaType === "series" ? recentSeasonHints(historyRecords) : []
  };
}

function recentSeasonHints(records) {
  const seen = new Set();
  const hints = [];
  for (const record of records) {
    const seriesId = Number(record.seriesId || record.series?.id || 0);
    const seasonNumber = Number(record.episode?.seasonNumber);
    if (!seriesId || !Number.isInteger(seasonNumber)) continue;
    const key = `${seriesId}:${seasonNumber}`;
    if (seen.has(key)) continue;
    seen.add(key);
    hints.push({ seriesId, seasonNumber, seriesTitle: record.series?.title || "Series" });
    if (hints.length >= 4) break;
  }
  return hints;
}

function addRecentSeasonGroups(items, hints) {
  const existing = new Set(items.filter((item) => item.type === "season").map((item) => `${item.seriesId}:${item.seasonNumber}`));
  const recent = hints
    .filter((hint) => !existing.has(`${hint.seriesId}:${hint.seasonNumber}`))
    .map((hint) => ({
      id: `series:${hint.seriesId}:season:${hint.seasonNumber}`,
      type: "season",
      title: `${hint.seriesTitle} · Season ${hint.seasonNumber}`,
      mediaType: "series",
      source: "Sonarr",
      seriesId: hint.seriesId,
      seasonNumber: hint.seasonNumber,
      phase: "ready",
      status: "Downloaded",
      progress: 100,
      size: 0,
      speed: 0,
      eta: 0,
      itemCount: 0,
      controllable: false,
      hashes: [],
      torrentState: "",
      children: []
    }));
  return [...items, ...recent];
}

function uniqueRecentHistory(records, mediaType) {
  const seen = new Set();
  const result = [];
  for (const record of records) {
    const phase = historyPhase(record.eventType);
    if (!phase) continue;
    const key = `${record.downloadId || record.sourceTitle}:${phase}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({
      id: `${mediaType}:history:${record.id}`,
      title: record.sourceTitle || record.movie?.title || record.series?.title || "Untitled download",
      mediaType,
      source: mediaType === "movie" ? "Radarr" : "Sonarr",
      downloadId: record.downloadId || "",
      seriesId: record.seriesId || record.series?.id || null,
      seriesTitle: record.series?.title || "",
      seasonNumber: record.episode?.seasonNumber ?? null,
      episodeNumber: record.episode?.episodeNumber ?? null,
      episodeId: record.episodeId || record.episode?.id || null,
      displayTitle: record.episode
        ? `S${String(record.episode.seasonNumber).padStart(2, "0")}E${String(record.episode.episodeNumber).padStart(2, "0")} · ${record.episode.title || "Episode"}`
        : record.sourceTitle || record.movie?.title || record.series?.title || "Untitled download",
      phase,
      status: record.eventType,
      progress: phase === "ready" ? 100 : 0,
      speed: 0,
      eta: null,
      date: record.date,
      message: record.data?.message || record.data?.reason || ""
    });
    if (result.length >= 8) break;
  }
  return result;
}

async function enrichSeasonActivity(items) {
  const seasonGroups = items.filter((item) => item.type === "season");
  const seriesIds = [...new Set(seasonGroups.map((item) => item.seriesId).filter(Boolean))];
  const episodeSets = await Promise.all(seriesIds.map(async (seriesId) => ({
    seriesId,
    episodes: await servarrRequest(config.sonarrUrl, config.sonarrApiKey, "/api/v3/episode", {
      query: { seriesId: String(seriesId), includeEpisodeFile: "true" }
    })
  })));
  const episodesBySeries = new Map(episodeSets.map((entry) => [entry.seriesId, entry.episodes || []]));
  return filterEmptySeasonActivity(items.map((item) => item.type === "season"
    ? mergeSeasonEpisodeActivity(item, episodesBySeries.get(item.seriesId) || [])
    : item));
}

async function deleteEpisodeFile(episodeFileId) {
  requireServarrKey(config.sonarrApiKey, "SONARR_API_KEY");
  await servarrRequest(config.sonarrUrl, config.sonarrApiKey, `/api/v3/episodefile/${episodeFileId}`, {
    method: "DELETE"
  });
}

function flattenStatusMessages(messages = []) {
  return messages.flatMap((message) => message.messages || []).join(" ");
}

async function ensureQbitSession() {
  if (qbitCookie) return;

  const response = await fetchWithTimeout(`${config.qbittorrentUrl}/api/v2/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      username: config.qbittorrentUser,
      password: config.qbittorrentPass
    })
  });

  if (!response.ok) throw publicError(502, "qBittorrent login failed");
  const text = await response.text();
  if (response.status !== 204 && text.trim() !== "Ok.") throw publicError(502, "qBittorrent rejected credentials");

  qbitCookie = response.headers.get("set-cookie")?.split(";")[0] || "";
}

async function qbitRequest(path, options = {}) {
  await ensureQbitSession();

  const url = new URL(`${config.qbittorrentUrl}${path}`);
  for (const [key, value] of Object.entries(options.query || {})) {
    url.searchParams.set(key, value);
  }

  const headers = {};
  let body;
  if (options.form) {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(options.form);
  } else if (options.body) {
    body = options.body;
  }
  if (qbitCookie) headers.Cookie = qbitCookie;

  const response = await fetchWithTimeout(url, { method: options.method || "GET", headers, body });
  if (response.status === 403) {
    qbitCookie = "";
    if (!options.retried) return qbitRequest(path, { ...options, retried: true });
    throw publicError(502, "qBittorrent session expired");
  }
  if (!response.ok && !(options.tolerateConflict && response.status === 409)) {
    throw publicError(502, "qBittorrent request failed");
  }
  return response;
}

function isAuthenticated(req) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  return verifyToken(token);
}

function signToken(id, expiresAt) {
  const payload = `${id}.${expiresAt}`;
  const signature = crypto.createHmac("sha256", config.sessionSecret).update(payload).digest("hex");
  return `${payload}.${signature}`;
}

function verifyToken(token) {
  const [id, expiresAt, signature] = token.split(".");
  if (!id || !expiresAt || !signature || Number(expiresAt) < Date.now()) return false;
  const expected = crypto.createHmac("sha256", config.sessionSecret).update(`${id}.${expiresAt}`).digest("hex");
  const actualBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);
  return actualBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(actualBuffer, expectedBuffer);
}

function isLoginRateLimited(clientId) {
  const attempt = loginAttempts.get(clientId);
  if (!attempt || attempt.resetAt <= Date.now()) {
    loginAttempts.delete(clientId);
    return false;
  }
  return attempt.count >= 5;
}

function recordLoginFailure(clientId) {
  const existing = loginAttempts.get(clientId);
  if (!existing || existing.resetAt <= Date.now()) {
    loginAttempts.set(clientId, { count: 1, resetAt: Date.now() + 1000 * 60 * 15 });
    return;
  }
  existing.count += 1;
}

async function cached(key, ttlMs, loader) {
  const existing = requestCache.get(key);
  if (existing && existing.expiresAt > Date.now()) return existing.value;
  const promise = Promise.resolve().then(loader);
  requestCache.set(key, { value: promise, expiresAt: Date.now() + ttlMs });
  try {
    return await promise;
  } catch (error) {
    requestCache.delete(key);
    throw error;
  }
}

async function retryStartupTask(name, task, attempts = 6) {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await task();
      console.log(`${name} complete`);
      return;
    } catch (error) {
      if (attempt === attempts) {
        console.warn(`${name} failed after ${attempts} attempts: ${error.message}`);
        return;
      }
      await delay(Math.min(15000, 1000 * 2 ** (attempt - 1)));
    }
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 25000) {
  try {
    return await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    if (error.name === "TimeoutError") throw publicError(504, `${serviceName(String(url))} did not respond in time`);
    throw error;
  }
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 1024 * 1024) {
        reject(publicError(413, "Request body too large"));
        req.destroy();
      }
    });
    req.on("end", () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(publicError(400, "Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, corsHeaders({
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body)
  }));
  res.end(body);
}

function sendNoContent(res) {
  res.writeHead(204, corsHeaders());
  res.end();
}

function corsHeaders(extra = {}) {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    ...extra
  };
}

function publicError(statusCode, publicMessage) {
  const error = new Error(publicMessage);
  error.statusCode = statusCode;
  error.publicMessage = publicMessage;
  return error;
}

function requireProwlarrKey() {
  if (!config.prowlarrApiKey) throw publicError(500, "PROWLARR_API_KEY is not configured");
}

function requireServarrKey(value, name) {
  if (!value || value.includes("paste-")) throw publicError(500, `${name} is not configured`);
}

function trimTrailingSlash(value) {
  return value.replace(/\/+$/, "");
}

function serviceName(baseUrl) {
  if (baseUrl.includes("sonarr")) return "Sonarr";
  if (baseUrl.includes("radarr")) return "Radarr";
  return "Servarr";
}

function numberFromEnv(name, fallback) {
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) ? parsed : fallback;
}
