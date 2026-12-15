(() => {
  "use strict";
  const STORAGE_KEY = "klangRiverWatchReports";
  const DEV_SESSION_KEY = "klangRiverWatchDeveloper";
  const DEV_AUTH = {
    username: "krw-dev",
    passwordSha256: "82341d32cfef5a6dc2f74f3ce06aad24d11d5889bf692512ffb3e8b6fbbee0f2"
  };
  // To change the passphrase, generate a SHA-256 hex digest and replace passwordSha256.
  // Example: printf %s 'NEW_PASSPHRASE' | shasum -a 256

  const $ = (id) => document.getElementById(id);
  let reports = [];
  let sessionCount = 0;
  let selectedReportId = null;
  let activeReportPhoto = "";
  let activeAfterPhoto = "";
  let hotspotMap = null;
  let pickerMap = null;
  let pickerMarker = null;
  let hotspotMarkers = [];

  const isDeveloperAuthenticated = () => sessionStorage.getItem(DEV_SESSION_KEY) === "active";

  function updateDeveloperControls() {
    const active = isDeveloperAuthenticated();
    $("btn-reset-demo").hidden = !active;
    $("btn-delete-report").hidden = !active;
    $("btn-dev-sign-in").textContent = active ? "Dev Mode Active • Sign Out" : "Developer Sign In";
  }

  async function sha256Hex(text) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  }

  function loadReports() {
    try {
      const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]");
      reports = Array.isArray(parsed) ? parsed : [];
    } catch (error) { reports = []; }
  }

  function saveReports() { localStorage.setItem(STORAGE_KEY, JSON.stringify(reports)); }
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
    const uncleaned = reports.filter((report) => report.status !== "cleaned");
    return uncleaned.filter((report) => uncleaned.filter((other) => other.id !== report.id && haversineMeters(report, other) <= 500).length >= 2);
  }

  function severityColor(report) {
    if (report.status === "cleaned") return "#16a34a";
    if (Number(report.severity) <= 2) return "#eab308";
    if (Number(report.severity) === 3) return "#f97316";
    return "#dc2626";
  }

  function markerElement(report) {
    const element = document.createElement("span");
    Object.assign(element.style, { width: "18px", height: "18px", borderRadius: "50%", border: "2px solid #ffffff", background: severityColor(report), boxShadow: "0 2px 8px rgba(16,42,67,.35)", display: "block" });
    return element;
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

  function initMaps() {
    if (!window.maplibregl) return;
    hotspotMap = new maplibregl.Map({ container: "google-hotspot-map", style: "https://tiles.openfreemap.org/styles/liberty", center: [101.640, 3.107], zoom: 11 });
    pickerMap = new maplibregl.Map({ container: "google-picker-map", style: "https://tiles.openfreemap.org/styles/liberty", center: [101.640, 3.107], zoom: 11 });
    pickerMap.on("click", (event) => { setLocationMode("manual"); setPickerPosition(event.lngLat.lat, event.lngLat.lng, false); });
    hotspotMap.on("load", renderHotspotMap);
  }

  function renderHotspotMap() {
    if (!hotspotMap) return;
    hotspotMarkers.forEach((marker) => marker.remove()); hotspotMarkers = [];
    const filter = $("filter-status").value;
    reports.forEach((report) => {
      if (filter !== "all" && report.status !== filter) return;
      const marker = new maplibregl.Marker({ element: markerElement(report) }).setLngLat([Number(report.lng), Number(report.lat)]).addTo(hotspotMap);
      marker.getElement().addEventListener("click", () => openHotspotDialog(report));
      hotspotMarkers.push(marker);
    });
    const data = { type: "FeatureCollection", features: getCriticalReports().map((report) => circlePolygon(report)) };
    if (hotspotMap.getSource("critical-circles")) hotspotMap.getSource("critical-circles").setData(data);
    else {
      hotspotMap.addSource("critical-circles", { type: "geojson", data });
      hotspotMap.addLayer({ id: "critical-circles", type: "fill", source: "critical-circles", paint: { "fill-color": "#dc2626", "fill-opacity": 0.16, "fill-outline-color": "#dc2626" } });
    }
  }

  function setLocationMode(mode) {
    const manual = mode === "manual";
    $("btn-location-gps").setAttribute("aria-pressed", String(!manual));
    $("btn-location-map").setAttribute("aria-pressed", String(manual));
  }

  function setPickerPosition(lat, lng, fly = true) {
    lat = Number(lat); lng = Number(lng);
    $("report-lat").value = lat.toFixed(5); $("report-lng").value = lng.toFixed(5);
    if (!pickerMap) return;
    const position = [lng, lat];
    if (!pickerMarker) {
      pickerMarker = new maplibregl.Marker({ draggable: true, color: "#dc2626" }).setLngLat(position).addTo(pickerMap);
      pickerMarker.on("dragend", () => { const point = pickerMarker.getLngLat(); setPickerPosition(point.lat, point.lng, false); });
    } else pickerMarker.setLngLat(position);
    if (fly) pickerMap.flyTo({ center: position, zoom: 16 });
    $("report-open-maps").href = `https://www.google.com/maps?q=${lat.toFixed(5)},${lng.toFixed(5)}`;
  }

  function drawPickerMarker() {
    const lat = Number.parseFloat($("report-lat").value), lng = Number.parseFloat($("report-lng").value);
    if (Number.isFinite(lat) && Number.isFinite(lng)) setPickerPosition(lat, lng, true);
  }

  function switchTab(name) {
    document.querySelectorAll('[role="tab"]').forEach((button) => button.setAttribute("aria-selected", String(button.dataset.tab === name)));
    ["map", "report", "dashboard"].forEach((key) => $("tab-" + key).hidden = key !== name);
    if (name === "map" && hotspotMap) { hotspotMap.resize(); renderHotspotMap(); }
    if (name === "report" && pickerMap) pickerMap.resize();
    if (name === "dashboard") updateDashboard();
  }

  function compressImage(file) {
    if (!file) return Promise.resolve("");
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const image = new Image();
        image.onload = () => {
          const scale = Math.min(1, 640 / image.naturalWidth);
          const canvas = document.createElement("canvas");
          canvas.width = Math.max(1, Math.round(image.naturalWidth * scale)); canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
          canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
          resolve(canvas.toDataURL("image/jpeg", 0.6));
        };
        image.onerror = () => reject(new Error("Could not read that image.")); image.src = reader.result;
      };
      reader.onerror = () => reject(new Error("Could not read that image.")); reader.readAsDataURL(file);
    });
  }

  function openHotspotDialog(report) {
    selectedReportId = report.id; activeAfterPhoto = "";
    $("detail-before-photo").src = report.beforePhoto || "";
    $("detail-severity").textContent = report.severity + " / 5";
    $("detail-coords").textContent = Number(report.lat).toFixed(5) + ", " + Number(report.lng).toFixed(5);
    $("detail-timestamp").textContent = new Date(report.timestamp).toLocaleString();
    $("detail-notes").textContent = report.notes || "No notes provided.";
    $("detail-open-maps").href = "https://www.google.com/maps?q=" + report.lat + "," + report.lng;
    $("detail-maps-link").hidden = false;
    $("detail-after-photo-camera").value = ""; $("detail-after-photo-upload").value = "";
    $("btn-mark-cleaned").hidden = report.status === "cleaned";
    $("btn-mark-cleaned").disabled = report.status === "cleaned";
    $("btn-delete-report").hidden = !isDeveloperAuthenticated();
    if (typeof $("hotspot-dialog").showModal === "function") $("hotspot-dialog").showModal();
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
    const fields = ["id", "timestamp", "status", "severity", "lat", "lng", "notes", "cleanedAt"];
    const lines = [fields.join(",")];
    reports.forEach((report) => lines.push(fields.map((field) => { const text = report[field] == null ? "" : String(report[field]); return /[",\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text; }).join(",")));
    const url = URL.createObjectURL(new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8" }));
    const anchor = document.createElement("a"); anchor.href = url; anchor.download = "klang-river-reports.csv";
    document.body.appendChild(anchor); anchor.click(); anchor.remove(); URL.revokeObjectURL(url);
  }

  document.querySelectorAll('[role="tab"]').forEach((button) => button.addEventListener("click", () => switchTab(button.dataset.tab)));
  $("filter-status").addEventListener("change", renderHotspotMap);
  $("btn-reset-demo").addEventListener("click", () => { resetDemoData(); renderHotspotMap(); updateDashboard(); });

  $("btn-take-photo").addEventListener("click", () => $("report-photo-camera").click());
  $("btn-upload-photo").addEventListener("click", () => $("report-photo-upload").click());
  async function handleReportPhoto(file) {
    if (!file) return;
    try { activeReportPhoto = await compressImage(file); $("photo-preview").src = activeReportPhoto; $("photo-preview").hidden = false; } catch (error) { alert(error.message); }
  }
  $("report-photo-camera").addEventListener("change", (event) => handleReportPhoto(event.target.files[0]));
  $("report-photo-upload").addEventListener("change", (event) => handleReportPhoto(event.target.files[0]));

  $("btn-detail-take-photo").addEventListener("click", () => $("detail-after-photo-camera").click());
  $("btn-detail-upload-photo").addEventListener("click", () => $("detail-after-photo-upload").click());
  async function handleAfterPhoto(file) { if (file) { try { activeAfterPhoto = await compressImage(file); } catch (error) { alert(error.message); } } }
  $("detail-after-photo-camera").addEventListener("change", (event) => handleAfterPhoto(event.target.files[0]));
  $("detail-after-photo-upload").addEventListener("change", (event) => handleAfterPhoto(event.target.files[0]));

  $("report-severity").addEventListener("input", (event) => $("severity-output").textContent = event.target.value);
  $("btn-location-gps").addEventListener("click", () => {
    setLocationMode("gps");
    if (!navigator.geolocation) { alert("Geolocation is not supported. Enter coordinates or use Manual Pin Drop."); return; }
    navigator.geolocation.getCurrentPosition((position) => setPickerPosition(position.coords.latitude, position.coords.longitude, true), () => alert("GPS is unavailable. Enter coordinates or use Manual Pin Drop."), { enableHighAccuracy: true, timeout: 6000 });
  });
  $("btn-location-map").addEventListener("click", () => { setLocationMode("manual"); if (pickerMap) pickerMap.resize(); });
  $("report-lat").addEventListener("input", drawPickerMarker); $("report-lng").addEventListener("input", drawPickerMarker);

  $("btn-close-dialog").addEventListener("click", () => $("hotspot-dialog").close());
  $("btn-mark-cleaned").addEventListener("click", () => {
    const report = reports.find((item) => item.id === selectedReportId); if (!report) return;
    if (activeAfterPhoto) report.afterPhoto = activeAfterPhoto;
    report.status = "cleaned"; report.cleanedAt = new Date().toISOString(); saveReports();
    $("hotspot-dialog").close(); renderHotspotMap(); updateDashboard();
  });
  $("btn-delete-report").addEventListener("click", () => { if (!isDeveloperAuthenticated()) return; deleteReport(selectedReportId); $("hotspot-dialog").close(); renderHotspotMap(); updateDashboard(); });

  $("report-form").addEventListener("submit", (event) => {
    event.preventDefault();
    if (!activeReportPhoto) { alert("Please take or upload a photo before submitting."); return; }
    const lat = Number.parseFloat($("report-lat").value), lng = Number.parseFloat($("report-lng").value);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) { alert("Please choose a GPS location or plot a point on the map."); return; }
    reports.push({ id: "report-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8), beforePhoto: activeReportPhoto, lat, lng, severity: Number($("report-severity").value), notes: $("report-notes").value.trim(), status: "dirty", timestamp: new Date().toISOString() });
    saveReports(); sessionCount += 1; $("session-count").textContent = String(sessionCount);
    activeReportPhoto = ""; $("photo-preview").hidden = true; $("photo-preview").removeAttribute("src");
    $("report-photo-camera").value = ""; $("report-photo-upload").value = ""; $("report-notes").value = "";
    $("btn-view-on-map").hidden = false; $("save-toast").hidden = false;
    window.clearTimeout(window.saveToastTimer); window.saveToastTimer = window.setTimeout(() => $("save-toast").hidden = true, 2600);
    renderHotspotMap(); updateDashboard();
  });

  $("btn-view-on-map").addEventListener("click", () => { $("btn-view-on-map").hidden = true; switchTab("map"); });
  $("btn-export-csv").addEventListener("click", exportCsv);

  $("btn-dev-sign-in").addEventListener("click", () => {
    if (isDeveloperAuthenticated()) { sessionStorage.removeItem(DEV_SESSION_KEY); updateDeveloperControls(); return; }
    $("dev-login-error").textContent = ""; $("dev-login-form").reset(); $("dev-login-dialog").showModal();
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

  loadReports(); setLocationMode("gps"); updateDeveloperControls(); updateDashboard(); initMaps();
})()
