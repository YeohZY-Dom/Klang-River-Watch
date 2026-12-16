(() => {
  "use strict";

  const STORAGE_KEY = "klangRiverWatchReports";
  const DEV_SESSION_KEY = "klangRiverWatchDeveloper";
  const DEV_AUTH = {
    username: "krw-dev",
    passwordSha256: "82341d32cfef5a6dc2f74f3ce06aad24d11d5889bf692512ffb3e8b6fbbee0f2"
  };
  const CONTACT_EMAIL_SWITCHOVER = new Date("2027-01-10T00:00:00+08:00").getTime();
  // To change the passphrase, generate a SHA-256 hex digest and replace passwordSha256.
  // Example: printf %s 'NEW_PASSPHRASE' | shasum -a 256

  const $ = (id) => document.getElementById(id);
  const mainPanel = $("tab-home").parentElement;
  ["tab-events", "tab-pollution"].forEach((id) => {
    const panel = $(id);
    if (panel && panel.parentElement !== mainPanel) mainPanel.appendChild(panel);
  });
  let reports = [];
  let sessionCount = 0;
  let selectedReportId = null;
  let currentReportPhotoDataUrl = "";
  let activeAfterPhoto = "";
  let hotspotMap = null;
  let pickerMap = null;
  let pickerMarker = null;
  let hotspotMarkers = [];
  let activeSeverityAssessment = null;
  let lastAutomaticSeverityAssessment = null;
  let manualSeveritySelected = null;
  let jurisdictionOverride = null;
  let latestAnalysisId = 0;
  let photoSelectionId = 0;
  let currentPhotoWorkPromise = null;
  let currentPhotoSubmitted = false;
  let currentPhotoFileSize = 0;
  let currentPhotoAspectRatio = 1;
  let rawFile = null;
  let currentPreviewObjectUrl = "";

  const isDeveloperAuthenticated = () => sessionStorage.getItem(DEV_SESSION_KEY) === "active";

  function updateDeveloperControls() {
    const active = isDeveloperAuthenticated();
    $("btn-reset-demo").hidden = !active;
    $("btn-delete-report").hidden = !active;
    $("dev-vision-settings").hidden = !active;
    if (!active) $("dev-vision-api-key").value = "";
    $("btn-dev-sign-in").textContent = active ? "Dev Mode Active • Sign Out" : "Developer Sign In";
    updateVisionKeyStatus();
  }

  function updateVisionKeyStatus() {
    let configured = false;
    try { configured = Boolean(localStorage.getItem("krwVisionApiKey")); } catch (error) { /* Use local mode if storage is unavailable. */ }
    $("dev-vision-key-status").textContent = configured ? "Cloud evaluation is configured. The saved key is not displayed." : "Local photo evaluation is active; add a key to enable cloud evaluation.";
  }

  async function sha256Hex(text) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  }

  function loadReports() {
    try {
      const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]");
      reports = Array.isArray(parsed) ? parsed.map((report) => {
        const category = ["industrial-discharge", "construction-silt", "floating-trash", "sewage-overflow", "bank-dumping"].includes(report.category)
          ? report.category
          : report.category === "water-pollution" ? "industrial-discharge"
            : report.category === "coastal-trash" ? "bank-dumping" : "floating-trash";
        const legacySource = report.severitySource || report.aiSource;
        const legacyFields = Object.fromEntries(Object.entries(report).filter(([key]) => key !== "aiSource" && key !== "aiReason"));
        return {
          ...legacyFields,
          category,
          severitySource: legacySource === "manual" || legacySource === "manual-override" ? "manual" : "auto-pixel",
          severityReason: report.severityReason || report.aiReason || "Automatic severity estimate from the attached photo."
        };
      }) : [];
    } catch (error) { reports = []; }
  }

  function showStorageWarning(message) {
    const activeDialog = document.querySelector("dialog[open]");
    let warning = activeDialog?.querySelector(".storage-warning-inline");
    if (activeDialog && !warning) {
      warning = document.createElement("p");
      warning.className = "storage-warning storage-warning-inline";
      warning.setAttribute("role", "status");
      warning.setAttribute("aria-live", "polite");
      activeDialog.appendChild(warning);
    }
    if (!warning) warning = $("storage-warning");
    warning.textContent = message;
    warning.hidden = false;
    window.clearTimeout(window.storageWarningTimer);
    window.storageWarningTimer = window.setTimeout(() => { warning.hidden = true; }, 9000);
  }

  function setLocalStorageSafely(key, value) {
    try {
      localStorage.setItem(key, value);
      return true;
    } catch (error) {
      const quotaReached = error?.name === "QuotaExceededError" || error?.name === "NS_ERROR_DOM_QUOTA_REACHED" || error?.code === 22 || error?.code === 1014;
      showStorageWarning(quotaReached
        ? "This browser's storage is full, so your latest report or photo may not be saved on this device. Try removing older reports or using a smaller photo."
        : "This browser could not save your latest changes. Check its storage settings and try again.");
      return false;
    }
  }

  function saveReports() { return setLocalStorageSafely(STORAGE_KEY, JSON.stringify(reports)); }
  function deleteReport(id) {
    if (!isDeveloperAuthenticated()) return;
    reports = reports.filter((report) => report.id !== id);
    saveReports();
  }
  function resetDemoData() {
    if (!isDeveloperAuthenticated()) return;
    reports = []; saveReports();
  }

  function haversineMeters(a, b) {
    const rad = (value) => value * Math.PI / 180;
    const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
    const lat1 = rad(a.lat), lat2 = rad(b.lat);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
    return 6371000 * 2 * Math.asin(Math.sqrt(h));
  }

  function getCriticalReports() {
    const uncleaned = reports.filter((report) => report.status === "dirty");
    return uncleaned.filter((report) => uncleaned.filter((other) => other.id !== report.id && haversineMeters(report, other) <= 500).length >= 2);
  }

  function getConcentrationReports() {
    return reports.filter((report) => report.status === "dirty" && reports.filter((other) => other.status === "dirty" && haversineMeters(report, other) <= 500).length >= 3);
  }

  function formatPublished(value) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "Date unavailable";
    return new Intl.DateTimeFormat("en-MY", { timeZone: "Asia/Kuala_Lumpur", day: "2-digit", month: "short", year: "numeric", hour: "numeric", minute: "2-digit", hour12: true }).format(date);
  }

  function severityColor(report) {
    if (report.status === "cleaned") return "#16a34a";
    if (Number(report.severity) <= 2) return "#eab308";
    if (Number(report.severity) === 3) return "#f97316";
    return "#dc2626";
  }

  function markerElement(report) {
    const element = document.createElement("span");
    element.className = "map-report-marker";
    Object.assign(element.style, { background: severityColor(report) });
    return element;
  }

  function severityLabel(severity) {
    return ["", "Low", "Minor", "Moderate", "High", "Critical"][severity] || "Unrated";
  }

  function detectJurisdiction(lat, lng) {
    if (lat == null || lng == null || String(lat).trim() === "" || String(lng).trim() === "") return null;
    lat = Number(lat);
    lng = Number(lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
    const klBoundary = [
      [101.637, 3.135], [101.662, 3.105], [101.678, 3.076], [101.715, 3.058],
      [101.755, 3.085], [101.752, 3.165], [101.720, 3.235], [101.665, 3.240],
      [101.622, 3.190], [101.637, 3.135]
    ];
    let inside = false;
    for (let i = 0, j = klBoundary.length - 1; i < klBoundary.length; j = i++) {
      const [xi, yi] = klBoundary[i];
      const [xj, yj] = klBoundary[j];
      const crosses = ((yi > lat) !== (yj > lat)) && (lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi);
      if (crosses) inside = !inside;
    }
    return inside ? "WP Kuala Lumpur" : "Selangor";
  }

  function renderJurisdictionIndicator(lat = $("report-lat").value, lng = $("report-lng").value) {
    const jurisdiction = detectJurisdiction(lat, lng);
    const indicator = $("report-jurisdiction");
    const status = $("report-jurisdiction-status");
    if (!jurisdiction) {
      if (indicator) indicator.hidden = true;
      if (status) status.textContent = "Pin a location on the map or use GPS to detect Selangor vs. WP Kuala Lumpur and load the matching reporting steps.";
      renderGovernmentContacts($("report-category").value, $("report-government-contacts"), null);
      return;
    }
    const activeJurisdiction = jurisdictionOverride || jurisdiction;
    if (indicator) {
      indicator.textContent = activeJurisdiction;
      indicator.hidden = false;
    }
    if (status) status.textContent = "Detected jurisdiction:";
    renderGovernmentContacts($("report-category").value, $("report-government-contacts"), activeJurisdiction, true);
  }

  function circlePolygon(report, segments = 64) {
    const ring = [];
    for (let i = 0; i <= segments; i++) {
      const angle = i / segments * 360 * Math.PI / 180;
      const distance = 500 / 6371000;
      const lat1 = report.lat * Math.PI / 180, lng1 = report.lng * Math.PI / 180;
      const lat2 = Math.asin(Math.sin(lat1) * Math.cos(distance) + Math.cos(lat1) * Math.sin(distance) * Math.cos(angle));
      const lng2 = lng1 + Math.atan2(Math.sin(angle) * Math.sin(distance) * Math.cos(lat1), Math.cos(distance) - Math.sin(lat1) * Math.sin(lat2));
      ring.push([lng2 * 180 / Math.PI, lat2 * 180 / Math.PI]);
    }
    return { type: "Feature", geometry: { type: "Polygon", coordinates: [ring] }, properties: {} };
  }

  function addKlangRiverHighlight(map) {
    map.addSource("klang-river-full", {
      type: "geojson",
      data: "./klang-river.geojson",
      tolerance: 0
    });
    const filter = ["any", ["==", ["geometry-type"], "LineString"], ["==", ["geometry-type"], "MultiLineString"]];
    const riverLayers = [
      { id: "klang-river-real-glow", type: "line", source: "klang-river-full", minzoom: 0, maxzoom: 24, filter, layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#06b6d4", "line-opacity": 0.4, "line-width": 11 } },
      { id: "klang-river-real-core", type: "line", source: "klang-river-full", minzoom: 0, maxzoom: 24, filter, layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#0284c7", "line-opacity": 0.95, "line-width": 4.5 } }
    ];
    riverLayers.forEach((layer) => {
      if (!map.getLayer(layer.id)) map.addLayer(layer);
    });
  }

  function addConcentrationLayer() {
    if (!hotspotMap || hotspotMap.getSource("concentration-zones")) return;
    hotspotMap.addSource("concentration-zones", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
    hotspotMap.addLayer({ id: "concentration-zones-fill", type: "fill", source: "concentration-zones", paint: { "fill-color": "#dc2626", "fill-opacity": 0.22 } });
    hotspotMap.addLayer({ id: "concentration-zones-outline", type: "line", source: "concentration-zones", paint: { "line-color": "#b91c1c", "line-width": 2.5, "line-dasharray": [2, 1] } });
  }

  function initMaps() {
    if (!window.maplibregl) return;
    hotspotMap = new maplibregl.Map({ container: "google-hotspot-map", style: "https://tiles.openfreemap.org/styles/liberty", center: [101.640, 3.107], zoom: 11 });
    pickerMap = new maplibregl.Map({ container: "google-picker-map", style: "https://tiles.openfreemap.org/styles/liberty", center: [101.640, 3.107], zoom: 11 });
    pickerMap.on("click", (event) => { setLocationMode("manual"); setPickerPosition(event.lngLat.lat, event.lngLat.lng, false); });
    pickerMap.on("load", () => addKlangRiverHighlight(pickerMap));
    hotspotMap.on("load", () => {
      addKlangRiverHighlight(hotspotMap);
      addConcentrationLayer();
      renderHotspotMap();
    });
  }

  function renderHotspotMap() {
    const filter = $("filter-status").value;
    renderLoggedEntries(filter);
    if (!hotspotMap) return;
    hotspotMarkers.forEach((marker) => marker.remove()); hotspotMarkers = [];
    reports.forEach((report) => {
      if (filter !== "all" && report.status !== filter) return;
      const marker = new maplibregl.Marker({ element: markerElement(report) }).setLngLat([Number(report.lng), Number(report.lat)]).addTo(hotspotMap);
      marker.getElement().addEventListener("click", () => openHotspotDialog(report));
      hotspotMarkers.push(marker);
    });
    const data = { type: "FeatureCollection", features: getConcentrationReports().map((report) => circlePolygon(report)) };
    const source = hotspotMap.getSource("concentration-zones");
    if (source) source.setData(data);
  }

  function renderLoggedEntries(filter = $("filter-status").value) {
    const list = $("logged-entries-list");
    if (!list) return;
    const visibleReports = reports.filter((report) => filter === "all" || report.status === filter);
    $("logged-entries-count").textContent = String(visibleReports.length);
    list.replaceChildren();
    if (!visibleReports.length) {
      const empty = document.createElement("p");
      empty.className = "logged-entries-empty";
      empty.textContent = filter === "all" ? "No reports have been logged yet." : `No ${filter} reports found.`;
      list.appendChild(empty);
      return;
    }
    visibleReports.slice().sort((a, b) => new Date(b.timestamp || b.datePublished || 0) - new Date(a.timestamp || a.datePublished || 0)).forEach((report) => {
      const card = document.createElement("article");
      card.className = "logged-entry-card";
      const openButton = document.createElement("button");
      openButton.type = "button";
      openButton.className = "logged-entry-open";
      openButton.setAttribute("aria-label", `Open ${categoryLabel(report.category || "floating-trash")} report, severity ${report.severity}, ${report.status}`);

      const topRow = document.createElement("span");
      topRow.className = "logged-entry-top-row";
      const badge = document.createElement("span");
      badge.className = `logged-entry-severity ${report.status === "cleaned" ? "is-cleaned" : severityClass(report.severity)}`;
      badge.textContent = `${report.severity || "?"} ${severityLabel(Number(report.severity))}`;
      const status = document.createElement("span");
      status.className = `entry-status-pill ${report.status === "cleaned" ? "is-cleaned" : "is-dirty"}`;
      status.textContent = report.status === "cleaned" ? "Cleaned" : "Dirty";
      topRow.append(badge, status);

      const type = document.createElement("span");
      type.className = "logged-entry-type";
      type.textContent = `Pollution Type · ${categoryLabel(report.category || "floating-trash")}`;
      const jurisdiction = document.createElement("span");
      jurisdiction.className = "jurisdiction-pill logged-entry-jurisdiction";
      jurisdiction.textContent = detectJurisdiction(report.lat, report.lng);
      const date = document.createElement("span");
      date.className = "logged-entry-date";
      date.textContent = `Date published · ${formatPublished(report.timestamp || report.datePublished)}`;
      const jurisdictionName = detectJurisdiction(report.lat, report.lng);
      jurisdiction.textContent = jurisdictionName || "Location unavailable";
      openButton.append(topRow, type, jurisdiction, date);
      openButton.addEventListener("click", () => {
        const center = [Number(report.lng), Number(report.lat)];
        if (hotspotMap) hotspotMap.flyTo({ center, zoom: 15 });
        openHotspotDialog(report);
      });
      const contactsDetails = document.createElement("details");
      contactsDetails.className = "logged-entry-guidance-details";
      const contactsSummary = document.createElement("summary");
      contactsSummary.textContent = "Matching reporting measures";
      const contacts = document.createElement("div");
      contacts.className = "government-contacts logged-entry-contacts";
      renderGovernmentContacts(report.category || "floating-trash", contacts, jurisdictionName);
      contactsDetails.append(contactsSummary, contacts);
      card.append(openButton, contactsDetails);
      list.appendChild(card);
    });
  }

  function severityClass(severity) {
    const score = Number(severity);
    return score <= 2 ? "is-low" : score === 3 ? "is-moderate" : "is-high";
  }

  function setLocationMode(mode) {
    const manual = mode === "manual";
    $("btn-location-gps").setAttribute("aria-pressed", String(!manual));
    $("btn-location-map").setAttribute("aria-pressed", String(manual));
  }

  function setPickerPosition(lat, lng, fly = true) {
    lat = Number(lat); lng = Number(lng);
    jurisdictionOverride = null;
    $("report-lat").value = lat.toFixed(5); $("report-lng").value = lng.toFixed(5);
    renderJurisdictionIndicator(lat, lng);
    if (!pickerMap) return;
    const position = [lng, lat];
    if (!pickerMarker) {
      pickerMarker = new maplibregl.Marker({ draggable: true, color: "#dc2626" }).setLngLat(position).addTo(pickerMap);
      pickerMarker.on("dragend", () => { const point = pickerMarker.getLngLat(); setPickerPosition(point.lat, point.lng, false); });
    } else pickerMarker.setLngLat(position);
    if (fly) pickerMap.flyTo({ center: position, zoom: 16 });
  }

  function drawPickerMarker() {
    const lat = Number.parseFloat($("report-lat").value), lng = Number.parseFloat($("report-lng").value);
    jurisdictionOverride = null;
    if (Number.isFinite(lat) && Number.isFinite(lng)) setPickerPosition(lat, lng, true);
    else renderJurisdictionIndicator();
  }

  function getActiveContactEmail(now = new Date()) {
    return now.getTime() < CONTACT_EMAIL_SWITCHOVER
      ? "dominiqueyeoh@gmail.com"
      : "krw-developers@gmail.com";
  }

  function renderContactMessage() {
    const activeEmail = getActiveContactEmail();
    $("contact-message").innerHTML = `If you have any questions/feedback to give to us, don't hesitate to reach out! You can reach out via this email: <a href="mailto:${activeEmail}">${activeEmail}</a>.`;
  }

  function switchTab(name) {
    if (!["home", "map", "report", "dashboard", "events", "pollution", "contact"].includes(name)) return;
    document.body.dataset.activeTab = name;
    document.querySelectorAll('[role="tab"]').forEach((button) => button.setAttribute("aria-selected", String(button.dataset.tab === name)));
    ["home", "map", "report", "dashboard", "events", "pollution", "contact"].forEach((key) => $("tab-" + key).hidden = key !== name);
    const activePanel = $("tab-" + name);
    activePanel.classList.remove("is-entering");
    requestAnimationFrame(() => {
      activePanel.classList.add("is-entering");
      if (name === "map") { hotspotMap?.resize(); renderHotspotMap(); }
      if (name === "report") pickerMap?.resize();
    });
    if (name === "events") {
      const video = document.querySelector(".event-card-media");
      if (video) {
        video.muted = true;
        video.play().catch(() => {});
      }
    }
    if (name === "dashboard") updateDashboard();
    if (name === "contact") renderContactMessage();
  }

  function readFileAsDataUrl(file) {
    if (!file) return Promise.resolve("");
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => reject(new Error("Could not read that image.")); reader.readAsDataURL(file);
    });
  }

  function readFileAsDataUrlWithTimeout(file, timeoutMs = 1000) {
    let timerId;
    const timeout = new Promise((resolve) => {
      timerId = window.setTimeout(() => resolve(""), timeoutMs);
    });
    return Promise.race([readFileAsDataUrl(file).catch(() => ""), timeout]).finally(() => window.clearTimeout(timerId));
  }

  async function decodePhotoBitmap(file) {
    let dataUrl = "";
    const decodeAttempt = (async () => {
      if (typeof createImageBitmap === "function") {
        try {
          const bitmap = await createImageBitmap(file);
          return { drawable: bitmap, width: bitmap.width, height: bitmap.height, bitmap, dataUrl };
        } catch (error) {
          console.warn("Photo bitmap decode fallback:", error);
        }
      }
      dataUrl = await readFileAsDataUrl(file);
      const image = new Image();
      const loaded = await new Promise((resolve, reject) => {
        image.onload = () => resolve(true);
        image.onerror = () => reject(new Error("The browser could not decode this photo format."));
        image.src = dataUrl;
        if (image.complete && image.naturalWidth > 0) resolve(true);
      });
      if (!loaded || !image.naturalWidth || !image.naturalHeight) throw new Error("The browser could not decode this photo format.");
      return { drawable: image, width: image.naturalWidth, height: image.naturalHeight, bitmap: null, dataUrl };
    })();
    let timeoutId;
    let didTimeout = false;
    decodeAttempt.then((decoded) => {
      if (didTimeout) decoded.bitmap?.close?.();
    }).catch(() => {});
    const timeout = new Promise((resolve, reject) => {
      timeoutId = window.setTimeout(() => {
        didTimeout = true;
        reject(new Error("Photo decoding timed out after 2500 ms."));
      }, 2500);
    });
    try {
      return await Promise.race([decodeAttempt, timeout]);
    } finally {
      if (timeoutId) window.clearTimeout(timeoutId);
    }
  }

  function drawPhotoCanvases(drawable, width, height) {
    const scale = Math.min(1, 640 / width);
    const compressedCanvas = document.createElement("canvas");
    compressedCanvas.width = Math.max(1, Math.round(width * scale));
    compressedCanvas.height = Math.max(1, Math.round(height * scale));
    const compressedContext = compressedCanvas.getContext("2d");
    const analysisCanvas = document.createElement("canvas");
    analysisCanvas.width = 96;
    analysisCanvas.height = 96;
    const analysisContext = analysisCanvas.getContext("2d", { willReadFrequently: true });
    if (!compressedContext || !analysisContext) throw new Error("Canvas processing is unavailable in this browser.");
    compressedContext.drawImage(drawable, 0, 0, compressedCanvas.width, compressedCanvas.height);
    analysisContext.fillStyle = "#808080";
    analysisContext.fillRect(0, 0, 96, 96);
    const fitScale = Math.min(96 / width, 96 / height);
    const drawWidth = Math.max(1, Math.round(width * fitScale));
    const drawHeight = Math.max(1, Math.round(height * fitScale));
    analysisContext.drawImage(drawable, (96 - drawWidth) / 2, (96 - drawHeight) / 2, drawWidth, drawHeight);
    return {
      compressedDataUrl: compressedCanvas.toDataURL("image/jpeg", 0.6),
      pixels: analysisContext.getImageData(0, 0, 96, 96)
    };
  }

  async function compressImage(file) {
    let decoded;
    try {
      decoded = await decodePhotoBitmap(file);
      const scale = Math.min(1, 640 / decoded.width);
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(decoded.width * scale));
      canvas.height = Math.max(1, Math.round(decoded.height * scale));
      const context = canvas.getContext("2d");
      if (!context) throw new Error("Image compression is unavailable in this browser.");
      context.drawImage(decoded.drawable, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL("image/jpeg", 0.6);
    } finally {
      decoded?.bitmap?.close?.();
    }
  }

  function makePhotoPlaceholderDataUrl() {
    return "data:image/svg+xml;charset=UTF-8," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480" viewBox="0 0 640 480"><rect width="640" height="480" fill="#e2e8f0"/><path d="M190 330l90-100 65 70 48-52 90 82H190z" fill="#94a3b8"/><circle cx="235" cy="155" r="34" fill="#94a3b8"/><text x="320" y="410" text-anchor="middle" font-family="sans-serif" font-size="24" fill="#334155">Photo preview unavailable</text></svg>');
  }

  function showSeverityStatus(status) {
    const statusElement = $("severity-assessment-status");
    const resultElement = document.querySelector(".severity-assessment-result");
    const reasonElement = $("severity-reason");
    const reanalyzeButton = $("btn-reanalyze-severity");
    if (statusElement) statusElement.textContent = status;
    if (resultElement) resultElement.hidden = true;
    if (reasonElement) reasonElement.hidden = true;
    if (reanalyzeButton) reanalyzeButton.hidden = !currentReportPhotoDataUrl;
  }

  function updateSeverityAssessment(result) {
    if (!result || !Number.isFinite(Number(result.severity))) return;
    if (result.aiSource !== "manual") {
      lastAutomaticSeverityAssessment = { ...result };
      if (manualSeveritySelected !== null) return;
    }
    activeSeverityAssessment = result;
    const severityInput = $("report-severity");
    const badge = $("severity-badge");
    const confidence = $("severity-confidence");
    const output = $("severity-output");
    const status = $("severity-assessment-status");
    const assessment = document.querySelector(".severity-assessment-result");
    const reason = $("severity-reason");
    const reanalyze = $("btn-reanalyze-severity");
    if (severityInput) severityInput.value = String(result.severity);
    if (badge) {
      badge.textContent = `${result.severity} ${severityLabel(result.severity)}`;
      badge.className = `severity-badge severity-level-${result.severity}`;
      if (badge.classList) badge.classList.add(`severity-level-${result.severity}`);
    }
    if (confidence) confidence.textContent = `${result.confidence}% confidence`;
    if (output) output.textContent = `${result.severity} / 5`;
    if (status) status.textContent = result.aiSource === "manual"
      ? "Selected manually by reporter"
      : "Automatic estimate ready";
    if (assessment) assessment.hidden = false;
    if (reason) {
      reason.textContent = result.reason || "Severity estimated from the selected photo.";
      reason.hidden = false;
    }
    if (reanalyze) reanalyze.hidden = false;
    syncManualSeverityButtons(manualSeveritySelected);
  }

  function syncManualSeverityButtons(severity) {
    document.querySelectorAll(".manual-severity-button").forEach((button) => {
      button.setAttribute("aria-pressed", String(Number(button.dataset.severity) === Number(severity)));
    });
  }

  function applyManualSeverity(severity) {
    const score = Number(severity);
    if (!Number.isInteger(score) || score < 1 || score > 5) return;
    if (manualSeveritySelected === score) {
      manualSeveritySelected = null;
      syncManualSeverityButtons(null);
      if (lastAutomaticSeverityAssessment) {
        updateSeverityAssessment({ ...lastAutomaticSeverityAssessment });
      } else {
        activeSeverityAssessment = null;
        $("report-severity").value = "";
        $("severity-output").textContent = "";
        $("severity-assessment-status").textContent = currentReportPhotoDataUrl
          ? "Analyzing photo…"
          : "Attach a photo to evaluate severity";
        document.querySelector(".severity-assessment-result").hidden = true;
        $("severity-reason").hidden = true;
      }
      return;
    }
    manualSeveritySelected = score;
    updateSeverityAssessment(createManualSeverityAssessment(score));
  }

  function createManualSeverityAssessment(severity) {
    return {
      severity,
      confidence: lastAutomaticSeverityAssessment?.confidence ?? 70,
      reason: "Selected by reporter.",
      aiSource: "manual"
    };
  }

  async function ensureSeverityAssessmentForSubmission() {
    if (manualSeveritySelected !== null && activeSeverityAssessment?.aiSource === "manual") return activeSeverityAssessment;
    if (lastAutomaticSeverityAssessment) {
      updateSeverityAssessment({ ...lastAutomaticSeverityAssessment });
      return activeSeverityAssessment;
    }
    if (rawFile) {
      let decoded;
      try {
        decoded = await decodePhotoBitmap(rawFile);
        const { pixels } = drawPhotoCanvases(decoded.drawable, decoded.width, decoded.height);
        const localResult = analyzeSeverityPixels(pixels);
        updateSeverityAssessment(localResult);
        return activeSeverityAssessment;
      } catch (error) {
        console.warn("Synchronous local severity fallback:", error);
      } finally {
        decoded?.bitmap?.close?.();
      }
    }
    const fallback = createMetadataSeverityFallback(currentPhotoFileSize, currentPhotoAspectRatio);
    updateSeverityAssessment(fallback);
    return activeSeverityAssessment;
  }

  async function analyzeActiveReportPhoto() {
    if (!currentReportPhotoDataUrl) {
      activeSeverityAssessment = null;
      $("report-severity").value = "";
      $("severity-output").textContent = "";
      showSeverityStatus("Attach a photo to evaluate severity");
      return;
    }
    const runId = ++latestAnalysisId;
    showSeverityStatus("Analyzing photo...");
    $("btn-reanalyze-severity").hidden = true;
    try {
      const result = await evaluateTrashSeverity(currentReportPhotoDataUrl);
      if (runId !== latestAnalysisId) return;
      updateSeverityAssessment(result);
      if (manualSeveritySelected !== null) updateSeverityAssessment(createManualSeverityAssessment(manualSeveritySelected));
    } catch (error) {
      if (runId !== latestAnalysisId) return;
      console.warn("Severity analysis fallback:", error);
      updateSeverityAssessment(createMetadataSeverityFallback(currentPhotoFileSize, currentPhotoAspectRatio));
      if (manualSeveritySelected !== null) updateSeverityAssessment(createManualSeverityAssessment(manualSeveritySelected));
    }
  }

  function openHotspotDialog(report) {
    selectedReportId = report.id; activeAfterPhoto = "";
    $("detail-before-photo").src = report.beforePhoto || "";
    $("detail-after-photo-preview").src = report.afterPhoto || "";
    $("detail-after-photo-preview").hidden = !report.afterPhoto;
    const category = report.category || "floating-trash";
    $("detail-category").textContent = categoryLabel(category);
    renderGovernmentContacts(category, $("detail-government-contacts"), detectJurisdiction(report.lat, report.lng));
    $("detail-severity").textContent = `${report.severity} / 5 · ${severityLabel(Number(report.severity))}`;
    $("detail-severity-reason").textContent = report.severityReason || report.aiReason || "Automatic severity estimate from the attached photo.";
    $("detail-severity-source").textContent = (report.severitySource || (report.aiSource === "manual-override" ? "manual" : report.aiSource === "manual" ? "manual" : "auto-pixel")) === "manual"
      ? "manual"
      : "auto-pixel";
    $("detail-coords").textContent = Number(report.lat).toFixed(5) + ", " + Number(report.lng).toFixed(5);
    $("detail-date-published").textContent = formatPublished(report.timestamp || report.datePublished);
    $("detail-open-maps").href = `https://www.google.com/maps?q=${encodeURIComponent(`${report.lat},${report.lng}`)}`;
    $("detail-maps-link").hidden = false;
    $("detail-notes").textContent = report.notes || "No notes provided.";
    const nearby = report.status === "dirty" ? nearbyDirtyReports(report) : [];
    const inZone = nearby.length >= 3;
    $("detail-concentration").textContent = inZone ? `Concentration Zone (Source Analysis): ${nearby.length} uncleaned reports within 500 m.` : "No concentration zone detected within 500 m.";
    $("detail-concentration").classList.toggle("concentration-active", inZone);
    $("detail-after-photo-error").hidden = true;
    $("btn-mark-cleaned").hidden = report.status === "cleaned";
    $("btn-mark-cleaned").disabled = report.status === "cleaned";
    $("btn-delete-report").hidden = !isDeveloperAuthenticated();
    if (typeof $("hotspot-dialog").showModal === "function") $("hotspot-dialog").showModal();
  }

  function categoryLabel(category) {
    return ({
      "industrial-discharge": "Industrial chemical discharge, oil slick, or sudden water change (Most Urgent)",
      "construction-silt": "Construction site muddy silt runoff / sediment plume",
      "floating-trash": "Floating trash buildup or clogged log boom",
      "sewage-overflow": "Sewage manhole overflow or septic leak",
      "bank-dumping": "Riverbank illegal dumping or clogged roadside drain"
    })[category] || "Floating trash buildup or clogged log boom";
  }

  function renderGovernmentContacts(category, container, jurisdiction, allowOverride = false) {
    if (!container) return;
    if (jurisdiction !== "WP Kuala Lumpur" && jurisdiction !== "Selangor") {
      container.innerHTML = "<p class=\"contact-location-prompt\">Pin a location on the map or use GPS to detect Selangor vs. WP Kuala Lumpur and load the matching reporting steps.</p>";
      return;
    }
    const activeJurisdiction = jurisdiction === "WP Kuala Lumpur" ? "WP Kuala Lumpur" : "Selangor";
    const contactLink = (url, label) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`;
    let guidance = "";
    if (category === "industrial-discharge") {
      guidance = activeJurisdiction === "WP Kuala Lumpur"
        ? `<p>For black, milky, fluorescent, or suddenly changed water, oil slicks, chemical odors, or dead fish: call 24-hour hotlines first so a Rapid Response Team (RRT) can collect water samples before runoff disperses, then file online with timestamped GPS photos.</p>
          <ul><li>DOE / JAS 24/7 toll-free pollution hotline (2727 spells ASAS / Alam Sekitar): <a href="tel:1800882727" target="_blank" rel="noopener noreferrer">1-800-88-2727</a>. For office-hours follow-up, call DOE Putrajaya HQ at <a href="tel:+60388712000" target="_blank" rel="noopener noreferrer">03-8871 2000</a> or <a href="tel:+60388712200" target="_blank" rel="noopener noreferrer">03-8871 2200</a>.</li>
          <li>File under the Environmental Quality Act 1974 at ${contactLink("https://eaduan.doe.gov.my/", "DOE eAduan")}.</li>
          <li>If workshop or restaurant oil entered city drains, also report to ${contactLink("https://dbkl.spab.gov.my/", "DBKL")}.</li></ul>`
        : `<p>For black, milky, fluorescent, or suddenly changed water, oil slicks, chemical odors, or dead fish: call 24-hour hotlines first so a Rapid Response Team (RRT) can collect water samples before runoff disperses, then file online with timestamped GPS photos.</p>
          <ul><li>DOE / JAS 24/7 toll-free pollution hotline (2727 spells ASAS / Alam Sekitar): <a href="tel:1800882727" target="_blank" rel="noopener noreferrer">1-800-88-2727</a>; for office-hours follow-up, DOE Putrajaya HQ: <a href="tel:+60388712000" target="_blank" rel="noopener noreferrer">03-8871 2000</a> or <a href="tel:+60388712200" target="_blank" rel="noopener noreferrer">03-8871 2200</a>. File at ${contactLink("https://eaduan.doe.gov.my/", "DOE eAduan")}.</li>
          <li>Also alert Selangor Water Management Authority (LUAS) via ${contactLink("https://www.luas.gov.my/", "LUAS Aduan Pencemaran")} or ${contactLink("https://selangor.spab.gov.my/", "Selangor public complaints (select LUAS)")} to protect downstream water treatment plants (LRA). LUAS HQ <a href="tel:+60355111800" target="_blank" rel="noopener noreferrer">03-5511 1800</a> is Mon–Fri office hours only; LUAS has no separate 24-hour 1-800 hotline.</li>
          <li>For raw-water odor, call Air Selangor’s staffed 24/7 hotline <a href="tel:15300" target="_blank" rel="noopener noreferrer">15300</a>.</li></ul>`;
    } else if (category === "construction-silt") {
      guidance = activeJurisdiction === "WP Kuala Lumpur"
        ? `<p>Persistent thick yellow muddy water from an outfall after dry weather or light rain may indicate a missing silt trap or direct excavation pumping.</p>
          <ul><li>Report to Federal JPS / DID via ${contactLink("https://petra.spab.gov.my/", "PETRA portal (select JPS)")} or call its government office-hours-only HQ line <a href="tel:+60342895505" target="_blank" rel="noopener noreferrer">03-4289 5505</a> (Mon–Fri, 8:00 AM–5:00 PM); JPS WP KL branch: <a href="tel:+60326161400" target="_blank" rel="noopener noreferrer">03-2616 1400</a> (office hours).</li>
          <li>Report sediment-control violations to ${contactLink("https://dbkl.spab.gov.my/", "DBKL")}.</li></ul>`
        : `<p>Persistent thick yellow muddy water from an outfall after dry weather or light rain may indicate a missing silt trap or direct excavation pumping.</p>
          <ul><li>Submit via ${contactLink("https://selangor.spab.gov.my/", "Selangor public complaints")}, selecting JPS Selangor and the local council (PBT: MBPJ, MBSJ, MBSA, etc.) to inspect site drainage permits. JPS Selangor branch: <a href="tel:+60355447376" target="_blank" rel="noopener noreferrer">03-5544 7376</a> (office hours only).</li></ul>`;
    } else if (category === "floating-trash") {
      guidance = activeJurisdiction === "WP Kuala Lumpur"
        ? `<p>Report bottles, foam boxes, logs, and litter piling against piers or log booms.</p>
          <ul><li>Report to JPS / DID via ${contactLink("https://petra.spab.gov.my/", "PETRA portal (select JPS)")}, call Federal HQ <a href="tel:+60342895505" target="_blank" rel="noopener noreferrer">03-4289 5505</a> (Mon–Fri, 8:00 AM–5:00 PM only) or JPS WP KL <a href="tel:+60326161400" target="_blank" rel="noopener noreferrer">03-2616 1400</a> (office hours), or email <a href="mailto:pro@water.gov.my" target="_blank" rel="noopener noreferrer">pro@water.gov.my</a>.</li>
          <li>For River of Life walkways or steps, also report at ${contactLink("https://dbkl.spab.gov.my/", "DBKL")}.</li></ul>`
        : `<p>Report bottles, foam boxes, logs, and litter piling against piers or log booms.</p>
          <ul><li>Submit coordinates and photos at ${contactLink("https://selangor.spab.gov.my/", "Selangor public complaints")}, selecting JPS Selangor so JPS Selangor and Landasan Lumayan / Selangor Maritime Gateway can dispatch cleanup boats. JPS Selangor branch: <a href="tel:+60355447376" target="_blank" rel="noopener noreferrer">03-5544 7376</a> (office hours only).</li></ul>`;
    } else if (category === "sewage-overflow") {
      guidance = `<p>For both WP Kuala Lumpur and Selangor: grey-black wastewater, toilet paper residue, or strong sewer odor overflowing from a riverbank manhole may indicate a sewage or septic leak.</p>
        <ul><li>Contact Indah Water Konsortium (IWK): 24-hour toll-free hotline <a href="tel:1800883495" target="_blank" rel="noopener noreferrer">1-800-88-3495</a> or ${contactLink("https://www.iwk.com.my/", "IWK Customer Care")}.</li></ul>`;
    } else {
      guidance = `<p>Use the shared PBTCare app (KPKT, formerly i-Tegur); it auto-routes reports by GPS on Malaysian app stores.</p>
        <ul>${activeJurisdiction === "WP Kuala Lumpur"
          ? `<li>File without registration at ${contactLink("https://dbkl.spab.gov.my/", "DBKL public complaints")} or call the DBKL 24-hour call center <a href="tel:1800883255" target="_blank" rel="noopener noreferrer">1-800-88-3255</a>.</li>`
          : `<li>File at ${contactLink("https://selangor.spab.gov.my/", "Selangor public complaints")}, selecting the matching local council (MBPJ, MBSJ, MBSA, MPAJ, MPKj, or MBDK).</li>`}
        </ul>`;
    }
    container.innerHTML = `<div class="contact-card-heading"><h3>Official Government Reporting Contacts</h3><span class="jurisdiction-pill">${activeJurisdiction}</span></div>
      ${guidance}
      <div class="contact-card-footer"><p class="contact-practical-note"><strong>Phone access and after-hours:</strong> Malaysian 1-800-88-XXXX toll-free lines work only from local Malaysian SIM cards (e.g., Maxis, CelcomDigi, U Mobile); foreign numbers on international roaming are usually blocked. From a roaming SIM, dial a +60 3 landline instead, such as DOE Putrajaya HQ <a href="tel:+60388712000" target="_blank" rel="noopener noreferrer">+60 3-8871 2000</a>. JPS and LUAS office lines are unstaffed after 5:00 PM and weekends. For urgent anomalies at night or weekends, call DOE 24/7 <a href="tel:1800882727" target="_blank" rel="noopener noreferrer">1-800-88-2727</a>; for Selangor raw-water odor, Air Selangor 24/7 <a href="tel:15300" target="_blank" rel="noopener noreferrer">15300</a>; for WP KL, DBKL 24/7 <a href="tel:1800883255" target="_blank" rel="noopener noreferrer">1-800-88-3255</a>. IWK sewerage hotline <a href="tel:1800883495" target="_blank" rel="noopener noreferrer">1-800-88-3495</a> is 24/7. Include timestamped GPS photos, nearest bridge or LRT station (e.g., Masjid Jamek, Mid Valley, Puchong), discharge color and odor, and whether flow is ongoing.</p>${allowOverride ? `<button id="btn-jurisdiction-override" type="button" class="micro-switch-btn" aria-label="Switch jurisdiction manually" title="Switch jurisdiction manually">Switch to ${activeJurisdiction === "Selangor" ? "WP Kuala Lumpur" : "Selangor"}</button>` : ""}</div>`;
  }

  function updateDashboard() {
    const total = reports.length, active = reports.filter((report) => report.status !== "cleaned").length;
    $("stat-total").textContent = String(total); $("stat-active").textContent = String(active);
    $("stat-critical").textContent = String(getCriticalReports().length);
    $("stat-cleaned-pct").textContent = total ? Math.round((total - active) / total * 100) + "%" : "0%";
    const counts = [1, 2, 3, 4, 5].map((severity) => ({ severity, count: reports.filter((report) => Number(report.severity) === severity).length }));
    const tbody = $("severity-table-body"); tbody.replaceChildren();
    counts.forEach(({ severity, count }) => {
      const row = document.createElement("tr"); const a = document.createElement("td"); const b = document.createElement("td");
      a.textContent = "Severity " + severity; b.textContent = String(count); row.append(a, b); tbody.appendChild(row);
    });
    drawSeverityChart(counts);
  }

  function drawSeverityChart(counts) {
    const canvas = $("severity-chart"), ctx = canvas.getContext("2d");
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const left = 42, right = 12, top = 20, bottom = 45, chartWidth = canvas.width - left - right, chartHeight = canvas.height - top - bottom;
    const maxCount = Math.max(1, ...counts.map((item) => item.count)), slot = chartWidth / counts.length;
    ctx.strokeStyle = "#d9e2ec"; ctx.fillStyle = "#486581"; ctx.font = "10px system-ui, sans-serif"; ctx.textAlign = "right";
    for (let i = 0; i <= 4; i++) { const y = top + chartHeight / 4 * i; ctx.beginPath(); ctx.moveTo(left, y); ctx.lineTo(canvas.width - right, y); ctx.stroke(); ctx.fillText(String(Math.round(maxCount * (1 - i / 4))), left - 6, y + 3); }
    counts.forEach((item, index) => {
      const barHeight = item.count / maxCount * chartHeight, x = left + slot * index + slot / 2, y = top + chartHeight - barHeight;
      ctx.fillStyle = ["#eab308", "#eab308", "#f97316", "#dc2626", "#dc2626"][item.severity - 1]; ctx.fillRect(x - 24, y, 48, barHeight);
      ctx.fillStyle = "#102a43"; ctx.textAlign = "center"; ctx.font = "bold 11px system-ui, sans-serif"; ctx.fillText(String(item.count), x, Math.max(12, y - 5));
      ctx.fillStyle = "#486581"; ctx.font = "10px system-ui, sans-serif"; ctx.fillText(String(item.severity), x, canvas.height - 18);
    });
  }

  function exportCsv() {
    const fields = ["id", "timestamp", "status", "category", "severity", "severityReason", "severitySource", "lat", "lng", "notes", "cleanedAt"];
    const lines = [fields.join(",")];
    reports.forEach((report) => lines.push(fields.map((field) => { const value = field === "category" ? report.category || "floating-trash" : report[field]; const text = value == null ? "" : String(value); return /[",\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text; }).join(",")));
    const url = URL.createObjectURL(new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8" }));
    const anchor = document.createElement("a"); anchor.href = url; anchor.download = "klang-river-reports.csv";
    document.body.appendChild(anchor); anchor.click(); anchor.remove(); URL.revokeObjectURL(url);
  }

  renderContactMessage();
  document.querySelectorAll('[role="tab"]').forEach((button) => button.addEventListener("click", () => switchTab(button.dataset.tab)));
  document.querySelectorAll("[data-home-go]").forEach((button) => button.addEventListener("click", () => switchTab(button.dataset.homeGo)));
  $("btn-home-contact").addEventListener("click", () => switchTab("contact"));
  document.querySelectorAll("[data-open-dialog]").forEach((button) => button.addEventListener("click", () => {
    const dialog = $(button.dataset.openDialog);
    if (dialog && typeof dialog.showModal === "function") dialog.showModal();
  }));
  document.querySelectorAll("[data-close-dialog]").forEach((button) => button.addEventListener("click", () => {
    const dialog = $(button.dataset.closeDialog);
    if (dialog?.open) dialog.close();
  }));
  $("filter-status").addEventListener("change", renderHotspotMap);
  $("btn-reset-demo").addEventListener("click", () => { resetDemoData(); renderHotspotMap(); updateDashboard(); });

  $("btn-take-photo").addEventListener("click", () => $("report-photo-camera").click());
  $("btn-upload-photo").addEventListener("click", () => $("report-photo-upload").click());
  $("report-category").addEventListener("change", () => renderJurisdictionIndicator());
  $("report-government-contacts").addEventListener("click", (event) => {
    if (!event.target.closest("#btn-jurisdiction-override")) return;
    const detected = detectJurisdiction($("report-lat").value, $("report-lng").value);
    if (!detected) return;
    const current = jurisdictionOverride || detected;
    jurisdictionOverride = current === "Selangor" ? "WP Kuala Lumpur" : "Selangor";
    renderJurisdictionIndicator();
  });
  document.querySelectorAll(".manual-severity-button").forEach((button) => {
    button.addEventListener("click", () => applyManualSeverity(button.dataset.severity));
  });
  async function handleReportPhoto(file) {
    let selectionId = photoSelectionId;
    let decoded = null;
    try {
      if (!file) return;
      rawFile = file;
      currentPhotoFileSize = Number(file.size) || 0;
      const clearManualSelection = currentPhotoSubmitted;
      selectionId = ++photoSelectionId;
      latestAnalysisId++;
      currentReportPhotoDataUrl = "";
      currentPhotoSubmitted = false;
      activeSeverityAssessment = null;
      lastAutomaticSeverityAssessment = null;
      if (clearManualSelection) {
        manualSeveritySelected = null;
        syncManualSeverityButtons(null);
      }
      const severityInput = $("report-severity");
      const severityOutput = $("severity-output");
      const status = $("severity-assessment-status");
      const assessment = document.querySelector(".severity-assessment-result");
      const reason = $("severity-reason");
      const reanalyze = $("btn-reanalyze-severity");
      if (severityInput) severityInput.value = "";
      if (severityOutput) severityOutput.textContent = "";
      if (status) status.textContent = `Loading ${file.name || "selected photo"}…`;
      if (assessment) assessment.hidden = true;
      if (reason) reason.hidden = true;
      if (reanalyze) reanalyze.hidden = true;

      currentPhotoWorkPromise = (async () => {
        decoded = await decodePhotoBitmap(file);
        if (selectionId !== photoSelectionId) return;
        currentPhotoAspectRatio = decoded.height > 0 ? decoded.width / decoded.height : 1;
        const { compressedDataUrl, pixels } = drawPhotoCanvases(decoded.drawable, decoded.width, decoded.height);
        currentReportPhotoDataUrl = compressedDataUrl;
        const preview = $("photo-preview");
        if (currentPreviewObjectUrl) {
          URL.revokeObjectURL(currentPreviewObjectUrl);
          currentPreviewObjectUrl = "";
        }
        preview.src = compressedDataUrl;
        preview.hidden = false;
        currentPhotoSubmitted = false;
        const localResult = analyzeSeverityPixels(pixels);
        updateSeverityAssessment(localResult);
        if (manualSeveritySelected !== null) updateSeverityAssessment(createManualSeverityAssessment(manualSeveritySelected));
        const runId = ++latestAnalysisId;
        const cloudAnalysis = Promise.resolve(evaluateTrashSeverity(compressedDataUrl, pixels)).then((result) => {
          if (selectionId === photoSelectionId && runId === latestAnalysisId && result.aiSource === "vision-api") updateSeverityAssessment(result);
        }).catch((error) => {
          console.warn("Severity analysis fallback:", error);
        });
        void cloudAnalysis;
      })();
      await currentPhotoWorkPromise;
    } catch (err) {
      console.error("Photo handler error:", err);
      if (file && selectionId === photoSelectionId) {
        try { await showEmergencyPhotoFallback(file); }
        catch (fallbackError) { console.error("Photo fallback error:", fallbackError); }
      }
    } finally {
      try { decoded?.bitmap?.close?.(); } catch (closeError) { console.warn("Photo bitmap cleanup error:", closeError); }
      if (selectionId === photoSelectionId) {
        currentPhotoWorkPromise = Promise.resolve();
        clearPhotoLoadingStatus();
      }
    }
  }

  async function showEmergencyPhotoFallback(file) {
    rawFile = file;
    currentPhotoFileSize = Number(file?.size) || currentPhotoFileSize;
    const rawDataUrl = file && file.size < 1.5 * 1024 * 1024
      ? await readFileAsDataUrlWithTimeout(file)
      : "";
    currentReportPhotoDataUrl = rawDataUrl || makePhotoPlaceholderDataUrl();
    const preview = $("photo-preview");
    if (preview && file) {
      try {
        if (currentPreviewObjectUrl) URL.revokeObjectURL(currentPreviewObjectUrl);
        currentPreviewObjectUrl = URL.createObjectURL(file);
        preview.src = currentPreviewObjectUrl;
        preview.hidden = false;
      } catch (previewError) {
        console.error("Raw photo preview fallback error:", previewError);
        preview.src = currentReportPhotoDataUrl;
        preview.hidden = false;
      }
    }
    const fallback = { ...createMetadataSeverityFallback(currentPhotoFileSize, currentPhotoAspectRatio), severity: 3, confidence: 70, aiSource: "metadata-fallback" };
    lastAutomaticSeverityAssessment = fallback;
    updateSeverityAssessment(manualSeveritySelected === null ? fallback : createManualSeverityAssessment(manualSeveritySelected));
    currentPhotoSubmitted = false;
  }

  function clearPhotoLoadingStatus() {
    const status = $("severity-assessment-status");
    if (status?.textContent.startsWith("Loading ")) {
      status.textContent = currentReportPhotoDataUrl ? "Estimated from photo metadata" : "Select a photo to continue";
    }
  }
  ["report-photo-camera", "report-photo-upload"].forEach((inputId) => {
    $(inputId).addEventListener("change", (event) => {
      const file = event.currentTarget.files?.[0];
      if (file) void handleReportPhoto(file);
    });
  });
  $("btn-reanalyze-severity").addEventListener("click", () => {
    void analyzeActiveReportPhoto();
  });
  $("report-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (currentPhotoWorkPromise) await currentPhotoWorkPromise;
    if (!Boolean(currentReportPhotoDataUrl)) {
      showSeverityStatus("Attach a photo to submit this report");
      $("btn-take-photo").focus();
      return;
    }
    if (currentPhotoSubmitted) {
      $("save-toast").textContent = "Choose a new photo before submitting another report.";
      $("save-toast").hidden = false;
      return;
    }
    if (manualSeveritySelected === null && (!activeSeverityAssessment || !$("report-severity").value)) {
      await ensureSeverityAssessmentForSubmission();
    }
    const latitude = Number($("report-lat").value);
    const longitude = Number($("report-lng").value);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return;
    const report = {
      id: `report-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      timestamp: new Date().toISOString(),
      status: "dirty",
      category: $("report-category").value || "floating-trash",
      severity: Number($("report-severity").value) || activeSeverityAssessment?.severity || 3,
      severityReason: activeSeverityAssessment?.reason || "Automatic severity estimate from visible image contrast.",
      severitySource: manualSeveritySelected !== null ? "manual" : "auto-pixel",
      beforePhoto: currentReportPhotoDataUrl,
      lat: latitude,
      lng: longitude,
      notes: $("report-notes").value.trim()
    };
    reports.push(report);
    if (!saveReports()) {
      reports.pop();
      return;
    }
    currentPhotoSubmitted = true;
    $("report-photo-camera").value = "";
    $("report-photo-upload").value = "";
    sessionCount++;
    $("session-count").textContent = String(sessionCount);
    $("save-toast").textContent = "Saved! Ready for the next spot";
    $("save-toast").hidden = false;
    $("btn-view-on-map").hidden = false;
    renderHotspotMap();
    updateDashboard();
  });
  $("btn-location-gps").addEventListener("click", () => {
    setLocationMode("gps");
    if (!navigator.geolocation) {
      $("severity-assessment-status").textContent = "Location is unavailable. Enter coordinates or use Manual Pin Drop.";
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (position) => setPickerPosition(position.coords.latitude, position.coords.longitude, true),
      () => { $("severity-assessment-status").textContent = "GPS is unavailable. Enter coordinates or use Manual Pin Drop."; },
      { enableHighAccuracy: true, timeout: 6000 }
    );
  });
  $("btn-location-map").addEventListener("click", () => {
    setLocationMode("manual");
    if (pickerMap) pickerMap.resize();
  });
  $("report-lat").addEventListener("input", drawPickerMarker);
  $("report-lng").addEventListener("input", drawPickerMarker);

  $("btn-detail-take-photo").addEventListener("click", () => $("detail-after-photo-camera").click());
  $("btn-detail-upload-photo").addEventListener("click", () => $("detail-after-photo-upload").click());
  async function handleAfterPhoto(file) {
    if (!file) return;
    try {
      activeAfterPhoto = await compressImage(file);
      $("detail-after-photo-preview").src = activeAfterPhoto;
      $("detail-after-photo-preview").hidden = false;
      $("detail-after-photo-error").hidden = true;
    } catch (error) {
      activeAfterPhoto = "";
      $("detail-after-photo-error").hidden = false;
    }
  }
  $("detail-after-photo-camera").addEventListener("change", (event) => void handleAfterPhoto(event.currentTarget.files?.[0]));
  $("detail-after-photo-upload").addEventListener("change", (event) => void handleAfterPhoto(event.currentTarget.files?.[0]));
  $("btn-close-dialog").addEventListener("click", () => $("hotspot-dialog").close());
  $("btn-mark-cleaned").addEventListener("click", () => {
    const report = reports.find((item) => item.id === selectedReportId);
    if (!report || report.status === "cleaned") return;
    if (!activeAfterPhoto) {
      $("detail-after-photo-error").hidden = false;
      return;
    }
    const previous = { status: report.status, cleanedAt: report.cleanedAt, afterPhoto: report.afterPhoto };
    report.afterPhoto = activeAfterPhoto;
    report.status = "cleaned";
    report.cleanedAt = new Date().toISOString();
    if (!saveReports()) {
      Object.assign(report, previous);
      return;
    }
    $("hotspot-dialog").close();
    renderHotspotMap();
    updateDashboard();
  });
  $("btn-delete-report").addEventListener("click", () => {
    if (!isDeveloperAuthenticated()) return;
    const report = reports.find((item) => item.id === selectedReportId);
    if (!report) return;
    reports = reports.filter((item) => item.id !== selectedReportId);
    if (!saveReports()) reports.push(report);
    $("hotspot-dialog").close();
    renderHotspotMap();
    updateDashboard();
  });
  async function evaluateTrashSeverity(dataUrl, pixelData = null) {
    const defaultResult = createMetadataSeverityFallback(currentPhotoFileSize, currentPhotoAspectRatio);
    let timeoutId;
    let fallbackTimerId;
    let visionController;
    const fallbackPromise = Promise.resolve().then(() => {
      if (pixelData) return analyzeSeverityPixels(pixelData);
      const preview = $("photo-preview");
      if (!preview.complete || !preview.naturalWidth || !preview.naturalHeight) throw new Error("The preview is not ready for pixel analysis.");
      return analyzeSeverityPixels(drawPhotoCanvases(preview, preview.naturalWidth, preview.naturalHeight).pixels);
    });
    const localFallback = new Promise((resolve) => {
      fallbackTimerId = window.setTimeout(async () => {
        visionController?.abort();
        try { resolve(await fallbackPromise); } catch (error) { resolve(defaultResult); }
      }, 1800);
    });
    const hardTimeout = new Promise((resolve) => {
      timeoutId = window.setTimeout(() => {
        visionController?.abort();
        resolve(defaultResult);
      }, 4000);
    });

    try {
      const result = await Promise.race([
        (async () => {
          let apiKey = "";
          try { apiKey = localStorage.getItem("krwVisionApiKey") || ""; } catch (error) { /* Fall back to local image analysis. */ }
          if (apiKey) {
            try {
              visionController = new AbortController();
              const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${encodeURIComponent(apiKey)}`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                signal: visionController.signal,
                body: JSON.stringify({
                  contents: [{ parts: [
                    { text: 'Evaluate visible trash severity for a river cleanup report. Grade trash density, spread along the riverbank, and plausible runoff risk. Return only strict JSON with exactly this shape: {"severity":1-5,"confidence":0-100,"reason":"one short sentence"}. Severity 1 is minor isolated litter; 5 is extensive dense pollution.' },
                    { inlineData: { mimeType: "image/jpeg", data: dataUrl.split(",")[1] } }
                  ] }],
                  generationConfig: { responseMimeType: "application/json", temperature: 0.1 }
                })
              });
              if (!response.ok) throw new Error(`Vision API returned ${response.status}.`);
              const payload = await response.json();
              const text = payload.candidates?.[0]?.content?.parts?.find((part) => part.text)?.text;
              const result = JSON.parse(text || "{}");
              const severity = Math.min(5, Math.max(1, Math.round(Number(result.severity))));
              const confidence = Math.min(100, Math.max(0, Math.round(Number(result.confidence))));
              if (!Number.isFinite(severity) || !Number.isFinite(confidence) || !result.reason) throw new Error("Vision API response was incomplete.");
              return { severity, confidence, reason: String(result.reason).trim(), aiSource: "vision-api" };
            } catch (error) {
              if (error?.name !== "AbortError") console.warn("Cloud severity evaluation unavailable; using local photo analysis.", error);
            }
          }
          try { return await fallbackPromise; } catch (error) {
            console.warn("Local photo analysis failed; using a safe default assessment.", error);
            return defaultResult;
          }
        })(),
        localFallback,
        hardTimeout
      ]);
      if (!result || !Number.isFinite(Number(result.severity))) return defaultResult;
      return {
        severity: Math.min(5, Math.max(1, Math.round(Number(result.severity)))),
        confidence: Math.min(100, Math.max(0, Math.round(Number(result.confidence) || defaultResult.confidence))),
        reason: String(result.reason || defaultResult.reason),
        aiSource: result.aiSource || result.source || "local-heuristic"
      };
    } catch (error) {
      console.warn("Severity evaluation failed; using a safe default assessment.", error);
      return defaultResult;
    } finally {
      if (timeoutId) window.clearTimeout(timeoutId);
      if (fallbackTimerId) window.clearTimeout(fallbackTimerId);
      visionController?.abort();
    }
  }

  function createMetadataSeverityFallback(fileSize, aspectRatio) {
    const safeSize = Math.max(0, Math.floor(Number(fileSize) || 0));
    const safeRatio = Number.isFinite(Number(aspectRatio)) && Number(aspectRatio) > 0 ? Number(aspectRatio) : 1;
    const sizeBucket = Math.floor(safeSize / 100000);
    const ratioBucket = Math.floor(safeRatio * 10);
    const severity = 2 + ((sizeBucket + ratioBucket) % 3);
    return {
      severity,
      confidence: 55,
      reason: "Estimated deterministically from the photo file size and aspect ratio because pixel analysis was unavailable.",
      aiSource: "metadata-fallback"
    };
  }

  function analyzeSeverityPixels(pixelsData) {
    try {
      const { data, width: canvasWidth, height: canvasHeight } = pixelsData;
      const luminance = new Float32Array(canvasWidth * canvasHeight);
      for (let i = 0, pixel = 0; i < data.length; i += 4, pixel++) {
        luminance[pixel] = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      }
      const startX = Math.max(0, Math.ceil(canvasWidth * 0.18));
      const endX = Math.min(canvasWidth - 1, Math.floor(canvasWidth * 0.82));
      const startY = Math.max(0, Math.ceil(canvasHeight * 0.4));
      const endY = Math.min(canvasHeight - 1, Math.floor(canvasHeight * 0.96));
      let sampled = 0;
      let debrisPixels = 0;
      const gridColumns = 4;
      const gridRows = 4;
      const gridDebris = Array(gridColumns * gridRows).fill(0);
      const gridSampled = Array(gridColumns * gridRows).fill(0);
      const sampledWidth = endX - startX;
      const sampledHeight = endY - startY;
      for (let y = startY; y < endY; y++) {
        for (let x = startX; x < endX; x++) {
          const i = y * canvasWidth + x;
          const pixelOffset = i * 4;
          const r = data[pixelOffset];
          const g = data[pixelOffset + 1];
          const b = data[pixelOffset + 2];
          const lum = luminance[i];
          const dx = Math.abs(lum - luminance[i + 1]);
          const dy = Math.abs(lum - luminance[i + canvasWidth]);
          const isoEdge = Math.min(dx, dy);
          const isBlueGlow = b - r > 22 && b > g + 8;
          const isGreenFoliage = g > r + 10 && g > b + 10;
          const gridX = Math.min(gridColumns - 1, Math.floor((x - startX) / sampledWidth * gridColumns));
          const gridY = Math.min(gridRows - 1, Math.floor((y - startY) / sampledHeight * gridRows));
          const cell = gridY * gridColumns + gridX;
          sampled++;
          gridSampled[cell]++;
          if (isBlueGlow || isGreenFoliage) continue;
          if (!isBlueGlow && !isGreenFoliage && isoEdge > 20 && ((lum > 150 && Math.abs(r - b) < 40) || (r > 140 && g > 105 && r >= b + 14))) {
            debrisPixels++;
            gridDebris[cell]++;
          }
        }
      }
      const debrisRatio = sampled ? debrisPixels / sampled : 0;
      const activeCells = gridSampled.reduce((activeCount, cellSampled, index) => {
        return activeCount + (cellSampled > 0 && gridDebris[index] / cellSampled > 0.04 ? 1 : 0);
      }, 0) / (gridColumns * gridRows);
      const combined = debrisRatio * 2.8 + activeCells * 0.14;
      const score = combined;
      console.log("[KRW Heuristic]", { score, debrisRatio, activeCells, combined });
      const severity = combined > 0.25 ? 5
        : combined > 0.18 ? 4
          : combined > 0.085 ? 3
            : combined > 0.04 ? 2
              : 1;
      const confidence = Math.min(95, Math.max(62, Math.round(62 + Math.min(combined, 0.3) * 100)));
      const reason = `${(debrisRatio * 100).toFixed(1)}% debris coverage across the central channel; ${Math.round(activeCells * 16)} of 16 channel cells contain debris. Blue/purple LED glow and green foliage were filtered out.`;
      return { severity, confidence, reason, aiSource: "local-heuristic" };
    } catch (err) {
      console.warn("Severity analysis fallback:", err);
      return createMetadataSeverityFallback(currentPhotoFileSize, currentPhotoAspectRatio);
    }
  }

  $("btn-view-on-map").addEventListener("click", () => { $("btn-view-on-map").hidden = true; switchTab("map"); });
  $("btn-export-csv").addEventListener("click", exportCsv);

  $("btn-dev-sign-in").addEventListener("click", () => {
    if (isDeveloperAuthenticated()) { sessionStorage.removeItem(DEV_SESSION_KEY); updateDeveloperControls(); return; }
    $("dev-login-error").textContent = ""; $("dev-login-form").reset(); $("dev-login-dialog").showModal();
  });

  $("btn-save-vision-key").addEventListener("click", () => {
    if (!isDeveloperAuthenticated()) return;
    const key = $("dev-vision-api-key").value.trim();
    if (!key) {
      $("dev-vision-key-status").textContent = "Paste a key first, or continue using local photo evaluation.";
      return;
    }
    if (setLocalStorageSafely("krwVisionApiKey", key)) {
      $("dev-vision-api-key").value = "";
      updateVisionKeyStatus();
    }
  });
  $("btn-clear-vision-key").addEventListener("click", () => {
    if (!isDeveloperAuthenticated()) return;
    try {
      localStorage.removeItem("krwVisionApiKey");
      $("dev-vision-api-key").value = "";
      updateVisionKeyStatus();
    } catch (error) {
      showStorageWarning("Could not remove the saved vision key from this browser.");
    }
  });

  $("btn-welcome-guide").addEventListener("click", () => $("welcome-dialog").showModal());
  $("btn-welcome-start").addEventListener("click", () => {
    if ($("welcome-dont-show").checked) setLocalStorageSafely("krwWelcomeDismissed", "true");
    $("welcome-dialog").close();
    requestAnimationFrame(() => hotspotMap?.resize());
  });
  $("btn-dev-cancel").addEventListener("click", () => $("dev-login-dialog").close());
  $("dev-login-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      const username = $("dev-username").value.trim();
      const digest = await sha256Hex($("dev-password").value);
      if (username === DEV_AUTH.username && digest === DEV_AUTH.passwordSha256) {
        sessionStorage.setItem(DEV_SESSION_KEY, "active"); $("dev-login-dialog").close(); updateDeveloperControls();
      } else $("dev-login-error").textContent = "Sign-in failed.";
    } catch (error) { $("dev-login-error").textContent = "Sign-in could not be completed."; }
  });

  function nearbyDirtyReports(report) {
    return reports.filter((other) => other.status === "dirty" && haversineMeters(report, other) <= 500);
  }

  renderJurisdictionIndicator();
  loadReports(); setLocationMode("gps"); updateDeveloperControls(); updateDashboard(); initMaps(); renderLoggedEntries();
  try {
    if (localStorage.getItem("krwWelcomeDismissed") !== "true") $("welcome-dialog").showModal();
  } catch (error) {
    $("welcome-dialog").showModal();
  }
  switchTab("home");

  window.addEventListener("load", () => {
    const isSecureOrigin = location.protocol === "https:"
      || location.hostname === "localhost"
      || location.hostname === "127.0.0.1";
    if ("serviceWorker" in navigator && isSecureOrigin) {
      navigator.serviceWorker.register("./sw.js").catch((error) => {
        console.warn("Service worker registration failed:", error);
      });
    }
  });
})();
