import crypto from "node:crypto";

export function normalizeMovie(item) {
  return {
    id: stableId(`movie:${item.tmdbId || item.titleSlug || item.title}`),
    type: "movie",
    title: item.title || "Untitled movie",
    year: item.year || null,
    overview: item.overview || "",
    poster: pickImage(item.images),
    runtime: Number(item.runtime || 0),
    genres: item.genres || [],
    rating: pickRating(item.ratings),
    certification: item.certification || "",
    studio: item.studio || "",
    status: item.status || "",
    tmdbId: item.tmdbId,
    titleSlug: item.titleSlug,
    images: item.images || []
  };
}

export function normalizeSeries(item) {
  return {
    id: stableId(`series:${item.tvdbId || item.titleSlug || item.title}`),
    type: "series",
    title: item.title || "Untitled series",
    year: item.year || null,
    overview: item.overview || "",
    poster: pickImage(item.images),
    runtime: Number(item.runtime || 0),
    genres: item.genres || [],
    rating: pickRating(item.ratings),
    certification: item.certification || "",
    network: item.network || "",
    status: item.status || "",
    seasonCount: (item.seasons || []).filter((season) => Number(season.seasonNumber) > 0).length,
    olderTitle: isOlderTitle(item.year),
    tvdbId: item.tvdbId,
    titleSlug: item.titleSlug,
    seriesType: item.seriesType || "standard",
    images: item.images || [],
    seasons: item.seasons || []
  };
}

export function isOlderTitle(year, currentYear = new Date().getFullYear(), thresholdYears = 5) {
  const releaseYear = Number(year || 0);
  return releaseYear > 0 && currentYear - releaseYear > thresholdYears;
}

export function findUncoveredAiredEpisodes(episodes = [], queueRecords = [], recentGrabbedEpisodeIds = [], seasonNumber, now = Date.now()) {
  const coveredIds = new Set([
    ...queueRecords.map((record) => Number(record.episodeId || record.episode?.id)).filter(Boolean),
    ...recentGrabbedEpisodeIds.map(Number).filter(Boolean)
  ]);
  return episodes
    .filter((episode) => Number(episode.seasonNumber) === Number(seasonNumber))
    .filter((episode) => episode.monitored && !episode.hasFile)
    .filter((episode) => !episode.airDateUtc || new Date(episode.airDateUtc).getTime() <= now)
    .filter((episode) => !coveredIds.has(Number(episode.id)))
    .sort((a, b) => Number(a.episodeNumber) - Number(b.episodeNumber));
}

export function groupSeriesSeasons(series, episodes = [], queueRecords = [], recentGrabbedEpisodeIds = [], now = Date.now()) {
  const seasonMetadata = new Map((series.seasons || []).map((season) => [Number(season.seasonNumber), season]));
  const grouped = new Map();
  const queuedByEpisode = new Map();
  for (const record of queueRecords) {
    const episodeId = Number(record.episodeId || record.episode?.id || 0);
    if (episodeId) queuedByEpisode.set(episodeId, record);
  }
  const recentlyGrabbed = new Set(recentGrabbedEpisodeIds.map(Number));

  for (const episode of episodes) {
    const seasonNumber = Number(episode.seasonNumber);
    const queueRecord = queuedByEpisode.get(Number(episode.id));
    const hasAttention = queueRecord && (queueRecord.status === "warning" || queueRecord.trackedDownloadStatus === "warning");
    const aired = !episode.airDateUtc || new Date(episode.airDateUtc).getTime() <= now;
    const availability = episode.hasFile
      ? "downloaded"
      : hasAttention
        ? "needs_attention"
        : queueRecord
          ? "downloading"
          : recentlyGrabbed.has(Number(episode.id))
            ? "searching"
            : !episode.monitored || !aired ? "unavailable" : "available";
    if (!grouped.has(seasonNumber)) grouped.set(seasonNumber, []);
    grouped.get(seasonNumber).push({
      id: episode.id,
      episodeNumber: Number(episode.episodeNumber),
      title: episode.title || `Episode ${episode.episodeNumber}`,
      overview: episode.overview || "",
      airDateUtc: episode.airDateUtc || null,
      monitored: Boolean(episode.monitored),
      hasFile: Boolean(episode.hasFile),
      availability,
      queueStatus: queueRecord?.status || queueRecord?.trackedDownloadState || ""
    });
  }

  return [...new Set([...seasonMetadata.keys(), ...grouped.keys()])]
    .filter((seasonNumber) => seasonNumber >= 0)
    .sort((a, b) => a - b)
    .map((seasonNumber) => {
      const seasonEpisodes = (grouped.get(seasonNumber) || []).sort((a, b) => a.episodeNumber - b.episodeNumber);
      const pendingEpisodes = seasonEpisodes.filter((episode) => episode.monitored && episode.availability !== "unavailable" && !episode.hasFile);
      const blockedEpisodes = pendingEpisodes.filter((episode) => ["downloading", "searching", "needs_attention"].includes(episode.availability));
      const availability = seasonEpisodes.length > 0 && seasonEpisodes.every((episode) => episode.hasFile)
        ? "downloaded"
        : pendingEpisodes.length > 0 && blockedEpisodes.length === pendingEpisodes.length
          ? blockedEpisodes.some((episode) => episode.availability === "needs_attention") ? "needs_attention" : "downloading"
          : pendingEpisodes.some((episode) => episode.availability === "available") ? "available" : "unavailable";
      return {
        seasonNumber,
        monitored: Boolean(seasonMetadata.get(seasonNumber)?.monitored),
        episodeCount: seasonEpisodes.length,
        downloadedCount: seasonEpisodes.filter((episode) => episode.hasFile).length,
        activeCount: blockedEpisodes.length,
        missingCount: pendingEpisodes.filter((episode) => episode.availability === "available").length,
        availability,
        episodes: seasonEpisodes
      };
    });
}

export async function pollForEpisodes(fetchEpisodes, options = {}) {
  const attempts = Math.max(1, Number(options.attempts || 4));
  const delayMs = Math.max(0, Number(options.delayMs ?? 750));
  const sleep = options.sleep || ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  let episodes = [];

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    episodes = await fetchEpisodes();
    if (episodes.length > 0 || attempt === attempts - 1) return episodes;
    await sleep(delayMs);
  }

  return episodes;
}

export function normalizeRelease(item, selectionId, recommended = false) {
  const rejections = (item.rejections || []).map((rejection) => typeof rejection === "string" ? rejection : rejection.reason).filter(Boolean);
  return {
    selectionId,
    recommended,
    title: item.title || "Untitled release",
    indexer: item.indexer || item.indexerName || "Unknown indexer",
    quality: item.quality?.quality?.name || item.quality?.name || "Unknown quality",
    size: Number(item.size || 0),
    seeders: Number(item.seeders || 0),
    peers: Number(item.peers || item.leechers || 0),
    protocol: item.protocol || "torrent",
    ageHours: Number(item.ageHours || 0),
    customFormatScore: Number(item.customFormatScore || 0),
    releaseGroup: item.releaseGroup || "",
    codec: detectCodec(item.title),
    languages: (item.languages || []).map((language) => language.name || language).filter(Boolean),
    rejected: Boolean(item.rejected || rejections.length),
    rejections
  };
}

export function rankAndLimitReleases(items = [], limit = 5) {
  const accepted = items.filter((item) => !item.rejected && !(item.rejections || []).length);
  const rejected = items.filter((item) => !accepted.includes(item));
  return [...accepted, ...rejected].slice(0, limit);
}

export function limitTitleResults(items = [], normalizer, limit = 4) {
  return items.slice(0, limit).map(normalizer);
}

export function historyPhase(eventType) {
  const value = String(eventType || "").toLowerCase();
  if (value.includes("import")) return "ready";
  if (value.includes("fail")) return "attention";
  return "";
}

export function calculateProgress(size, sizeLeft) {
  const total = Number(size || 0);
  if (total <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((1 - Number(sizeLeft || 0) / total) * 1000) / 10));
}

export function groupQueueItems(items = []) {
  const groups = new Map();
  for (const item of items) {
    const key = item.downloadId ? `download:${item.downloadId.toLowerCase()}` : `item:${item.id}`;
    const group = groups.get(key);
    if (!group) {
      groups.set(key, {
        ...item,
        itemCount: 1,
        episodeNumbers: item.episodeNumber ? [item.episodeNumber] : []
      });
      continue;
    }

    group.itemCount += 1;
    if (item.episodeNumber && !group.episodeNumbers.includes(item.episodeNumber)) group.episodeNumbers.push(item.episodeNumber);
    group.progress = Math.max(group.progress || 0, item.progress || 0);
    group.hasWarning = group.hasWarning || item.hasWarning;
    if (item.hasWarning) group.status = item.status;
    const messages = [...new Set([group.message, item.message].filter(Boolean))];
    group.message = messages.join(" ");
  }
  return [...groups.values()];
}

export function groupSeasonActivity(items = []) {
  const grouped = new Map();
  const standalone = [];

  for (const item of items) {
    if (item.mediaType !== "series" || !item.seriesId || item.seasonNumber === undefined || item.seasonNumber === null) {
      standalone.push(item);
      continue;
    }
    const key = `${item.seriesId}:${item.seasonNumber}`;
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(item);
  }

  const seasons = [...grouped.entries()].map(([key, children]) => {
    children.sort((a, b) => (a.episodeNumber || 0) - (b.episodeNumber || 0));
    const totalSize = children.reduce((sum, child) => sum + Number(child.size || 0), 0);
    const representedEpisodes = children.reduce((sum, child) => sum + Number(child.itemCount || 1), 0);
    const progress = representedEpisodes > 0
      ? children.reduce((sum, child) => sum + Number(child.progress || 0) * Number(child.itemCount || 1), 0) / representedEpisodes
      : 0;
    const phase = children.some((child) => child.phase === "attention")
      ? "attention"
      : children.some((child) => child.phase === "downloading")
        ? "downloading"
        : children.some((child) => child.phase === "importing") ? "importing" : children[0].phase;
    const [seriesId, seasonNumber] = key.split(":").map(Number);
    const hashes = [...new Set(children.filter((child) => child.controllable).map((child) => child.hash).filter(Boolean))];
    const finiteEtas = children.map((child) => Number(child.eta || 0)).filter((eta) => eta > 0 && eta < 8640000);
    return {
      id: `series:${seriesId}:season:${seasonNumber}`,
      type: "season",
      title: `${children[0].seriesTitle || "Series"} · Season ${seasonNumber}`,
      mediaType: "series",
      source: "Sonarr",
      seriesId,
      seasonNumber,
      phase,
      status: `${children.length} torrent${children.length === 1 ? "" : "s"}`,
      progress: Math.round(progress * 10) / 10,
      size: totalSize,
      speed: children.reduce((sum, child) => sum + Number(child.speed || 0), 0),
      eta: finiteEtas.length ? Math.max(...finiteEtas) : 0,
      itemCount: children.reduce((sum, child) => sum + Number(child.itemCount || 1), 0),
      controllable: hashes.length > 0,
      hashes,
      torrentState: children.every((child) => /paused|stopped/i.test(child.torrentState || "")) ? "paused" : "",
      children
    };
  });

  return [...seasons, ...standalone];
}

export function mergeSeasonEpisodeActivity(group, episodes = [], now = Date.now()) {
  const seasonEpisodes = episodes
    .filter((episode) => Number(episode.seasonNumber) === Number(group.seasonNumber))
    .filter((episode) => episode.monitored !== false)
    .filter((episode) => !episode.airDateUtc || new Date(episode.airDateUtc).getTime() <= now);
  const downloaded = seasonEpisodes.filter((episode) => episode.hasFile);
  const downloadedNumbers = new Set(downloaded.map((episode) => Number(episode.episodeNumber)));
  const childNumbers = new Set(group.children.flatMap((child) => child.episodeNumbers?.length
    ? child.episodeNumbers.map(Number)
    : [Number(child.episodeNumber)]).filter(Boolean));
  const activeNumbers = new Set(group.children
    .filter((child) => !["ready", "seeding"].includes(child.phase))
    .flatMap((child) => child.episodeNumbers?.length ? child.episodeNumbers.map(Number) : [Number(child.episodeNumber)])
    .filter(Boolean));
  const readyNumbers = new Set(group.children
    .filter((child) => ["ready", "seeding"].includes(child.phase))
    .flatMap((child) => child.episodeNumbers?.length ? child.episodeNumbers.map(Number) : [Number(child.episodeNumber)])
    .filter(Boolean));
  const completedChildren = downloaded.filter((episode) => !childNumbers.has(Number(episode.episodeNumber))).map((episode) => ({
    id: `series:file:${episode.id}`,
    type: "completed-episode",
    title: episode.episodeFile?.relativePath || episode.title || `Episode ${episode.episodeNumber}`,
    displayTitle: `S${String(group.seasonNumber).padStart(2, "0")}E${String(episode.episodeNumber).padStart(2, "0")} · ${episode.title || "Episode"}`,
    mediaType: "series",
    source: "Sonarr",
    seriesId: group.seriesId,
    seasonNumber: group.seasonNumber,
    episodeNumber: Number(episode.episodeNumber),
    episodeFileId: Number(episode.episodeFileId || episode.episodeFile?.id || 0),
    phase: "ready",
    status: "Downloaded",
    progress: 100,
    speed: 0,
    eta: 0,
    size: Number(episode.episodeFile?.size || 0),
    controllable: false,
    deletable: Boolean(episode.episodeFileId || episode.episodeFile?.id)
  }));
  const children = collapseEpisodeTransfers([...completedChildren, ...group.children])
    .sort((a, b) => Number(a.episodeNumber || 0) - Number(b.episodeNumber || 0));
  const completedNumbers = new Set([...downloadedNumbers, ...readyNumbers]);
  const coveredNumbers = new Set([...completedNumbers, ...activeNumbers]);
  const totalCount = seasonEpisodes.length;
  const downloadedCount = completedNumbers.size;
  const activeCount = [...activeNumbers].filter((number) => !completedNumbers.has(number)).length;
  const missingCount = Math.max(0, totalCount - coveredNumbers.size);
  const episodeProgress = new Map([...completedNumbers].map((number) => [number, 100]));
  for (const child of group.children) {
    const progress = ["ready", "seeding"].includes(child.phase) ? 100 : Number(child.progress || 0);
    const numbers = child.episodeNumbers?.length ? child.episodeNumbers : [child.episodeNumber];
    for (const number of numbers.map(Number).filter(Boolean)) {
      episodeProgress.set(number, Math.max(episodeProgress.get(number) || 0, progress));
    }
  }
  const progress = totalCount > 0
    ? seasonEpisodes.reduce((sum, episode) => sum + (episodeProgress.get(Number(episode.episodeNumber)) || 0), 0) / totalCount
    : 0;
  const etaIsLowerBound = missingCount > 0 || group.children.some((child) => (
    !["ready", "seeding"].includes(child.phase)
    && Number(child.progress || 0) < 100
    && !(Number(child.eta || 0) > 0 && Number(child.eta) < 8640000)
  ));

  return {
    ...group,
    children,
    itemCount: totalCount,
    totalCount,
    downloadedCount,
    activeCount,
    missingCount,
    progress: Math.round(progress * 10) / 10,
    etaIsLowerBound,
    status: `${downloadedCount} downloaded · ${activeCount} active · ${missingCount} missing`
  };
}

export function collapseEpisodeTransfers(children = []) {
  const grouped = new Map();
  const standalone = [];
  for (const child of children) {
    const episodeNumber = Number(child.episodeNumber || 0);
    if (!episodeNumber || child.type === "completed-episode") {
      standalone.push(child);
      continue;
    }
    if (!grouped.has(episodeNumber)) grouped.set(episodeNumber, []);
    grouped.get(episodeNumber).push(child);
  }

  const episodes = [...grouped.values()].map((transfers) => {
    if (transfers.length === 1) return transfers[0];
    const normalizedTransfers = transfers.map((item) => ["ready", "seeding"].includes(item.phase)
      ? { ...item, progress: 100 }
      : item);
    const phase = normalizedTransfers.some((item) => item.phase === "attention")
      ? "attention"
      : normalizedTransfers.some((item) => item.phase === "downloading")
        ? "downloading"
        : normalizedTransfers.some((item) => item.phase === "importing") ? "importing" : normalizedTransfers[0].phase;
    const hashes = [...new Set(normalizedTransfers.map((item) => item.hash).filter(Boolean))];
    const finiteEtas = normalizedTransfers.map((item) => Number(item.eta || 0)).filter((eta) => eta > 0 && eta < 8640000);
    return {
      ...normalizedTransfers[0],
      id: `episode:${normalizedTransfers[0].seriesId}:${normalizedTransfers[0].seasonNumber}:${normalizedTransfers[0].episodeNumber}`,
      type: "episode-transfers",
      phase,
      status: `${normalizedTransfers.length} transfers`,
      progress: Math.max(...normalizedTransfers.map((item) => Number(item.progress || 0))),
      size: normalizedTransfers.reduce((sum, item) => sum + Number(item.size || 0), 0),
      speed: normalizedTransfers.reduce((sum, item) => sum + Number(item.speed || 0), 0),
      eta: finiteEtas.length ? Math.min(...finiteEtas) : 0,
      controllable: hashes.length > 0,
      hashes,
      transfers: normalizedTransfers
    };
  });
  return [...episodes, ...standalone];
}

export function filterEmptySeasonActivity(items = []) {
  return items.filter((item) => item.type !== "season" || item.children?.length > 0);
}

export function enrichDownloadWithHistory(download, historyItems = []) {
  const hash = String(download.hash || "").toLowerCase();
  const history = historyItems instanceof Map
    ? historyItems.get(hash)
    : historyItems.find((item) => item.downloadId && item.downloadId.toLowerCase() === hash && item.seriesId);
  if (!history) return download;
  return {
    ...download,
    mediaType: history.mediaType,
    source: history.source,
    seriesId: history.seriesId,
    seriesTitle: history.seriesTitle,
    seasonNumber: history.seasonNumber,
    episodeNumber: history.episodeNumber,
    episodeId: history.episodeId,
    displayTitle: history.displayTitle
  };
}

export function chooseQualityProfile(profiles, preferredName) {
  if (!Array.isArray(profiles) || profiles.length === 0) return null;
  const preferredNames = [preferredName, "Plex Flow 1080p", "HD-1080p", "HD - 720p/1080p"].map(normalizeName).filter(Boolean);

  for (const preferred of preferredNames) {
    const match = profiles.find((profile) => normalizeName(profile.name) === preferred);
    if (match) return match;
  }

  return profiles[0];
}

export function isMagnetUrl(value) {
  return String(value || "").trim().toLowerCase().startsWith("magnet:");
}

export function isTorrentHash(value) {
  return /^[a-f0-9]{40,64}$/i.test(String(value || "").trim());
}

export function matchesServarrRecord(record, ids = {}) {
  if (ids.movieId) return Number(record.movieId || record.movie?.id) === Number(ids.movieId);
  if (ids.episodeId) return Number(record.episodeId || record.episode?.id) === Number(ids.episodeId);
  if (ids.seriesId && Number(record.seriesId || record.series?.id) === Number(ids.seriesId)) {
    if (ids.seasonNumber === undefined) return true;
    return Number(record.seasonNumber ?? record.episode?.seasonNumber) === Number(ids.seasonNumber);
  }
  return false;
}

export function parseUrl(value) {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

export function booleanFromValue(value, fallback) {
  if (value === undefined) return fallback;
  return ["1", "true", "yes", "on"].includes(String(value).toLowerCase());
}

export function stableId(value) {
  return crypto.createHash("sha1").update(String(value || "")).digest("hex");
}

function pickImage(images = []) {
  const poster = images.find((image) => image.coverType === "poster" || image.coverType === "cover");
  return poster?.remoteUrl || poster?.url || "";
}

function pickRating(ratings) {
  const value = ratings?.value ?? ratings?.tmdb?.value ?? ratings?.imdb?.value ?? ratings?.theMovieDb?.value ?? ratings?.theTvdb?.value;
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.round(number * 10) / 10 : null;
}

function detectCodec(title) {
  const value = String(title || "");
  if (/\b(?:x265|h\.?265|hevc)\b/i.test(value)) return "HEVC/x265";
  if (/\b(?:x264|h\.?264|avc)\b/i.test(value)) return "AVC/x264";
  if (/\bav1\b/i.test(value)) return "AV1";
  return "";
}

function normalizeName(value) {
  return String(value || "").trim().toLowerCase();
}
