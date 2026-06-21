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

export function findUncoveredEpisodes(episodes = [], queueRecords = [], seasonNumber, now = Date.now()) {
  const queuedEpisodeIds = new Set(queueRecords.map((record) => Number(record.episodeId || record.episode?.id)).filter(Boolean));
  return episodes
    .filter((episode) => Number(episode.seasonNumber) === Number(seasonNumber))
    .filter((episode) => episode.monitored && !episode.hasFile && !queuedEpisodeIds.has(Number(episode.id)))
    .filter((episode) => episode.airDateUtc && new Date(episode.airDateUtc).getTime() <= now)
    .sort((a, b) => Number(a.episodeNumber) - Number(b.episodeNumber));
}

export function groupSeriesSeasons(series, episodes = []) {
  const seasonMetadata = new Map((series.seasons || []).map((season) => [Number(season.seasonNumber), season]));
  const grouped = new Map();

  for (const episode of episodes) {
    const seasonNumber = Number(episode.seasonNumber);
    if (!grouped.has(seasonNumber)) grouped.set(seasonNumber, []);
    grouped.get(seasonNumber).push({
      id: episode.id,
      episodeNumber: Number(episode.episodeNumber),
      title: episode.title || `Episode ${episode.episodeNumber}`,
      overview: episode.overview || "",
      airDateUtc: episode.airDateUtc || null,
      monitored: Boolean(episode.monitored),
      hasFile: Boolean(episode.hasFile)
    });
  }

  return [...new Set([...seasonMetadata.keys(), ...grouped.keys()])]
    .filter((seasonNumber) => seasonNumber >= 0)
    .sort((a, b) => a - b)
    .map((seasonNumber) => {
      const seasonEpisodes = (grouped.get(seasonNumber) || []).sort((a, b) => a.episodeNumber - b.episodeNumber);
      return {
        seasonNumber,
        monitored: Boolean(seasonMetadata.get(seasonNumber)?.monitored),
        episodeCount: seasonEpisodes.length,
        downloadedCount: seasonEpisodes.filter((episode) => episode.hasFile).length,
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
    const weightedChildren = children.filter((child) => Number(child.size || 0) > 0);
    const totalSize = weightedChildren.reduce((sum, child) => sum + Number(child.size), 0);
    const progress = totalSize > 0
      ? weightedChildren.reduce((sum, child) => sum + Number(child.progress || 0) * Number(child.size), 0) / totalSize
      : children.reduce((sum, child) => sum + Number(child.progress || 0), 0) / children.length;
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
