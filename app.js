const GEO_FR = "https://data.geopf.fr/geocodage/search";
const GEO_WORLD = "https://geocoding-api.open-meteo.com/v1/search";
const MAX_LINES = 400;
const COPY_LABEL = "Copier pour Flourish";
const CSV_LABEL = "Télécharger le CSV";

const EXAMPLES = {
  fr: "Lyon\nSaint-Denis\nSaint-Denis (93)\nSaint-Etienne\nBrest",
  world: "San Francisco, Californie\nKuala Lumpur\nDelhi (Inde)\nTokyo\nBrazzaville",
};

const INTROS = {
  fr: "Une commune par ligne. En cas d’homonyme, précisez le département : Saint-Denis (93).",
  world: "Une ville par ligne. Pour un homonyme : Delhi (Inde) ou San Francisco, Californie.",
};

const STATUS_LABEL = {
  ok: "Validée",
  check: "À choisir",
  ko: "Introuvable",
  error: "Erreur",
};

const $ = (id) => document.getElementById(id);

const citiesInput = $("cities-input");
const geocodeBtn = $("geocode-btn");
const intro = $("intro");
const tabFr = $("tab-fr");
const tabWorld = $("tab-world");
const progressWrap = $("progress-wrap");
const progressText = $("progress-text");
const progressFill = $("progress-fill");
const progressBar = progressFill.parentElement;
const inputError = $("input-error");
const resultsRow = $("results-row");
const resultsBody = $("results-body");
const resultsSummary = $("results-summary");
const copyBtn = $("copy-btn");
const downloadCsvBtn = $("download-csv-btn");
const toastEl = $("toast");
const deleteConfirm = $("delete-confirm");
const deleteConfirmText = $("delete-confirm-text");
const deleteCancelBtn = $("delete-cancel-btn");
const deleteOkBtn = $("delete-ok-btn");
const siteHeader = $("site-header");

const sessions = {
  fr: { text: EXAMPLES.fr, example: true, entries: [] },
  world: { text: EXAMPLES.world, example: true, entries: [] },
};

let mode = "fr";
let runToken = 0;
let map = null;
let mapReady = Promise.resolve();
let markers = [];
let highlighted = null;
let pendingDelete = null;
let toastTimer = null;

function norm(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/œ/g, "oe")
    .replace(/æ/g, "ae")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/['’?]/g, "")
    .replace(/[-–—]/g, " ")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function splitHint(raw) {
  const text = raw.trim();
  const paren = text.match(/^(.*?)\s*\(([^)]+)\)\s*$/);
  if (paren && paren[1].trim()) return { query: paren[1].trim(), hint: paren[2].trim() };
  const dep = text.match(/^(.*?)\s+(\d{2,3}|2[ABab])$/);
  if (dep && dep[1].trim().length >= 2) return { query: dep[1].trim(), hint: dep[2].trim() };
  const comma = text.indexOf(",");
  if (comma > 0) {
    const query = text.slice(0, comma).trim();
    const hint = text.slice(comma + 1).trim();
    if (query && hint) return { query, hint };
  }
  return { query: text, hint: "" };
}

function shortContext(context) {
  return String(context || "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .slice(0, 2)
    .join(", ");
}

function matchesHint(candidate, hint) {
  const raw = hint.trim();
  const folded = norm(hint);
  if (!folded) return false;
  if (/^(\d{2,3}|2[ab])$/i.test(raw)) return norm(candidate.dep) === norm(raw);
  const blob = norm([candidate.admin1, candidate.country, candidate.countryCode, candidate.detail, candidate.dep]
    .filter(Boolean)
    .join(" "));
  return blob.includes(folded);
}

function sortCandidates(list, territory) {
  const copy = list.slice();
  if (territory === "world") copy.sort((a, b) => (b.population || 0) - (a.population || 0));
  else copy.sort((a, b) => (b.score || 0) - (a.score || 0));
  return copy;
}

function decide(candidates, hint, territory) {
  if (!candidates.length) return { status: "ko", chosen: null, options: [] };
  const exact = candidates.filter((candidate) => candidate.exact);
  let options = exact.length ? exact.slice() : candidates.slice();
  if (hint) {
    const narrowed = options.filter((candidate) => matchesHint(candidate, hint));
    if (narrowed.length) options = narrowed;
  }
  options = sortCandidates(options, territory);
  const auto = options.length === 1 && (options[0].exact || Boolean(hint));
  if (auto) {
    return { status: "ok", chosen: options[0], options: sortCandidates(candidates, territory) };
  }
  return { status: "check", chosen: null, options };
}

function optionLabel(candidate) {
  const place = candidate.detail || [candidate.admin1, candidate.country].filter(Boolean).join(", ");
  const pop = candidate.population
    ? ` · ${Number(candidate.population).toLocaleString("fr-FR")} hab.`
    : "";
  return place ? `${candidate.label} — ${place}${pop}` : candidate.label;
}

function parseLines(text) {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

async function fetchJson(url, signal) {
  const opts = { signal, headers: { Accept: "application/json" } };
  let response = await fetch(url, opts);
  if (response.status === 429 || response.status === 503) {
    await sleep(1000);
    response = await fetch(url, opts);
  }
  if (!response.ok) throw new Error("HTTP " + response.status);
  return response.json();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function pool(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  async function run() {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await worker(items[index], index);
    }
  }
  const workers = Math.min(limit, items.length) || 0;
  await Promise.all(Array.from({ length: workers }, run));
  return results;
}

async function geocodeFrance(query, signal) {
  const params = new URLSearchParams({
    q: query,
    index: "address",
    type: "municipality",
    limit: "15",
    autocomplete: "0",
  });
  const data = await fetchJson(`${GEO_FR}?${params}`, signal);
  const seen = new Set();
  const candidates = [];
  for (const feature of data.features || []) {
    const props = feature.properties || {};
    const city = props.city || props.name || "";
    const code = props.citycode || "";
    const coords = feature.geometry && feature.geometry.coordinates;
    if (!city || !coords || seen.has(code || city)) continue;
    if (code) seen.add(code);
    const context = props.context || "";
    const dep = context.split(",")[0].trim();
    candidates.push({
      id: `fr-${candidates.length}`,
      label: city,
      detail: shortContext(context),
      dep,
      code,
      lon: coords[0],
      lat: coords[1],
      score: props.score || 0,
      country: "France",
      exact: norm(city) === norm(query),
    });
  }
  const features = data.features || [];
  const truncated = features.length >= 15 && candidates.length > 0 && candidates.every((candidate) => candidate.exact);
  return { candidates, truncated };
}

async function geocodeWorld(query, signal) {
  const params = new URLSearchParams({
    name: query,
    count: "10",
    language: "fr",
    format: "json",
  });
  const data = await fetchJson(`${GEO_WORLD}?${params}`, signal);
  const results = data.results || [];
  const places = results.filter((item) => String(item.feature_code || "").startsWith("PPL"));
  const source = places.length ? places : results;
  const seen = new Set();
  const candidates = [];
  for (const item of source) {
    if (item.latitude == null || item.longitude == null || !item.name) continue;
    const key = [norm(item.name), norm(item.admin1), norm(item.country), item.latitude.toFixed(2)].join("|");
    if (seen.has(key)) continue;
    seen.add(key);
    const admin1 = item.admin1 || "";
    const country = item.country || "";
    candidates.push({
      id: `w-${candidates.length}`,
      label: item.name,
      admin1,
      country,
      countryCode: item.country_code || "",
      detail: [admin1, country].filter(Boolean).join(", "),
      dep: "",
      lon: item.longitude,
      lat: item.latitude,
      population: item.population || 0,
      score: 0,
      exact: norm(item.name) === norm(query),
    });
  }
  const truncated = results.length >= 10 && candidates.length > 0 && candidates.every((candidate) => candidate.exact);
  return { candidates, truncated };
}

function saveCurrentDraft() {
  sessions[mode].text = citiesInput.value;
  sessions[mode].example = citiesInput.classList.contains("is-example");
}

function showSession(next) {
  saveCurrentDraft();
  mode = next;
  const session = sessions[mode];
  citiesInput.value = session.text;
  citiesInput.classList.toggle("is-example", session.example);
  intro.textContent = INTROS[mode];
  tabFr.setAttribute("aria-selected", mode === "fr" ? "true" : "false");
  tabWorld.setAttribute("aria-selected", mode === "world" ? "true" : "false");
  hideError();
  render();
}

function hideError() {
  inputError.classList.add("hidden");
  inputError.textContent = "";
}

function showError(message) {
  inputError.textContent = message;
  inputError.classList.remove("hidden");
}

function setProgress(done, total) {
  const pct = total ? Math.round((done / total) * 100) : 0;
  progressFill.style.width = pct + "%";
  progressBar.setAttribute("aria-valuenow", String(pct));
  progressText.textContent = `Géocodage… ${done.toLocaleString("fr-FR")}/${total.toLocaleString("fr-FR")}`;
}

function setBusy(busy) {
  geocodeBtn.disabled = busy;
  tabFr.disabled = busy;
  tabWorld.disabled = busy;
  geocodeBtn.textContent = busy ? "Géocodage…" : "Géocoder";
  progressWrap.classList.toggle("hidden", !busy);
}

async function geocode() {
  hideError();
  if (citiesInput.classList.contains("is-example")) citiesInput.classList.remove("is-example");
  const lines = parseLines(citiesInput.value);
  if (!lines.length) {
    showError("Indiquez au moins une ville, une par ligne.");
    return;
  }
  if (lines.length > MAX_LINES) {
    showError(`Limite de ${MAX_LINES.toLocaleString("fr-FR")} villes par envoi. Découpez la liste.`);
    return;
  }

  const token = ++runToken;
  const territory = mode;
  const controller = new AbortController();
  setBusy(true);
  setProgress(0, lines.length);
  let done = 0;

  try {
    const entries = await pool(lines, territory === "fr" ? 4 : 3, async (raw) => {
      if (token !== runToken) return null;
      const { query, hint } = splitHint(raw);
      const entry = { raw, query, hint, territory, status: "ko", chosen: null, options: [], note: "" };
      try {
        if (query.length < 2) {
          entry.status = "ko";
        } else {
          const result = territory === "fr"
            ? await geocodeFrance(query, controller.signal)
            : await geocodeWorld(query, controller.signal);
          const decision = decide(result.candidates, hint, territory);
          entry.status = decision.status;
          entry.chosen = decision.chosen;
          entry.options = decision.options;
          if (result.truncated && decision.status === "check") {
            entry.note = "Liste limitée aux premiers homonymes.";
          }
        }
      } catch (error) {
        if (error.name === "AbortError") throw error;
        entry.status = "error";
        entry.note = "Le service n’a pas répondu.";
      }
      done += 1;
      if (token === runToken) setProgress(done, lines.length);
      return entry;
    });
    if (token !== runToken) return;
    sessions[territory].entries = entries.filter(Boolean);
    sessions[territory].text = citiesInput.value;
    sessions[territory].example = false;
    render();
    $("results-anchor").scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (error) {
    if (error.name !== "AbortError" && token === runToken) {
      showError("Géocodage interrompu. Réessayez dans un instant.");
    }
  } finally {
    if (token === runToken) setBusy(false);
  }
}

function summaryText(entries) {
  if (!entries.length) return "";
  const counts = { ok: 0, check: 0, ko: 0, error: 0 };
  entries.forEach((entry) => { counts[entry.status] = (counts[entry.status] || 0) + 1; });
  const parts = [];
  if (counts.ok) parts.push(`${counts.ok.toLocaleString("fr-FR")} validée${counts.ok > 1 ? "s" : ""}`);
  if (counts.check) parts.push(`${counts.check.toLocaleString("fr-FR")} à choisir`);
  if (counts.ko) parts.push(`${counts.ko.toLocaleString("fr-FR")} introuvable${counts.ko > 1 ? "s" : ""}`);
  if (counts.error) parts.push(`${counts.error.toLocaleString("fr-FR")} erreur${counts.error > 1 ? "s" : ""}`);
  return parts.join(" · ");
}

function ensureMap() {
  if (map || typeof maplibregl === "undefined") return;
  map = new maplibregl.Map({
    container: "map",
    style: "https://tiles.openfreemap.org/styles/positron",
    center: [2.4, 46.6],
    zoom: 4.2,
    attributionControl: false,
  });
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-left");
  map.addControl(new maplibregl.AttributionControl({ compact: true }), "bottom-right");
  mapReady = new Promise((resolve) => map.once("load", resolve));
}

function clearMarkers() {
  markers.forEach((marker) => marker.remove());
  markers = [];
}

function fitMap(entries) {
  if (!map) return;
  const points = entries.filter((entry) => entry.status === "ok" && entry.chosen);
  if (!points.length) {
    map.jumpTo({ center: mode === "fr" ? [2.4, 46.6] : [10, 22], zoom: mode === "fr" ? 4.2 : 1.2 });
    return;
  }
  if (points.length === 1) {
    map.jumpTo({
      center: [points[0].chosen.lon, points[0].chosen.lat],
      zoom: mode === "fr" ? 7.2 : 4,
    });
    return;
  }
  const bounds = new maplibregl.LngLatBounds();
  points.forEach((entry) => bounds.extend([entry.chosen.lon, entry.chosen.lat]));
  map.fitBounds(bounds, {
    padding: { top: 32, right: 32, bottom: 56, left: 32 },
    maxZoom: 8,
    duration: 0,
  });
}

function paintMap(entries, territory) {
  ensureMap();
  if (!map) return;
  mapReady.then(() => {
    if (mode !== territory || sessions[mode].entries !== entries) return;
    clearMarkers();
    entries.forEach((entry) => {
      entry.markerEl = null;
      if (entry.status !== "ok" || !entry.chosen) return;
      const el = document.createElement("div");
      el.className = "marker-echos";
      const tip = `${entry.chosen.label}${entry.chosen.detail ? " — " + entry.chosen.detail : ""}`;
      el.title = tip;
      const marker = new maplibregl.Marker({ element: el })
        .setLngLat([entry.chosen.lon, entry.chosen.lat])
        .addTo(map);
      el.addEventListener("mouseenter", () => setHighlight(entry));
      el.addEventListener("mouseleave", () => setHighlight(null));
      el.addEventListener("click", () => {
        setHighlight(entry);
        entry.rowEl?.scrollIntoView({ block: "nearest" });
      });
      markers.push(marker);
      entry.markerEl = el;
    });
    map.resize();
    fitMap(entries);
  });
}

function setHighlight(entry) {
  if (highlighted === entry) return;
  if (highlighted && highlighted.rowEl) highlighted.rowEl.classList.remove("row-highlight");
  if (highlighted && highlighted.markerEl) highlighted.markerEl.classList.remove("marker-echos-active");
  highlighted = entry;
  if (!entry) return;
  entry.rowEl?.classList.add("row-highlight");
  entry.markerEl?.classList.add("marker-echos-active");
}

function render() {
  const entries = sessions[mode].entries;
  const hasRun = entries.length > 0;
  resultsRow.classList.toggle("visible", hasRun);
  resultsSummary.textContent = summaryText(entries);
  resultsBody.replaceChildren();
  setHighlight(null);

  entries.forEach((entry, index) => {
    const row = document.createElement("tr");
    if (entry.status === "ok" && entry.chosen) row.classList.add("has-point");
    entry.rowEl = row;

    const removeCell = document.createElement("td");
    removeCell.className = "col-remove";
    const removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.className = "btn-remove-row";
    removeBtn.dataset.remove = String(index);
    removeBtn.setAttribute("aria-label", `Supprimer ${entry.raw}`);
    removeBtn.textContent = "×";
    removeCell.appendChild(removeBtn);

    const queryCell = document.createElement("td");
    queryCell.className = "cell-query";
    queryCell.textContent = entry.raw;

    const statusCell = document.createElement("td");
    const badge = document.createElement("span");
    badge.className = `status-badge status-${entry.status}`;
    badge.textContent = STATUS_LABEL[entry.status] || entry.status;
    statusCell.appendChild(badge);

    const placeCell = document.createElement("td");
    placeCell.className = "cell-place";
    if (entry.status === "ko" || entry.status === "error") {
      const missing = document.createElement("span");
      missing.className = "cell-missing";
      missing.textContent = entry.status === "error" ? entry.note || "Erreur" : "Aucun résultat";
      placeCell.appendChild(missing);
    } else if (entry.options.length > 1 || entry.status === "check") {
      const select = document.createElement("select");
      select.className = "homonym-select";
      select.dataset.index = String(index);
      select.setAttribute("aria-label", `Choisir la ville pour ${entry.raw}`);
      if (entry.status === "check") {
        const placeholder = document.createElement("option");
        placeholder.value = "";
        placeholder.textContent = "Choisir…";
        select.appendChild(placeholder);
      }
      entry.options.forEach((candidate) => {
        const option = document.createElement("option");
        option.value = candidate.id;
        option.textContent = optionLabel(candidate);
        if (entry.chosen && entry.chosen.id === candidate.id) option.selected = true;
        select.appendChild(option);
      });
      placeCell.appendChild(select);
    } else if (entry.chosen) {
      const name = document.createElement("strong");
      name.textContent = entry.chosen.label;
      const detail = document.createElement("span");
      detail.className = "place-detail";
      detail.textContent = entry.chosen.detail || "";
      placeCell.append(name, detail);
    }
    if (entry.note && entry.status !== "error") {
      const note = document.createElement("span");
      note.className = "row-note";
      note.textContent = entry.note;
      placeCell.appendChild(note);
    }

    row.append(removeCell, queryCell, statusCell, placeCell);
    resultsBody.appendChild(row);
  });

  const exportable = entries.some((entry) => entry.status === "ok" && entry.chosen);
  copyBtn.disabled = !exportable;
  downloadCsvBtn.disabled = !exportable;

  if (hasRun) paintMap(entries, mode);
}

function exportRows() {
  return sessions[mode].entries.filter((entry) => entry.status === "ok" && entry.chosen);
}

function countryOf(entry) {
  return entry.territory === "fr" ? "France" : (entry.chosen.country || "");
}

function precisionOf(entry) {
  return entry.territory === "fr" ? "commune" : "ville";
}

function flourishText() {
  const header = ["name", "name_proper", "latitude", "longitude", "country", "precision"];
  const lines = [header.join("\t")];
  exportRows().forEach((entry) => {
    lines.push([
      entry.raw,
      entry.chosen.label,
      entry.chosen.lat.toFixed(5),
      entry.chosen.lon.toFixed(5),
      countryOf(entry),
      precisionOf(entry),
    ].join("\t"));
  });
  return lines.join("\n");
}

function csvCell(value) {
  const text = String(value ?? "");
  const safe = /^[=+\-@]/.test(text) ? `'${text}` : text;
  if (/[;"\n\r]/.test(safe)) return `"${safe.replace(/"/g, '""')}"`;
  return safe;
}

function csvText() {
  const header = ["saisie", "nom", "latitude", "longitude", "contexte", "pays"];
  const lines = [header.join(";")];
  exportRows().forEach((entry) => {
    lines.push([
      entry.raw,
      entry.chosen.label,
      entry.chosen.lat.toFixed(5),
      entry.chosen.lon.toFixed(5),
      entry.chosen.detail || "",
      countryOf(entry),
    ].map(csvCell).join(";"));
  });
  return "\ufeff" + lines.join("\n");
}

function flashButton(button, label, timerSlot) {
  button.textContent = label;
  button.classList.add("is-copied");
  clearTimeout(timerSlot.id);
  timerSlot.id = setTimeout(() => {
    button.textContent = timerSlot.base;
    button.classList.remove("is-copied");
  }, 1800);
}

const copyFlash = { id: null, base: COPY_LABEL };
const csvFlash = { id: null, base: CSV_LABEL };

function showToast(message) {
  toastEl.textContent = message;
  toastEl.classList.add("visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove("visible"), 2400);
}

async function copyFlourish() {
  const text = flourishText();
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    flashButton(copyBtn, "Copié", copyFlash);
  } catch (error) {
    showToast("La copie a échoué. Téléchargez le CSV.");
  }
}

function downloadCsv() {
  const blob = new Blob([csvText()], { type: "text/csv;charset=utf-8" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = mode === "fr" ? "rene-des-cartes-france.csv" : "rene-des-cartes-monde.csv";
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(link.href);
  flashButton(downloadCsvBtn, "Téléchargé", csvFlash);
}

function askRemove(index) {
  const entry = sessions[mode].entries[index];
  if (!entry) return;
  pendingDelete = index;
  deleteConfirmText.textContent = `Supprimer « ${entry.raw} » de la liste ?`;
  deleteConfirm.classList.remove("hidden");
  deleteCancelBtn.focus();
}

function closeRemove() {
  pendingDelete = null;
  deleteConfirm.classList.add("hidden");
}

function confirmRemove() {
  if (pendingDelete == null) return;
  const entries = sessions[mode].entries;
  entries.splice(pendingDelete, 1);
  citiesInput.value = entries.map((entry) => entry.raw).join("\n");
  citiesInput.classList.remove("is-example");
  sessions[mode].text = citiesInput.value;
  sessions[mode].example = false;
  closeRemove();
  render();
}

function updateHeaderOffset() {
  document.documentElement.style.setProperty("--header-offset", `${siteHeader.offsetHeight}px`);
}

citiesInput.value = EXAMPLES.fr;
citiesInput.classList.add("is-example");
intro.textContent = INTROS.fr;

citiesInput.addEventListener("focus", () => {
  if (!citiesInput.classList.contains("is-example")) return;
  citiesInput.value = "";
  citiesInput.classList.remove("is-example");
});

citiesInput.addEventListener("keydown", (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
    event.preventDefault();
    geocode();
  }
});

tabFr.addEventListener("click", () => { if (mode !== "fr") showSession("fr"); });
tabWorld.addEventListener("click", () => { if (mode !== "world") showSession("world"); });
geocodeBtn.addEventListener("click", geocode);
copyBtn.addEventListener("click", copyFlourish);
downloadCsvBtn.addEventListener("click", downloadCsv);

resultsBody.addEventListener("change", (event) => {
  const select = event.target.closest("select.homonym-select");
  if (!select) return;
  const entry = sessions[mode].entries[Number(select.dataset.index)];
  if (!entry) return;
  entry.chosen = entry.options.find((candidate) => candidate.id === select.value) || null;
  entry.status = entry.chosen ? "ok" : "check";
  render();
});

resultsBody.addEventListener("click", (event) => {
  const remove = event.target.closest("[data-remove]");
  if (remove) {
    askRemove(Number(remove.dataset.remove));
    return;
  }
  if (event.target.closest("select, button")) return;
  const row = event.target.closest("tr");
  if (!row) return;
  const entry = sessions[mode].entries.find((item) => item.rowEl === row);
  if (!entry || !entry.chosen || !map) return;
  setHighlight(entry);
  map.easeTo({ center: [entry.chosen.lon, entry.chosen.lat], zoom: Math.max(map.getZoom(), 7) });
});

resultsBody.addEventListener("mouseover", (event) => {
  const row = event.target.closest("tr");
  if (!row || !resultsBody.contains(row)) return;
  const entry = sessions[mode].entries.find((item) => item.rowEl === row);
  if (entry && entry.chosen) setHighlight(entry);
});

resultsBody.addEventListener("mouseout", (event) => {
  const row = event.target.closest("tr");
  if (!row) return;
  const next = event.relatedTarget && event.relatedTarget.closest
    ? event.relatedTarget.closest("tr")
    : null;
  if (next === row) return;
  setHighlight(null);
});

deleteCancelBtn.addEventListener("click", closeRemove);
deleteOkBtn.addEventListener("click", confirmRemove);
deleteConfirm.addEventListener("click", (event) => {
  if (event.target === deleteConfirm) closeRemove();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !deleteConfirm.classList.contains("hidden")) closeRemove();
});

updateHeaderOffset();
window.addEventListener("resize", updateHeaderOffset);
