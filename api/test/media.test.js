import test from "node:test";
import assert from "node:assert/strict";
import { booleanFromValue, calculateProgress, chooseQualityProfile, findUncoveredEpisodes, groupQueueItems, groupSeasonActivity, groupSeriesSeasons, historyPhase, isMagnetUrl, isOlderTitle, isTorrentHash, limitTitleResults, matchesServarrRecord, normalizeMovie, normalizeRelease, normalizeSeries, parseUrl, pollForEpisodes, rankAndLimitReleases } from "../src/media.js";

test("normalizeMovie returns the fields the PWA needs", () => {
  const movie = normalizeMovie({
    title: "Inception",
    year: 2010,
    tmdbId: 27205,
    titleSlug: "inception-2010",
    overview: "A thief steals corporate secrets through dream-sharing technology.",
    runtime: 148,
    genres: ["Action", "Science Fiction"],
    ratings: { tmdb: { value: 8.4 } },
    certification: "PG-13",
    studio: "Warner Bros.",
    images: [{ coverType: "poster", remoteUrl: "https://image.example/poster.jpg" }]
  });

  assert.equal(movie.type, "movie");
  assert.equal(movie.title, "Inception");
  assert.equal(movie.year, 2010);
  assert.equal(movie.tmdbId, 27205);
  assert.equal(movie.poster, "https://image.example/poster.jpg");
  assert.equal(movie.runtime, 148);
  assert.deepEqual(movie.genres, ["Action", "Science Fiction"]);
  assert.equal(movie.rating, 8.4);
  assert.equal(movie.certification, "PG-13");
  assert.match(movie.id, /^[a-f0-9]{40}$/);
});

test("normalizeSeries keeps seasons for Sonarr add requests", () => {
  const series = normalizeSeries({
    title: "Breaking Bad",
    year: 2008,
    tvdbId: 81189,
    runtime: 47,
    genres: ["Crime", "Drama"],
    ratings: { value: 9.1 },
    network: "AMC",
    status: "ended",
    seasons: [{ seasonNumber: 1 }]
  });

  assert.equal(series.type, "series");
  assert.equal(series.tvdbId, 81189);
  assert.equal(series.seriesType, "standard");
  assert.equal(series.runtime, 47);
  assert.equal(series.rating, 9.1);
  assert.equal(series.network, "AMC");
  assert.equal(series.seasonCount, 1);
  assert.deepEqual(series.seasons, [{ seasonNumber: 1 }]);
});

test("isOlderTitle flags series more than five years old", () => {
  assert.equal(isOlderTitle(2019, 2026), true);
  assert.equal(isOlderTitle(2021, 2026), false);
  assert.equal(isOlderTitle(2022, 2026), false);
});

test("chooseQualityProfile honors a preferred profile name", () => {
  const profiles = [{ id: 1, name: "Any" }, { id: 2, name: "HD-1080p" }];

  assert.deepEqual(chooseQualityProfile(profiles, "HD-1080p"), profiles[1]);
});

test("chooseQualityProfile falls back to the first profile", () => {
  const profiles = [{ id: 1, name: "Any" }, { id: 2, name: "HD-1080p" }];

  assert.deepEqual(chooseQualityProfile(profiles, "Missing"), profiles[1]);
});

test("chooseQualityProfile prefers HD-1080p when no explicit preference is set", () => {
  const profiles = [{ id: 1, name: "Any" }, { id: 2, name: "HD-1080p" }];

  assert.deepEqual(chooseQualityProfile(profiles, ""), profiles[1]);
});

test("chooseQualityProfile prefers the Plex Flow profile over generic HD-1080p", () => {
  const profiles = [{ id: 1, name: "Any" }, { id: 2, name: "HD-1080p" }, { id: 3, name: "Plex Flow 1080p" }];

  assert.deepEqual(chooseQualityProfile(profiles, ""), profiles[2]);
});

test("isMagnetUrl handles case and whitespace", () => {
  assert.equal(isMagnetUrl(" magnet:?xt=urn:btih:abc"), true);
  assert.equal(isMagnetUrl("https://example.test/file.torrent"), false);
});

test("isTorrentHash accepts qBittorrent v1 and v2 hashes", () => {
  assert.equal(isTorrentHash("a".repeat(40)), true);
  assert.equal(isTorrentHash("B".repeat(64)), true);
  assert.equal(isTorrentHash("not-a-torrent"), false);
});

test("matchesServarrRecord scopes movie, series, season, and episode results", () => {
  const record = { movieId: 10, seriesId: 20, episodeId: 30, episode: { id: 30, seasonNumber: 2 } };
  assert.equal(matchesServarrRecord(record, { movieId: 10 }), true);
  assert.equal(matchesServarrRecord(record, { seriesId: 20 }), true);
  assert.equal(matchesServarrRecord(record, { seriesId: 20, seasonNumber: 2 }), true);
  assert.equal(matchesServarrRecord(record, { seriesId: 20, seasonNumber: 1 }), false);
  assert.equal(matchesServarrRecord(record, { episodeId: 30 }), true);
});

test("parseUrl returns null for non-URLs", () => {
  assert.equal(parseUrl("not a url"), null);
  assert.equal(parseUrl("https://example.test").protocol, "https:");
});

test("booleanFromValue parses enabled flags with a fallback", () => {
  assert.equal(booleanFromValue(undefined, true), true);
  assert.equal(booleanFromValue("true", false), true);
  assert.equal(booleanFromValue("yes", false), true);
  assert.equal(booleanFromValue("0", true), false);
});

test("groupSeriesSeasons keeps seasons separate and orders episodes", () => {
  const seasons = groupSeriesSeasons(
    { seasons: [{ seasonNumber: 2, monitored: true }, { seasonNumber: 1, monitored: false }] },
    [
      { id: 22, seasonNumber: 2, episodeNumber: 2, title: "Second", hasFile: false },
      { id: 11, seasonNumber: 1, episodeNumber: 1, title: "First", hasFile: true },
      { id: 21, seasonNumber: 2, episodeNumber: 1, title: "Opening", hasFile: true }
    ]
  );

  assert.deepEqual(seasons.map((season) => season.seasonNumber), [1, 2]);
  assert.equal(seasons[1].downloadedCount, 1);
  assert.deepEqual(seasons[1].episodes.map((episode) => episode.id), [21, 22]);
});

test("pollForEpisodes waits for Sonarr episode metadata", async () => {
  let calls = 0;
  const sleeps = [];
  const episodes = await pollForEpisodes(async () => {
    calls += 1;
    return calls === 3 ? [{ id: 1 }] : [];
  }, { attempts: 4, delayMs: 25, sleep: async (delay) => sleeps.push(delay) });

  assert.deepEqual(episodes, [{ id: 1 }]);
  assert.equal(calls, 3);
  assert.deepEqual(sleeps, [25, 25]);
});

test("pollForEpisodes stops after its bounded retry window", async () => {
  let calls = 0;
  const episodes = await pollForEpisodes(async () => {
    calls += 1;
    return [];
  }, { attempts: 3, delayMs: 0, sleep: async () => {} });

  assert.deepEqual(episodes, []);
  assert.equal(calls, 3);
});

test("rankAndLimitReleases preserves native accepted order and caps results", () => {
  const releases = Array.from({ length: 8 }, (_, index) => ({ title: `Release ${index}`, seeders: index, rejected: index === 7 }));
  const ranked = rankAndLimitReleases(releases);

  assert.equal(ranked.length, 5);
  assert.equal(ranked[0].seeders, 0);
  assert.equal(ranked.at(-1).rejected, false);
});

test("normalizeRelease exposes useful metadata without a download URL", () => {
  const release = normalizeRelease({
    title: "Example S01E01 1080p",
    indexer: "Example",
    seeders: 42,
    size: 1234,
    quality: { quality: { name: "WEBDL-1080p" } },
    rejections: [{ reason: "Too large" }]
  }, "choice-1");

  assert.equal(release.selectionId, "choice-1");
  assert.equal(release.quality, "WEBDL-1080p");
  assert.deepEqual(release.rejections, ["Too large"]);
  assert.equal(release.codec, "");
  assert.equal("downloadUrl" in release, false);
});

test("normalizeRelease identifies codecs and recommendation metadata", () => {
  const release = normalizeRelease({ title: "Example 1080p WEB-DL HEVC x265", customFormatScore: 15 }, "choice-2", true);

  assert.equal(release.codec, "HEVC/x265");
  assert.equal(release.customFormatScore, 15);
  assert.equal(release.recommended, true);
});

test("limitTitleResults normalizes only the first four matches", () => {
  const results = limitTitleResults(Array.from({ length: 7 }, (_, index) => ({ title: `Movie ${index}` })), (item) => item.title);

  assert.deepEqual(results, ["Movie 0", "Movie 1", "Movie 2", "Movie 3"]);
});

test("historyPhase maps imports and failures into product states", () => {
  assert.equal(historyPhase("downloadFolderImported"), "ready");
  assert.equal(historyPhase("downloadFailed"), "attention");
  assert.equal(historyPhase("grabbed"), "");
});

test("calculateProgress handles queue sizes safely", () => {
  assert.equal(calculateProgress(1000, 250), 75);
  assert.equal(calculateProgress(0, 0), 0);
  assert.equal(calculateProgress(100, 200), 0);
});

test("groupQueueItems collapses season-pack episode rows by download id", () => {
  const grouped = groupQueueItems([
    { id: "1", downloadId: "ABC", title: "Season Pack", progress: 40, hasWarning: false, message: "" },
    { id: "2", downloadId: "abc", title: "Season Pack", progress: 45, hasWarning: true, status: "warning", message: "Needs files" },
    { id: "3", downloadId: "XYZ", title: "Single Episode", progress: 10, hasWarning: false, message: "" }
  ]);

  assert.equal(grouped.length, 2);
  assert.equal(grouped[0].itemCount, 2);
  assert.equal(grouped[0].progress, 45);
  assert.equal(grouped[0].hasWarning, true);
  assert.equal(grouped[0].message, "Needs files");
});

test("groupSeasonActivity nests episode torrents and weights progress by size", () => {
  const grouped = groupSeasonActivity([
    { id: "e1", mediaType: "series", seriesId: 17, seriesTitle: "The Flash (2014)", seasonNumber: 1, episodeNumber: 1, progress: 100, size: 100, speed: 0, phase: "importing", hash: "a".repeat(40), controllable: true },
    { id: "e2", mediaType: "series", seriesId: 17, seriesTitle: "The Flash (2014)", seasonNumber: 1, episodeNumber: 2, progress: 0, size: 300, speed: 200, phase: "downloading", hash: "b".repeat(40), controllable: true },
    { id: "movie", mediaType: "movie", progress: 50, phase: "downloading" }
  ]);

  assert.equal(grouped.length, 2);
  assert.equal(grouped[0].type, "season");
  assert.equal(grouped[0].title, "The Flash (2014) · Season 1");
  assert.equal(grouped[0].children.length, 2);
  assert.equal(grouped[0].progress, 25);
  assert.equal(grouped[0].speed, 200);
  assert.deepEqual(grouped[0].hashes, ["a".repeat(40), "b".repeat(40)]);
  assert.equal(grouped[1].id, "movie");
});

test("findUncoveredEpisodes excludes files, queue items, unmonitored, and future episodes", () => {
  const episodes = [
    { id: 1, seasonNumber: 1, episodeNumber: 1, monitored: true, hasFile: true, airDateUtc: "2020-01-01T00:00:00Z" },
    { id: 2, seasonNumber: 1, episodeNumber: 2, monitored: true, hasFile: false, airDateUtc: "2020-01-02T00:00:00Z" },
    { id: 3, seasonNumber: 1, episodeNumber: 3, monitored: true, hasFile: false, airDateUtc: "2020-01-03T00:00:00Z" },
    { id: 4, seasonNumber: 1, episodeNumber: 4, monitored: false, hasFile: false, airDateUtc: "2020-01-04T00:00:00Z" },
    { id: 5, seasonNumber: 1, episodeNumber: 5, monitored: true, hasFile: false, airDateUtc: "2030-01-01T00:00:00Z" }
  ];
  const uncovered = findUncoveredEpisodes(episodes, [{ episodeId: 2 }], 1, new Date("2026-01-01T00:00:00Z").getTime());

  assert.deepEqual(uncovered.map((episode) => episode.id), [3]);
});
