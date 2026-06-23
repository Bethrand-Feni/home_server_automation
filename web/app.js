const state = {
  apiUrl: localStorage.getItem("plexFlowApiUrl") || `${location.protocol}//${location.hostname}:3000`,
  token: localStorage.getItem("plexFlowToken") || "",
  activeView: "searchView",
  mediaType: localStorage.getItem("plexFlowMediaType") || "movie",
  downloadsPollTimer: null,
  downloadsLoading: false,
  downloadsPollMs: 10000
};

const els = {
  apiUrlInput: document.querySelector("#apiUrlInput"),
  passwordInput: document.querySelector("#passwordInput"),
  loginForm: document.querySelector("#loginForm"),
  loginPanel: document.querySelector("#loginPanel"),
  appPanel: document.querySelector("#appPanel"),
  connectionText: document.querySelector("#connectionText"),
  searchForm: document.querySelector("#searchForm"),
  searchInput: document.querySelector("#searchInput"),
  searchStatus: document.querySelector("#searchStatus"),
  resultsList: document.querySelector("#resultsList"),
  downloadsStatus: document.querySelector("#downloadsStatus"),
  downloadsList: document.querySelector("#downloadsList"),
  releaseRulesButton: document.querySelector("#releaseRulesButton"),
  releaseRulesStatus: document.querySelector("#releaseRulesStatus"),
  settingsButton: document.querySelector("#settingsButton"),
  settingsCloseButton: document.querySelector("#settingsCloseButton"),
  stackStatus: document.querySelector("#stackStatus"),
  healthList: document.querySelector("#healthList"),
  refreshButton: document.querySelector("#refreshButton"),
  toast: document.querySelector("#toast"),
  tabs: [...document.querySelectorAll(".tab")],
  views: [...document.querySelectorAll(".view")],
  segments: [...document.querySelectorAll(".segment")]
};

els.apiUrlInput.value = state.apiUrl;
renderAuthState();
registerServiceWorker();

els.loginForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const apiUrl = normalizeApiUrl(els.apiUrlInput.value);
  const password = els.passwordInput.value;

  setBusy(event.submitter, true);
  try {
    const data = await request("/api/login", {
      apiUrl,
      auth: false,
      method: "POST",
      body: { password }
    });
    state.apiUrl = apiUrl;
    state.token = data.token;
    localStorage.setItem("plexFlowApiUrl", state.apiUrl);
    localStorage.setItem("plexFlowToken", state.token);
    els.passwordInput.value = "";
    renderAuthState();
    await loadDownloads();
    toast("Connected");
  } catch (error) {
    showError(els.connectionText, error.message);
  } finally {
    setBusy(event.submitter, false);
  }
});

els.searchForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const query = els.searchInput.value.trim();
  if (query.length < 2) return;

  els.searchStatus.textContent = "Searching...";
  els.resultsList.innerHTML = "";
  setBusy(event.submitter, true);
  try {
    const data = await request(`/api/media/search?type=${encodeURIComponent(state.mediaType)}&query=${encodeURIComponent(query)}`);
    renderResults(data.results || []);
  } catch (error) {
    showError(els.searchStatus, error.message);
  } finally {
    setBusy(event.submitter, false);
  }
});

for (const segment of els.segments) {
  segment.addEventListener("click", () => {
    state.mediaType = segment.dataset.type;
    localStorage.setItem("plexFlowMediaType", state.mediaType);
    renderMediaType();
    els.resultsList.innerHTML = "";
    els.searchStatus.textContent = state.mediaType === "movie"
      ? "Movie requests are handled by Radarr."
      : "Series requests are handled by Sonarr.";
  });
}

els.refreshButton.addEventListener("click", loadDownloads);
els.releaseRulesButton.addEventListener("click", applyReleaseRules);
els.settingsButton.addEventListener("click", () => {
  state.activeView = "setupView";
  renderActiveView();
  syncDownloadsPolling();
  loadSetupStatus();
});
els.settingsCloseButton.addEventListener("click", () => {
  state.activeView = "searchView";
  renderActiveView();
});
document.addEventListener("visibilitychange", syncDownloadsPolling);

for (const tab of els.tabs) {
  tab.addEventListener("click", () => {
    state.activeView = tab.dataset.view;
    renderActiveView();
    syncDownloadsPolling();
    if (state.activeView === "downloadsView") loadDownloads({ quiet: false });
  });
}

function renderAuthState() {
  const authed = Boolean(state.token);
  els.loginPanel.classList.toggle("hidden", authed);
  els.appPanel.classList.toggle("hidden", !authed);
  els.settingsButton.classList.toggle("hidden", !authed);
  els.connectionText.textContent = authed ? state.apiUrl : "Private media requests";
  if (authed) {
    renderActiveView();
    renderMediaType();
  }
  syncDownloadsPolling();
}

function renderActiveView() {
  for (const tab of els.tabs) tab.classList.toggle("active", tab.dataset.view === state.activeView);
  for (const view of els.views) view.classList.toggle("hidden", view.id !== state.activeView);
  els.refreshButton.classList.toggle("hidden", !state.token || state.activeView !== "downloadsView");
}

function renderMediaType() {
  for (const segment of els.segments) segment.classList.toggle("active", segment.dataset.type === state.mediaType);
  els.searchInput.placeholder = state.mediaType === "movie" ? "Search movies" : "Search series";
}

function renderResults(results) {
  els.resultsList.innerHTML = "";
  if (!results.length) {
    els.searchStatus.textContent = "No matches found.";
    renderEmpty(els.resultsList, "Nothing matched that search", "Try a shorter title, alternate title, or switch between Movie and Series.");
    return;
  }

  els.searchStatus.textContent = `${results.length} match${results.length === 1 ? "" : "es"} from ${state.mediaType === "movie" ? "Radarr" : "Sonarr"}.`;

  for (const result of results) {
    const item = document.createElement("article");
    item.className = `item ${result.type === "series" ? "series-item" : ""}`;
    item.innerHTML = `
      <div class="poster" aria-hidden="true"></div>
      <div class="item-body">
        <h2 class="item-title"></h2>
        <p class="overview"></p>
        <div class="meta result-meta"></div>
        <p class="context-line"></p>
        <div class="result-actions"></div>
      </div>
      <div class="season-browser hidden"></div>
      <div class="release-list movie-releases hidden"></div>
    `;

    item.querySelector(".item-title").textContent = result.title;
    item.querySelector(".overview").textContent = result.overview || "No summary available.";
    renderResultMetadata(item, result);
    const poster = item.querySelector(".poster");
    if (result.poster) poster.style.backgroundImage = `url("${result.poster}")`;

    const actions = item.querySelector(".result-actions");
    if (result.type === "series") {
      const seasonsButton = document.createElement("button");
      seasonsButton.className = "download-button";
      seasonsButton.type = "button";
      seasonsButton.textContent = "Select series";
      seasonsButton.addEventListener("click", (event) => loadSeriesDetails(result, item, event.currentTarget));
      actions.append(seasonsButton);
    } else {
      const chooseButton = document.createElement("button");
      chooseButton.className = "episode-options icon-action";
      chooseButton.type = "button";
      chooseButton.textContent = "☷";
      chooseButton.title = "Add to Radarr and choose release";
      chooseButton.setAttribute("aria-label", "Add to Radarr and choose release");
      chooseButton.addEventListener("click", () => loadMovieReleases(result, item, chooseButton));

      const downloadButton = document.createElement("button");
      downloadButton.className = "episode-download icon-action";
      downloadButton.type = "button";
      downloadButton.textContent = "↓";
      downloadButton.title = "Download automatically";
      downloadButton.setAttribute("aria-label", "Download automatically");
      downloadButton.addEventListener("click", () => addMedia(result, downloadButton, "↓"));
      actions.append(chooseButton, downloadButton);
    }
    els.resultsList.append(item);
  }
}

function renderResultMetadata(item, result) {
  const meta = item.querySelector(".result-meta");
  const values = [
    result.type === "series" ? "Series" : "Movie",
    result.year || "Year unknown",
    result.rating ? `★ ${result.rating}` : "",
    result.runtime ? `${result.runtime} min` : "",
    result.certification,
    result.type === "series" && result.seasonCount ? `${result.seasonCount} season${result.seasonCount === 1 ? "" : "s"}` : ""
  ].filter(Boolean);
  for (const value of values) {
    const pill = document.createElement("span");
    pill.className = "pill";
    pill.textContent = value;
    meta.append(pill);
  }

  if (result.type === "series" && result.olderTitle) {
    const availability = document.createElement("span");
    availability.className = "pill availability-pill";
    availability.textContent = "Older series";
    meta.append(availability);
  }

  const context = [result.network || result.studio, formatMediaStatus(result.status), ...(result.genres || []).slice(0, 3)].filter(Boolean);
  if (result.type === "series" && result.olderTitle) context.unshift("Availability may be limited; searches can take longer");
  const line = item.querySelector(".context-line");
  line.textContent = context.join(" · ");
  line.classList.toggle("hidden", context.length === 0);
}

function formatMediaStatus(value) {
  if (!value) return "";
  return String(value).replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^./, (letter) => letter.toUpperCase());
}

async function loadMovieReleases(result, item, button) {
  const list = item.querySelector(".movie-releases");
  if (list.dataset.loaded === "true") {
    list.classList.toggle("hidden");
    setReleaseButtonState(button, list.classList.contains("hidden"));
    return;
  }

  setBusy(button, true);
  try {
    const movie = await request("/api/movie/details", { method: "POST", body: { item: result } });
    const data = await request(`/api/movie/releases?movieId=${encodeURIComponent(movie.id)}`);
    renderReleaseChoices(list, data.releases || [], {
      grabPath: "/api/movie/grab",
      emptyMessage: "Radarr did not receive any candidates for this movie."
    });
    list.dataset.loaded = "true";
    list.classList.remove("hidden");
    setReleaseButtonState(button, false);
  } catch (error) {
    toast(error.message);
    setReleaseButtonState(button, true);
  } finally {
    setBusy(button, false, button.textContent || "☷");
  }
}

async function loadSeriesDetails(result, item, button) {
  const browser = item.querySelector(".season-browser");
  if (browser.dataset.loaded === "true") {
    browser.classList.toggle("hidden");
    button.textContent = browser.classList.contains("hidden") ? "View seasons" : "Hide seasons";
    return;
  }

  setBusy(button, true);
  try {
    const details = await fetchSeriesDetails(result);
    const loaded = renderSeriesSeasons(browser, details, () => retrySeriesDetails(result, browser, button));
    browser.dataset.loaded = String(loaded);
    browser.classList.remove("hidden");
    button.textContent = loaded ? "Hide seasons" : "Check seasons";
  } catch (error) {
    toast(error.message);
    button.textContent = "Select series";
  } finally {
    setBusy(button, false, button.textContent || "Select series");
  }
}

function fetchSeriesDetails(result) {
  return request("/api/series/details", {
    method: "POST",
    body: { item: result }
  });
}

async function retrySeriesDetails(result, container, seriesButton) {
  const retryButton = container.querySelector(".sync-retry");
  setBusy(retryButton, true);
  try {
    const details = await fetchSeriesDetails(result);
    const loaded = renderSeriesSeasons(container, details, () => retrySeriesDetails(result, container, seriesButton));
    container.dataset.loaded = String(loaded);
    seriesButton.textContent = loaded ? "Hide seasons" : "Check seasons";
  } catch (error) {
    toast(error.message);
    setBusy(retryButton, false, "Check again");
  }
}

function renderSeriesSeasons(container, details, retry) {
  container.innerHTML = "";
  const seasons = (details.seasons || []).filter((season) => season.episodeCount > 0);
  if (!seasons.length) {
    renderEmpty(container, "Episodes are still syncing", "Sonarr is refreshing this series. Check again in a moment.");
    const retryButton = document.createElement("button");
    retryButton.className = "secondary-button sync-retry";
    retryButton.type = "button";
    retryButton.textContent = "Check again";
    retryButton.addEventListener("click", retry);
    container.querySelector(".empty-state").append(retryButton);
    return false;
  }

  for (const season of seasons) {
    const disclosure = document.createElement("details");
    disclosure.className = "season-row";
    disclosure.innerHTML = `
      <summary>
        <span class="disclosure-icon" aria-hidden="true">›</span>
        <span class="season-copy">
          <strong></strong>
          <small></small>
        </span>
        <button class="season-download" type="button">Download season</button>
      </summary>
      <p class="season-feedback hidden" role="status"></p>
      <div class="episode-list"></div>
    `;
    disclosure.querySelector("strong").textContent = season.seasonNumber === 0 ? "Specials" : `Season ${season.seasonNumber}`;
    disclosure.querySelector("small").textContent = `${season.downloadedCount} of ${season.episodeCount} downloaded`;

    const seasonButton = disclosure.querySelector(".season-download");
    const seasonFeedback = disclosure.querySelector(".season-feedback");
    const seasonLabels = {
      downloaded: "Downloaded",
      downloading: "Downloading",
      needs_attention: "Needs attention",
      unavailable: "Unavailable"
    };
    const seasonIdleLabel = season.availability === "available"
      ? (season.downloadedCount > 0 || season.activeCount > 0 ? "Download missing" : "Download season")
      : seasonLabels[season.availability] || "Download season";
    seasonButton.textContent = seasonIdleLabel;
    if (season.availability !== "available") {
      seasonButton.disabled = true;
    }
    seasonButton.addEventListener("click", async (event) => {
      event.preventDefault();
      event.stopPropagation();
      const outcome = await searchSeriesScope(
        { seriesId: details.id, seasonNumber: season.seasonNumber },
        seasonButton,
        seasonIdleLabel,
        seasonFeedback
      );
      if (outcome && ["started", "searching", "downloading"].includes(outcome.status)) {
        for (const row of disclosure.querySelectorAll('.episode-row[data-availability="available"]')) {
          row.dataset.availability = "searching";
          row.querySelector(".episode-copy span").textContent = "Searching";
          row.querySelectorAll("button").forEach((childButton) => { childButton.disabled = true; });
        }
      }
    });

    const episodeList = disclosure.querySelector(".episode-list");
    for (const episode of season.episodes) {
      episodeList.append(createEpisodeRow(details.id, season.seasonNumber, episode));
    }
    container.append(disclosure);
  }
  return true;
}

function createEpisodeRow(seriesId, seasonNumber, episode) {
  const row = document.createElement("div");
  row.className = "episode-row";
  row.dataset.episodeNumber = episode.episodeNumber;
  row.dataset.availability = episode.availability;
  row.innerHTML = `
    <div class="episode-copy">
      <strong></strong>
      <span></span>
    </div>
    <div class="episode-actions">
      <button class="episode-options icon-action" type="button" title="Choose release" aria-label="Choose release">☷</button>
      <button class="episode-download icon-action" type="button" title="Download automatically" aria-label="Download automatically"></button>
    </div>
    <div class="release-list hidden"></div>
  `;
  row.querySelector(".episode-copy strong").textContent = `E${String(episode.episodeNumber).padStart(2, "0")} · ${episode.title}`;
  const availabilityLabels = {
    downloaded: "Downloaded",
    downloading: "Downloading",
    searching: "Searching",
    needs_attention: "Needs attention",
    available: "Available",
    unavailable: episode.monitored ? "Not aired" : "Not monitored"
  };
  row.querySelector(".episode-copy span").textContent = availabilityLabels[episode.availability] || "Available";

  const downloadButton = row.querySelector(".episode-download");
  downloadButton.textContent = episode.availability === "downloaded" ? "✓" : episode.availability === "needs_attention" ? "!" : "↓";
  downloadButton.title = availabilityLabels[episode.availability] || "Download automatically";
  downloadButton.setAttribute("aria-label", downloadButton.title);
  downloadButton.disabled = episode.availability !== "available";
  if (episode.availability === "available") {
    downloadButton.addEventListener("click", () => searchSeriesScope(
      { seriesId, episodeId: episode.id },
      downloadButton,
      "↓",
      null,
      row.querySelector(".episode-copy span")
    ));
  }

  const optionsButton = row.querySelector(".episode-options");
  optionsButton.disabled = episode.availability !== "available";
  optionsButton.addEventListener("click", () => loadEpisodeReleases(episode.id, row, optionsButton));
  return row;
}

async function searchSeriesScope(selection, button, idleLabel, feedback, statusElement) {
  setBusy(button, true);
  let outcome;
  try {
    const data = await request("/api/series/search", { method: "POST", body: selection });
    outcome = data;
    toast(data.message);
    if (feedback) {
      feedback.textContent = data.message;
      feedback.classList.remove("hidden", "warning");
      feedback.classList.toggle("warning", data.status === "partial");
    }
    if (statusElement) statusElement.textContent = {
      started: "Downloading",
      searching: "Searching",
      downloading: "Downloading",
      downloaded: "Downloaded",
      needs_attention: "Needs attention",
      unavailable: "Unavailable",
      not_found: "Available"
    }[data.status] || "Available";
  } catch (error) {
    toast(error.message);
    if (feedback) {
      feedback.textContent = error.message;
      feedback.classList.remove("hidden");
      feedback.classList.add("warning");
    }
  } finally {
    setBusy(button, false, idleLabel);
    if (outcome && ["started", "searching", "downloading", "downloaded", "needs_attention", "unavailable"].includes(outcome.status)) {
      button.disabled = true;
      if (!selection.episodeId) button.textContent = {
        started: "Downloading",
        searching: "Searching",
        downloading: "Downloading",
        downloaded: "Downloaded",
        needs_attention: "Needs attention",
        unavailable: "Unavailable"
      }[outcome.status];
    }
  }
  return outcome;
}

async function loadEpisodeReleases(episodeId, row, button) {
  const list = row.querySelector(".release-list");
  if (list.dataset.loaded === "true") {
    list.classList.toggle("hidden");
    setReleaseButtonState(button, list.classList.contains("hidden"));
    return;
  }

  setBusy(button, true);
  try {
    const data = await request(`/api/series/releases?episodeId=${encodeURIComponent(episodeId)}`);
    renderReleaseChoices(list, data.releases || [], {
      grabPath: "/api/series/grab",
      emptyMessage: "Sonarr did not receive any candidates for this episode."
    });
    list.dataset.loaded = "true";
    list.classList.remove("hidden");
    setReleaseButtonState(button, false);
  } catch (error) {
    toast(error.message);
    setReleaseButtonState(button, true);
  } finally {
    setBusy(button, false, button.textContent || "☷");
  }
}

function setReleaseButtonState(button, closed) {
  button.textContent = closed ? "☷" : "×";
  button.title = closed ? "Choose release" : "Hide releases";
  button.setAttribute("aria-label", button.title);
}

function renderReleaseChoices(container, releases, options) {
  container.innerHTML = "";
  if (!releases.length) {
    renderEmpty(container, "No releases found", options.emptyMessage);
    return;
  }

  for (const release of releases) {
    const choice = document.createElement("div");
    choice.className = `release-choice ${release.rejected ? "rejected" : ""}`;
    choice.innerHTML = `
      <div class="release-copy">
        <strong></strong>
        <div class="meta">
          <span class="pill recommended hidden">Recommended</span>
          <span class="pill quality"></span>
          <span class="pill codec hidden"></span>
          <span class="pill size"></span>
          <span class="pill seeders"></span>
          <span class="pill score hidden"></span>
          <span class="pill age hidden"></span>
          <span class="pill language hidden"></span>
          <span class="pill indexer"></span>
        </div>
        <small class="release-warning"></small>
      </div>
      <button class="release-download" type="button">Choose</button>
    `;
    choice.querySelector(".release-copy strong").textContent = release.title;
    choice.querySelector(".quality").textContent = release.quality;
    choice.querySelector(".recommended").classList.toggle("hidden", !release.recommended);
    choice.classList.toggle("recommended-release", release.recommended);
    const codec = choice.querySelector(".codec");
    codec.textContent = release.codec;
    codec.classList.toggle("hidden", !release.codec);
    choice.querySelector(".size").textContent = formatBytes(release.size);
    choice.querySelector(".seeders").textContent = `${release.seeders} seeders`;
    const score = choice.querySelector(".score");
    score.textContent = `Score ${release.customFormatScore}`;
    score.classList.toggle("hidden", !release.customFormatScore);
    const age = choice.querySelector(".age");
    age.textContent = formatReleaseAge(release.ageHours);
    age.classList.toggle("hidden", !release.ageHours);
    const language = choice.querySelector(".language");
    language.textContent = (release.languages || []).join(", ");
    language.classList.toggle("hidden", !(release.languages || []).length);
    choice.querySelector(".indexer").textContent = release.indexer;
    choice.querySelector(".release-warning").textContent = release.rejections.join(" · ");
    const chooseButton = choice.querySelector(".release-download");
    chooseButton.disabled = release.rejected;
    chooseButton.textContent = release.rejected ? "Rejected" : "Choose";
    if (!release.rejected) chooseButton.addEventListener("click", () => grabSelectedRelease(release.selectionId, chooseButton, options.grabPath));
    container.append(choice);
  }
}

function formatReleaseAge(hours) {
  if (!hours) return "";
  if (hours < 24) return `${Math.round(hours)}h old`;
  return `${Math.round(hours / 24)}d old`;
}

async function grabSelectedRelease(selectionId, button, grabPath) {
  setBusy(button, true);
  try {
    const data = await request(grabPath, { method: "POST", body: { selectionId } });
    const finalLabel = ["downloading", "searching"].includes(data.status)
      ? "Already downloading"
      : data.status === "downloaded" ? "Downloaded" : data.status === "needs_attention" ? "Needs attention" : "Sent";
    setBusy(button, false, finalLabel);
    button.disabled = true;
    toast(data.message);
    await loadDownloads({ quiet: true });
  } catch (error) {
    toast(error.message);
    setBusy(button, false, "Choose");
  }
}

async function addMedia(result, button, idleLabel = result.type === "series" ? "Request in Sonarr" : "Request in Radarr") {
  setBusy(button, true);
  try {
    const data = await request("/api/media/add", {
      method: "POST",
      body: {
        type: result.type,
        item: result
      }
    });
    toast(data.message || (data.status === "started" ? "Download started." : "Search finished."));
    await loadDownloads();
  } catch (error) {
    toast(error.message);
  } finally {
    setBusy(button, false, idleLabel);
  }
}

async function loadDownloads() {
  if (!state.token) return;
  if (state.downloadsLoading) return;
  state.downloadsLoading = true;
  const options = typeof arguments[0] === "object" ? arguments[0] : {};
  if (!options.quiet) els.downloadsStatus.textContent = "Refreshing...";
  try {
    const data = await request("/api/activity");
    renderActivity(data.activity || []);
  } catch (error) {
    showError(els.downloadsStatus, error.message);
    if (error.status === 401) {
      state.token = "";
      localStorage.removeItem("plexFlowToken");
      renderAuthState();
    }
  } finally {
    state.downloadsLoading = false;
  }
}

function syncDownloadsPolling() {
  const shouldPoll = Boolean(state.token) && state.activeView === "downloadsView" && !document.hidden;
  if (shouldPoll && !state.downloadsPollTimer) {
    state.downloadsPollTimer = window.setInterval(() => loadDownloads({ quiet: true }), state.downloadsPollMs);
  }
  if (!shouldPoll && state.downloadsPollTimer) {
    window.clearInterval(state.downloadsPollTimer);
    state.downloadsPollTimer = null;
  }
}

async function applyReleaseRules() {
  setBusy(els.releaseRulesButton, true);
  els.releaseRulesStatus.textContent = "Updating Radarr and Sonarr...";
  try {
    const data = await request("/api/setup/release-rules", {
      method: "POST"
    });
    const radarrCount = data.radarr?.updatedQualities?.length || 0;
    const sonarrCount = data.sonarr?.updatedQualities?.length || 0;
    const indexerCount = (data.radarr?.updatedIndexers?.length || 0) + (data.sonarr?.updatedIndexers?.length || 0);
    els.releaseRulesStatus.textContent = `Updated ${radarrCount + sonarrCount} quality caps and ${indexerCount} torrent indexers.`;
    toast(`Release rules applied. Minimum seeders: ${data.minimumSeeders}`);
    await loadSetupStatus();
  } catch (error) {
    showError(els.releaseRulesStatus, error.message);
    toast(error.message);
  } finally {
    setBusy(els.releaseRulesButton, false, "Apply rules");
  }
}

async function loadSetupStatus() {
  els.stackStatus.textContent = "Checking services and indexers...";
  els.healthList.innerHTML = "";
  try {
    const data = await request("/api/setup/status");
    const rows = [
      ...(data.services || []).map((service) => ({ name: service.name, ok: service.ok, detail: service.version || "Connected" })),
      ...(data.indexers || []).map((indexer) => ({ name: `Indexer · ${indexer.name}`, ok: indexer.enabled && indexer.healthy, detail: !indexer.enabled ? "Disabled" : indexer.healthy ? "Healthy" : "Warning" }))
    ];
    for (const row of rows) {
      const element = document.createElement("div");
      element.className = "health-row";
      element.innerHTML = `<span></span><span class="health-state"></span>`;
      element.querySelector("span").textContent = row.name;
      const stateElement = element.querySelector(".health-state");
      stateElement.textContent = row.detail;
      stateElement.classList.toggle("warning", !row.ok);
      els.healthList.append(element);
    }
    const policy = data.policy?.[0];
    els.releaseRulesStatus.textContent = policy
      ? `Minimum ${policy.minimumSeeders} seeders · ratio ${policy.seedRatio ?? "client default"} · ${policy.seedTime ?? "default"} min seed time`
      : "Release policy unavailable";
    els.stackStatus.textContent = data.warnings?.length ? data.warnings.join(" · ") : "All configured services are reachable.";
    els.stackStatus.classList.toggle("error", Boolean(data.warnings?.length));
  } catch (error) {
    showError(els.stackStatus, error.message);
  }
}

function renderActivity(items) {
  const openGroups = new Set(
    [...els.downloadsList.querySelectorAll("details[open][data-group-id]")].map((item) => item.dataset.groupId)
  );
  els.downloadsList.innerHTML = "";
  if (!items.length) {
    els.downloadsStatus.textContent = `No recent activity. Auto-refreshing every ${Math.round(state.downloadsPollMs / 1000)}s.`;
    renderEmpty(els.downloadsList, "Nothing in progress", "Searches, transfers, imports, and failures will appear here.");
    return;
  }

  const activeCount = items.filter((item) => ["downloading", "importing", "attention"].includes(item.phase)).length;
  els.downloadsStatus.textContent = `${activeCount} active or attention item${activeCount === 1 ? "" : "s"}. Auto-refreshing every ${Math.round(state.downloadsPollMs / 1000)}s.`;

  for (const activity of items) {
    if (activity.type === "season" && Array.isArray(activity.children)) {
      renderSeasonActivity(activity, openGroups.has(activity.id));
      continue;
    }
    const item = document.createElement("article");
    item.className = `download-item phase-${activity.phase || "unknown"}`;
    item.innerHTML = `
      <h2 class="item-title"></h2>
      <div class="activity-summary">
        <span class="phase-label"></span>
        <span class="activity-source"></span>
      </div>
      <div class="activity-controls hidden"></div>
      <div class="progress-track"><div class="progress-fill"></div></div>
      <div class="meta">
        <span class="pill percent"></span>
        <span class="pill state"></span>
        <span class="pill speed"></span>
        <span class="pill eta"></span>
      </div>
      <p class="activity-message hidden"></p>
    `;
    item.querySelector(".item-title").textContent = activity.title;
    item.querySelector(".phase-label").textContent = formatPhase(activity.phase);
    const itemCount = activity.itemCount > 1 ? ` · ${activity.itemCount} episodes` : "";
    item.querySelector(".activity-source").textContent = `${activity.source || "Plex Flow"} · ${activity.mediaType === "series" ? "Series" : "Movie"}${itemCount}`;
    const showProgress = ["downloading", "importing"].includes(activity.phase);
    item.querySelector(".progress-track").classList.toggle("hidden", !showProgress);
    item.querySelector(".progress-fill").style.width = `${Math.max(0, Math.min(100, activity.progress || 0))}%`;
    item.querySelector(".percent").textContent = `${activity.progress || 0}%`;
    item.querySelector(".percent").classList.toggle("hidden", !showProgress);
    item.querySelector(".state").textContent = activity.status || activity.phase || "unknown";
    item.querySelector(".speed").textContent = `${formatBytes(activity.speed)}/s`;
    item.querySelector(".speed").classList.toggle("hidden", !activity.speed);
    item.querySelector(".eta").textContent = formatEta(activity.eta);
    item.querySelector(".eta").classList.toggle("hidden", !showProgress || !activity.eta);
    const message = item.querySelector(".activity-message");
    message.textContent = activity.message || "";
    message.classList.toggle("hidden", !activity.message);
    if (activity.controllable && activity.hash) renderActivityControls(item.querySelector(".activity-controls"), activity);
    els.downloadsList.append(item);
  }
}

function renderSeasonActivity(activity, wasOpen) {
  const group = document.createElement("details");
  group.className = `download-item season-activity-group phase-${activity.phase || "unknown"}`;
  group.dataset.groupId = activity.id;
  group.open = wasOpen;
  group.innerHTML = `
    <summary>
      <span class="activity-disclosure" aria-hidden="true">›</span>
      <span class="season-activity-copy">
        <strong class="item-title"></strong>
        <span class="activity-source"></span>
      </span>
      <span class="phase-label"></span>
      <span class="activity-controls hidden"></span>
    </summary>
    <div class="progress-track"><div class="progress-fill"></div></div>
    <div class="meta season-activity-meta">
      <span class="pill percent"></span>
      <span class="pill state"></span>
      <span class="pill speed"></span>
      <span class="pill eta"></span>
    </div>
    <div class="season-activity-children"></div>
  `;
  group.querySelector(".item-title").textContent = activity.title;
  group.querySelector(".activity-source").textContent = `${activity.downloadedCount || 0} downloaded · ${activity.activeCount || 0} active · ${activity.missingCount || 0} missing`;
  group.querySelector(".phase-label").textContent = formatPhase(activity.phase);
  group.querySelector(".progress-fill").style.width = `${Math.max(0, Math.min(100, activity.progress || 0))}%`;
  group.querySelector(".percent").textContent = `${activity.progress || 0}% season`;
  group.querySelector(".state").textContent = activity.status;
  group.querySelector(".speed").textContent = `${formatBytes(activity.speed)}/s`;
  group.querySelector(".speed").classList.toggle("hidden", !activity.speed);
  group.querySelector(".eta").textContent = activity.eta ? `${formatEta(activity.eta)}${activity.etaIsLowerBound ? "+" : ""}` : "ETA pending";
  group.querySelector(".eta").classList.toggle("hidden", !activity.eta);
  if (activity.controllable) renderActivityControls(group.querySelector(".activity-controls"), activity);

  const children = group.querySelector(".season-activity-children");
  for (const child of activity.children) children.append(createActivityChild(child));
  els.downloadsList.append(group);
}

function createActivityChild(activity) {
  if (activity.type === "episode-transfers" && activity.transfers?.length > 1) {
    return createEpisodeTransferGroup(activity);
  }
  const child = document.createElement("div");
  child.className = `activity-child phase-${activity.phase || "unknown"}`;
  child.innerHTML = `
    <div class="activity-child-copy">
      <strong></strong>
    </div>
    <div class="progress-track"><div class="progress-fill"></div></div>
    <div class="meta">
      <span class="pill percent"></span>
      <span class="pill state"></span>
      <span class="pill speed"></span>
    </div>
    <div class="activity-controls hidden"></div>
  `;
  child.querySelector("strong").textContent = activity.itemCount > 1
    ? `Season pack · ${activity.itemCount} episodes`
    : activity.displayTitle || activity.title;
  child.querySelector(".progress-fill").style.width = `${Math.max(0, Math.min(100, activity.progress || 0))}%`;
  child.querySelector(".percent").textContent = `${activity.progress || 0}%`;
  child.querySelector(".state").textContent = activity.status || activity.phase;
  child.querySelector(".speed").textContent = `${formatBytes(activity.speed)}/s`;
  child.querySelector(".speed").classList.toggle("hidden", !activity.speed);
  if (activity.controllable && activity.hash) renderActivityControls(child.querySelector(".activity-controls"), activity);
  if (activity.deletable && activity.episodeFileId) renderCompletedEpisodeControl(child.querySelector(".activity-controls"), activity);
  return child;
}

function createEpisodeTransferGroup(activity) {
  const group = document.createElement("details");
  group.className = `activity-child episode-transfer-group phase-${activity.phase || "unknown"}`;
  group.innerHTML = `
    <summary>
      <span class="activity-disclosure" aria-hidden="true">›</span>
      <strong></strong>
      <span class="pill transfer-count"></span>
      <span class="pill percent"></span>
      <span class="activity-controls hidden"></span>
    </summary>
    <div class="episode-transfer-list"></div>
  `;
  group.querySelector("strong").textContent = activity.displayTitle || activity.title;
  group.querySelector(".transfer-count").textContent = `${activity.transfers.length} transfers`;
  group.querySelector(".percent").textContent = `${activity.progress || 0}%`;
  if (activity.controllable && activity.hashes?.length) renderActivityControls(group.querySelector(".activity-controls"), activity);

  const list = group.querySelector(".episode-transfer-list");
  activity.transfers.forEach((transfer, index) => {
    const row = document.createElement("div");
    row.className = `episode-transfer phase-${transfer.phase || "unknown"}`;
    row.innerHTML = `
      <strong></strong>
      <div class="progress-track"><div class="progress-fill"></div></div>
      <div class="meta">
        <span class="pill percent"></span>
        <span class="pill state"></span>
        <span class="pill speed"></span>
      </div>
      <div class="activity-controls hidden"></div>
    `;
    row.querySelector("strong").textContent = `Transfer ${index + 1}`;
    row.querySelector(".progress-fill").style.width = `${Math.max(0, Math.min(100, transfer.progress || 0))}%`;
    row.querySelector(".percent").textContent = `${transfer.progress || 0}%`;
    row.querySelector(".state").textContent = transfer.status || transfer.phase;
    row.querySelector(".speed").textContent = `${formatBytes(transfer.speed)}/s`;
    row.querySelector(".speed").classList.toggle("hidden", !transfer.speed);
    if (transfer.controllable && transfer.hash) renderActivityControls(row.querySelector(".activity-controls"), transfer);
    list.append(row);
  });
  return group;
}

function renderCompletedEpisodeControl(container, activity) {
  const remove = document.createElement("button");
  remove.className = "activity-control activity-remove icon-action";
  remove.type = "button";
  remove.textContent = "×";
  remove.title = "Delete completed episode";
  remove.setAttribute("aria-label", remove.title);
  remove.addEventListener("click", async () => {
    if (!window.confirm(`Delete ${activity.displayTitle || activity.title} from the Plex library?`)) return;
    remove.disabled = true;
    try {
      const data = await request("/api/series/episode-file/delete", {
        method: "POST",
        body: { episodeFileId: activity.episodeFileId }
      });
      toast(data.message);
      await loadDownloads({ quiet: true });
    } catch (error) {
      toast(error.message);
      remove.disabled = false;
    }
  });
  container.append(remove);
  container.classList.remove("hidden");
}

function renderActivityControls(container, activity) {
  const paused = /paused|stopped/i.test(activity.torrentState || activity.status || "");
  const hashes = activity.hashes?.length ? activity.hashes : activity.hash;
  const toggle = document.createElement("button");
  toggle.className = "activity-control icon-action";
  toggle.type = "button";
  toggle.textContent = paused ? "▶" : "Ⅱ";
  toggle.title = paused ? "Resume download" : "Pause download";
  toggle.setAttribute("aria-label", toggle.title);
  toggle.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    controlActivity(hashes, paused ? "resume" : "pause", container);
  });

  const remove = document.createElement("button");
  remove.className = "activity-control activity-remove icon-action";
  remove.type = "button";
  remove.textContent = "×";
  remove.title = "Remove download and files";
  remove.setAttribute("aria-label", remove.title);
  remove.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (window.confirm(`Remove ${activity.title} and its downloaded files?`)) controlActivity(hashes, "remove", container);
  });
  container.append(toggle, remove);
  container.classList.remove("hidden");
}

async function controlActivity(hashInput, action, container) {
  const buttons = container.querySelectorAll("button");
  buttons.forEach((button) => { button.disabled = true; });
  try {
    const body = Array.isArray(hashInput) ? { hashes: hashInput, action } : { hash: hashInput, action };
    const data = await request("/api/activity/control", { method: "POST", body });
    toast(data.message);
    await loadDownloads({ quiet: true });
  } catch (error) {
    toast(error.message);
    buttons.forEach((button) => { button.disabled = false; });
  }
}

function formatPhase(phase) {
  return {
    downloading: "Downloading",
    importing: "Importing",
    ready: "Ready",
    attention: "Needs attention",
    seeding: "Seeding"
  }[phase] || "Queued";
}

function renderEmpty(container, title, body) {
  const item = document.createElement("article");
  item.className = "empty-state";
  item.innerHTML = `
    <strong></strong>
    <span></span>
  `;
  item.querySelector("strong").textContent = title;
  item.querySelector("span").textContent = body;
  container.append(item);
}

async function request(path, options = {}) {
  const apiUrl = options.apiUrl || state.apiUrl;
  const headers = { "Content-Type": "application/json" };
  if (options.auth !== false && state.token) headers.Authorization = `Bearer ${state.token}`;
  const controller = new AbortController();
  const timeoutMs = ["/api/media/add", "/api/series/search"].includes(path) ? 60000 : path.includes("/releases") ? 45000 : 30000;
  const timeout = window.setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    response = await fetch(`${apiUrl}${path}`, {
      method: options.method || "GET",
      headers,
      body: options.body ? JSON.stringify(options.body) : undefined,
      signal: controller.signal
    });
  } catch (error) {
    if (error.name === "AbortError") throw new Error("The server took too long to respond. Try again.");
    throw error;
  } finally {
    window.clearTimeout(timeout);
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 401 && options.auth !== false) {
      state.token = "";
      localStorage.removeItem("plexFlowToken");
      renderAuthState();
    }
    const error = new Error(data.error || "Request failed");
    error.status = response.status;
    throw error;
  }
  return data;
}

function setBusy(button, busy, label) {
  if (!button) return;
  if (busy) {
    button.dataset.idleLabel = button.textContent;
    button.textContent = "";
  } else {
    button.textContent = label ?? button.dataset.idleLabel ?? button.textContent;
    delete button.dataset.idleLabel;
  }
  button.disabled = busy;
  button.classList.toggle("is-busy", busy);
}

function showError(element, message) {
  element.textContent = message;
  element.classList.add("error");
  setTimeout(() => element.classList.remove("error"), 2500);
}

function toast(message) {
  els.toast.textContent = message;
  els.toast.classList.remove("hidden");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => els.toast.classList.add("hidden"), 2400);
}

function normalizeApiUrl(value) {
  return value.trim().replace(/\/+$/, "");
}

function formatBytes(value = 0) {
  if (!value) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let size = Number(value);
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${size.toFixed(size >= 10 || unit === 0 ? 0 : 1)} ${units[unit]}`;
}

function formatEta(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0 || seconds >= 8640000) return "ETA unknown";
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  return `${Math.round(seconds / 3600)}h`;
}

function registerServiceWorker() {
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js", { updateViaCache: "none" }).catch(() => {});
  }
}
