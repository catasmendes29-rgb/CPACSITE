import http from "node:http";
import { copyFile, readFile, writeFile, mkdir, stat } from "node:fs/promises";
import { randomUUID, createHash, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { syncZerozeroResults, fetchZerozeroMatches } from "./src/zerozero/zerozeroSync.js";
import { buildZerozeroReview, applyZerozeroReview } from "./src/zerozero/zerozeroReview.js";
import { createDriveStore } from "./src/drive/driveStore.js";
import { applyMatchControl, closeExpiredMatches } from "./src/live/matchControls.js";
import { mergeMatchCorrections } from "./src/live/matchCorrections.js";
import { assertMatchDevice, claimMatchDevice } from "./src/live/delegateAccess.js";
import { MATCH_TEAMS, availableFormats, matchFormat, competitionDefinition } from "./public/matchFormats.js";
import { mergeCalendar } from "./src/calendar/calendar.js";
import { mergePlayerMinutes } from "./src/players/playerMinutes.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 4173);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const DB_PATH = path.join(DATA_DIR, "db.json");
const BACKUP_DIR = path.join(DATA_DIR, "backups");
const OUTPUT_DIR = process.env.OUTPUT_DIR || path.join(__dirname, "outputs");
const SOURCE_DIR =
  process.env.CASA_PIA_SOURCE_DIR ||
  "C:/Users/catas/OneDrive - Universidade do Algarve/Ambiente de Trabalho/CASA PIA AC";
const SOURCE_XLSX =
  process.env.CASA_PIA_XLSX || path.join(SOURCE_DIR, "Casa pia.xlsx");
const DEFAULT_SOURCE_XLSX_URL = "";
const SOURCE_XLSX_URL = process.env.CASA_PIA_XLSX_URL || DEFAULT_SOURCE_XLSX_URL;
const AUTO_SYNC_MINUTES = Number(process.env.CASA_PIA_AUTO_SYNC_MINUTES || 0);
const EXCEL_URL_SYNC_ENABLED = String(process.env.CASA_PIA_ENABLE_EXCEL_URL_SYNC || "0") === "1";
const ZEROZERO_AUTO_SYNC_MINUTES = Number(process.env.ZEROZERO_AUTO_SYNC_MINUTES || 0);
const ZEROZERO_AUTO_SYNC_SEASON = process.env.ZEROZERO_AUTO_SYNC_SEASON || "2024/2025";
const ZEROZERO_AUTO_SYNC_UNTIL_CURRENT = String(process.env.ZEROZERO_AUTO_SYNC_UNTIL_CURRENT || "1") === "1";
const EXCEL_DEFAULT_SEASON = process.env.CASA_PIA_EXCEL_SEASON || "2025/2026";
const SPORTS_RESET_VERSION = "bd26_27_2026_10_02_photo_links_no_seniores_v4";
let lastSync = null;
let lastZerozeroSync = null;
const driveStore = createDriveStore({ fileId: process.env.GOOGLE_DRIVE_FILE_ID, credentialsJson: process.env.GOOGLE_SERVICE_ACCOUNT_JSON });
let driveRestorePromise;
let databaseQueue = Promise.resolve();
const zerozeroReviews = new Map();
function requireReviewAdmin(req) {
  const expected = process.env.CPAC_ADMIN_PASSWORD;
  if (!expected) throw Object.assign(new Error("Configura CPAC_ADMIN_PASSWORD no Render para ativar a verificacao da Catarina."), { statusCode: 503 });
  const digest = value => createHash('sha256').update(String(value || '')).digest();
  if (!timingSafeEqual(digest(req.headers['x-admin-password']), digest(expected))) {
    throw Object.assign(new Error("Palavra-passe da Catarina invalida."), { statusCode: 403 });
  }
}
let bundledCalendar;
let bundledPlayerPhotos;
let bundledPlayerMinutes;
let bundledMatchCorrections;
async function mergeBundledMatchCorrections(db) {
  if (bundledMatchCorrections === undefined) {
    const file = path.join(__dirname, "data", "match-corrections.json");
    bundledMatchCorrections = await exists(file) ? JSON.parse(await readFile(file, "utf8")) : null;
  }
  return bundledMatchCorrections ? mergeMatchCorrections(db, bundledMatchCorrections) : false;
}
async function mergeBundledPlayerMinutes(db) {
  if (bundledPlayerMinutes === undefined) {
    const file = path.join(__dirname, "data", "player-minutes.json");
    bundledPlayerMinutes = await exists(file) ? JSON.parse(await readFile(file, "utf8")) : null;
  }
  return bundledPlayerMinutes ? mergePlayerMinutes(db, bundledPlayerMinutes) : false;
}
async function mergeBundledPlayerPhotos(db) {
  if (bundledPlayerPhotos === undefined) {
    const file = path.join(__dirname, "data", "player-photos.json");
    bundledPlayerPhotos = await exists(file) ? JSON.parse(await readFile(file, "utf8")) : null;
  }
  if (!bundledPlayerPhotos) return false;
  const photos = new Map(bundledPlayerPhotos.players.map(player => [`${player.level}:${playerKey(player.name)}`, player.photoUrl]));
  let changed = false;
  for (const player of db.players) {
    const sourceName = player.id === "Sub15_Rita_Benfica" && player.name === "Rita Moura" ? "Rita Benfica" : player.name;
    const photoUrl = photos.get(`${player.level}:${playerKey(sourceName)}`);
    if (photoUrl && photoUrl !== player.photoUrl) {
      player.photoUrl = photoUrl;
      changed = true;
    }
  }
  return changed;
}
async function mergeBundledCalendar(db) {
  if (bundledCalendar === undefined) {
    bundledCalendar = { matches: [] };
    for (const name of ["calendar.json", "calendar-sub19-phase2.json"]) {
      const file = path.join(__dirname, "data", name);
      if (await exists(file)) bundledCalendar.matches.push(...JSON.parse(await readFile(file, "utf8")).matches);
    }
  }
  return bundledCalendar ? mergeCalendar(db, bundledCalendar) : false;
}
function withDatabaseLock(action) {
  const result = databaseQueue.then(action);
  databaseQueue = result.catch(() => {});
  return result;
}

async function restoreDriveDb() {
  if (!driveStore.enabled) return;
  if (!driveRestorePromise) {
    driveRestorePromise = (async () => {
      const remote = await driveStore.read();
      const local = JSON.parse((await readFile(DB_PATH, "utf8")).replace(/^\uFEFF/, ""));
      await writeFile(DB_PATH, JSON.stringify({ ...local, ...remote }, null, 2), "utf8");
      console.log(`Dados restaurados do Excel no Drive: ${remote.matches.length} jogos.`);
    })().catch(error => { driveRestorePromise = undefined; throw error; });
  }
  await driveRestorePromise;
}

async function spreadsheetTool() {
  try {
    return await import("@oai/artifact-tool");
  } catch {
    return null;
  }
}

async function xlsxTool() {
  try {
    return await import("xlsx");
  } catch {
    return null;
  }
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".webp": "image/webp",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

async function exists(file) {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

function cleanLevel(value) {
  const text = String(value || "").trim().toLowerCase();
  if (text.includes("13")) return "Sub13";
  if (text.includes("15")) return "Sub15";
  if (text.includes("17")) return "Sub17";
  if (text.includes("19")) return "Sub19";
  return String(value || "").trim();
}

function pick(record, keys) {
  for (const key of keys) {
    if (record[key] !== undefined) return record[key];
  }
  return null;
}

function normalizeHeader(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function pickByNormalizedHeader(record, candidates) {
  const wanted = candidates.map(normalizeHeader);
  for (const [key, value] of Object.entries(record)) {
    const normalized = normalizeHeader(key);
    if (wanted.includes(normalized)) return value;
  }
  return null;
}

function firstUrlFromRecord(record) {
  for (const value of Object.values(record)) {
    const match = String(value || "").match(/https?:\/\/\S+/i);
    if (match) return match[0].replaceAll("&amp;", "&");
  }
  return "";
}

function firstUrl(value) {
  const match = String(value || "").match(/https?:\/\/\S+/i);
  return match ? match[0].replaceAll("&amp;", "&") : "";
}

function isDirectPhotoUrl(url) {
  return /imagehandler|\.((png)|(jpe?g)|(webp)|(gif)|(svg))($|[?#])/i.test(String(url || ""));
}

function hasWorkbookSheet(workbook, sheetName) {
  return workbook.SheetNames.some((name) => normalizeHeader(name) === normalizeHeader(sheetName));
}

function playerId(level, name) {
  return `${level}_${String(name)
    .trim()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_|_$/g, "")}`;
}

function playerKey(name) {
  return String(name || "")
    .trim()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function slugKey(value) {
  return playerKey(value).replace(/\s+/g, "_");
}

function fixMojibake(value) {
  let text = String(value || "");
  const replacements = {
    "ÃƒÂ¡": "á", "ÃƒÂÁ": "Á",
    "ÃƒÂ©": "é", "ÃƒÂ‰": "É",
    "ÃƒÂ­": "í", "ÃƒÂÍ": "Í",
    "ÃƒÂ³": "ó", "ÃƒÂ“": "Ó",
    "ÃƒÂº": "ú", "ÃƒÂš": "Ú",
    "ÃƒÂ¢": "â", "ÃƒÂª": "ê", "ÃƒÂ´": "ô",
    "ÃƒÂ£": "ã", "ÃƒÂµ": "õ",
    "ÃƒÂ§": "ç", "ÃƒÂ‡": "Ç",
  };
  for (const [bad, good] of Object.entries(replacements)) text = text.replaceAll(bad, good);
  try {
    for (let i = 0; i < 3 && /[ÃÂâ]/.test(text); i += 1) {
      const fixed = Buffer.from(text, "latin1").toString("utf8").replace(/\uFFFD/g, "").trim();
      if (!fixed || fixed === text) break;
      text = fixed;
    }
    return text;
  } catch {
    return text;
  }
}

function cleanStoredText(value) {
  return fixMojibake(value).replace(/\s+/g, " ").trim();
}

function ensureBaseShape(db) {
  let changed = false;
  db.meta ||= { club: "Casa Pia AC" };
  db.teams ||= [];
  db.players ||= [];
  db.matches ||= [];
  db.events ||= [];
  db.matchReports ||= {};
  db.liveGames ||= {};
  db.hiddenLiveGames ||= [];
  db.deletedMatchIds ||= [];
  const requiredTeams = MATCH_TEAMS;
  for (const team of requiredTeams) {
    if (!db.teams.some((item) => item.level === team.level)) {
      db.teams.push({ ...team });
      changed = true;
    } else {
      const existing = db.teams.find(item => item.level === team.level);
      if (existing.format !== team.format || existing.label !== team.label) {
        Object.assign(existing, team);
        changed = true;
      }
    }
  }
  for (const match of db.matches) {
    if (!match.season) {
      match.season = EXCEL_DEFAULT_SEASON;
      changed = true;
    }
    for (const key of ["opponent", "competition", "round", "venue", "level"]) {
      const cleaned = cleanStoredText(match[key]);
      if (match[key] && cleaned !== match[key]) {
        match[key] = cleaned;
        changed = true;
      }
    }
  }
  for (const player of db.players) {
    if (player.id === "Sub15_Rita_Benfica" && player.name === "Rita Benfica") {
      player.name = "Rita Moura";
      changed = true;
    }
    const cleanName = cleanStoredText(player.name);
    if (player.name && cleanName !== player.name) {
      player.name = cleanName;
      changed = true;
    }
    for (const item of player.history || []) {
      if (!item.season) {
        item.season = EXCEL_DEFAULT_SEASON;
        changed = true;
      }
      for (const key of ["opponent", "role"]) {
        const cleaned = cleanStoredText(item[key]);
        if (item[key] && cleaned !== item[key]) {
          item[key] = cleaned;
          changed = true;
        }
      }
    }
  }
  const rosterAdditions = [
    { id: "Sub15_Clara_Matos", level: "Sub15", name: "Clara Matos" },
    { id: "Sub13_Carolina_Antunes", level: "Sub13", name: "Carolina Antunes" },
    { id: "Sub17_Lara_Casquinho", level: "Sub17", name: "Lara Casquinho" },
    { id: "Sub17_Matilde_Salgueiro", level: "Sub17", name: "Matilde Salgueiro" },
    { id: "Sub15_Alicia_Moutinho", level: "Sub15", name: "Alicia Moutinho" },
  ];
  for (const addition of rosterAdditions) {
    const exists = db.players.some(player => player.id === addition.id || (player.level === addition.level
      && String(player.name || "").trim().localeCompare(addition.name, "pt", { sensitivity: "base" }) === 0));
    if (!exists) {
      db.players.push({ ...addition, number: "", position: "", birthYear: "", photoUrl: "", profileUrl: "", history: [] });
      changed = true;
    }
  }
  for (const report of Object.values(db.matchReports)) {
    for (const field of ["starters", "lineupSlots", "bench"]) {
      if (report[field]?.includes("Rita Benfica")) {
        report[field] = report[field].map(name => name === "Rita Benfica" ? "Rita Moura" : name);
        changed = true;
      }
    }
  }
  for (const event of db.events) {
    for (const field of ["playerName", "assistName", "inPlayerName", "outPlayerName"]) {
      if (event[field] === "Rita Benfica") {
        event[field] = "Rita Moura";
        changed = true;
      }
    }
  }
  const deleted = new Set(db.deletedMatchIds || []);
  const beforeMatches = db.matches.length;
  db.matches = db.matches.filter((match) => !deleted.has(match.id));
  if (db.matches.length !== beforeMatches) changed = true;

  const matchIds = new Set(db.matches.map((match) => match.id));
  for (const matchId of Object.keys(db.matchReports || {})) {
    if (!matchIds.has(matchId) || deleted.has(matchId)) {
      delete db.matchReports[matchId];
      changed = true;
    }
  }
  const beforeEvents = db.events.length;
  db.events = db.events.filter((event) => matchIds.has(event.matchId) && !deleted.has(event.matchId));
  if (db.events.length !== beforeEvents) changed = true;

  for (const matchId of Object.keys(db.liveGames || {})) {
    if (!matchIds.has(matchId) || deleted.has(matchId)) {
      delete db.liveGames[matchId];
      changed = true;
    }
  }
  const beforeHidden = db.hiddenLiveGames.length;
  db.hiddenLiveGames = db.hiddenLiveGames.filter((matchId) => matchIds.has(matchId) && !deleted.has(matchId));
  if (db.hiddenLiveGames.length !== beforeHidden) changed = true;

  if (db.live?.matchId && (!matchIds.has(db.live.matchId) || deleted.has(db.live.matchId))) {
    db.live = null;
    changed = true;
  }

  if (db.zerozero?.matches) {
    const beforeZerozero = db.zerozero.matches.length;
    db.zerozero.matches = db.zerozero.matches.filter((match) => matchIds.has(match.id) && !deleted.has(match.id));
    if (db.zerozero.matches.length !== beforeZerozero) changed = true;
  }
  if (db.zerozero?.seasons) {
    for (const season of Object.keys(db.zerozero.seasons)) {
      const beforeSeason = db.zerozero.seasons[season].length;
      db.zerozero.seasons[season] = db.zerozero.seasons[season].filter((match) => matchIds.has(match.id) && !deleted.has(match.id));
      if (db.zerozero.seasons[season].length !== beforeSeason) changed = true;
    }
  }
  return changed;
}

function numberValue(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

function buildPlayerHistory(values) {
  const headers = (values[0] || []).map((header) => String(header || "").trim());
  const byPlayer = new Map();
  for (const row of values.slice(1)) {
    const record = Object.fromEntries(headers.map((header, index) => [header || `col${index}`, row[index] ?? ""]));
    const name = String(pick(record, ["Jogadoras", "Jogadora", "Nome"]) || "").trim();
    const opponent = String(pick(record, ["Equipa Adversária", "Equipa Adversaria", "Adversário", "Adversario"]) || "").trim();
    if (!name || !opponent) continue;
    const item = {
      opponent,
      season: String(pick(record, ["Época", "Epoca", "Temporada", "Season"]) || EXCEL_DEFAULT_SEASON).trim(),
      role: String(pick(record, ["Papel", "Função", "Funcao"]) || "").trim() || "-",
      minutes: pick(record, ["Tempo de Jogo (min)", "Minutos", "Tempo de Jogo"]) ?? "",
      yellows: numberValue(pick(record, ["Cartões Amarelos", "Cartoes Amarelos", "Amarelos"])),
      reds: numberValue(pick(record, ["Cartões Vermelhos", "Cartoes Vermelhos", "Vermelhos"])),
      goals: numberValue(pick(record, ["Golos", "Golos Marcados"])),
      assists: numberValue(pick(record, ["Assistências", "Assistencias", "Assist."])),
    };
    const key = playerKey(name);
    if (!byPlayer.has(key)) byPlayer.set(key, []);
    byPlayer.get(key).push(item);
  }
  return byPlayer;
}

async function sheetValues(workbook, sheetName) {
  const sheet = workbook.worksheets.getItem(sheetName);
  return sheet.getUsedRange(true).values;
}

async function importWorkbook() {
  const buffer = await readFile(SOURCE_XLSX);
  return importWorkbookBuffer(buffer, SOURCE_XLSX);
}

async function importWorkbookLegacy() {
  const tool = await spreadsheetTool();
  if (!tool) {
    throw new Error("Importação XLSX indisponível neste ambiente. Usa um data/db.json já criado ou instala a ferramenta de spreadsheet.");
  }
  const { FileBlob, SpreadsheetFile } = tool;
  const input = await FileBlob.load(SOURCE_XLSX);
  const workbook = await SpreadsheetFile.importXlsx(input);
  const rows = await sheetValues(workbook, "TUDO");
  const headers = rows[0].map((h) => String(h || ""));

  const matches = rows
    .slice(1)
    .filter((row) => row.some((cell) => cell !== null && cell !== ""))
    .map((row, index) => {
      const record = Object.fromEntries(headers.map((h, i) => [h || `col${i}`, row[i] ?? null]));
      const goalsFor = record["Golos Marcados"];
      const goalsAgainst = record["Golos Sofridos"];
      return {
        id: record.ID_Jogo || `jogo_${index + 1}`,
        opponent: record["Equipa Adv"] || "",
        round: record.Jornada || "",
        venue: record.Local || "",
        level: cleanLevel(pick(record, ["Escalão", "Escalão"])),
        competition: pick(record, ["Competição", "Competicao"]) || "",
        season: String(pick(record, ["Época", "Epoca", "Temporada", "Season"]) || EXCEL_DEFAULT_SEASON).trim(),
        goalsFor: goalsFor ?? null,
        goalsAgainst: goalsAgainst ?? null,
        status: goalsFor === null || goalsAgainst === null ? "scheduled" : "finished",
      };
    });

  const rosterSheets = {
    Sub19: "Jogardoras SUB19",
    Sub17: "Jogadoras SUB17",
    Sub15: "Jogadoras SUB15",
    Sub13: "Jogadoras SUB13",
  };
  const players = [];

  for (const [level, sheetName] of Object.entries(rosterSheets)) {
    const values = await sheetValues(workbook, sheetName);
    const historyByPlayer = buildPlayerHistory(values);
    const seen = new Set();
    for (const row of values.slice(1)) {
      const name = String(row[1] || "").trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      const key = playerKey(name);
      players.push({ id: playerId(level, name), level, name, number: "", position: "", history: historyByPlayer.get(key) || [] });
    }
  }

  return {
    meta: {
      club: "Casa Pia AC",
      createdAt: new Date().toISOString(),
      sourceDir: SOURCE_DIR,
      sourceWorkbook: SOURCE_XLSX,
    },
    teams: MATCH_TEAMS.map(team => ({ ...team })),
    players,
    matches,
    matchReports: {},
    live: null,
    events: [],
  };
}

function importPlayerDatabaseWorkbook(workbook, sheetRows, filename = "upload.xlsx") {
  const players = [];
  const seen = new Set();
  const knownLevels = ["Sub13", "Sub15", "Sub17", "Sub19"];
  const sheets = workbook.SheetNames.filter((sheetName) => {
    const level = cleanLevel(sheetName);
    return knownLevels.includes(level);
  });

  for (const sheetName of sheets) {
    const level = cleanLevel(sheetName);
    const rows = sheetRows(sheetName);
    if (rows.length < 5) continue;
    const headers = (rows[3] || []).map((header, index) => String(header || `Coluna ${index + 1}`).trim());
    for (const row of rows.slice(4)) {
      if (!row.some((cell) => cell !== null && cell !== "")) continue;
      const record = Object.fromEntries(headers.map((header, index) => [header || `col${index}`, row[index] ?? ""]));
      const name = cleanStoredText(pickByNormalizedHeader(record, ["Nome", "Jogadora", "Jogadoras", "Atleta"]));
      if (!name || name.toLowerCase() === "nome") continue;
      const key = `${level}_${playerKey(name)}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const rawProfileLink = String(pickByNormalizedHeader(record, ["link", "perfil", "ficha", "ficha fpf", "link ficha"]) || "").trim();
      const rawPhotoLink = String(pickByNormalizedHeader(record, ["foto", "fotografia", "imagem", "url foto", "link foto"]) || "").trim();
      const urlFromLink = firstUrl(rawProfileLink);
      const urlFromPhoto = firstUrl(rawPhotoLink);
      const anyUrl = firstUrlFromRecord(record);
      const profileUrl = isDirectPhotoUrl(urlFromLink) ? "" : (urlFromLink || (!isDirectPhotoUrl(anyUrl) ? anyUrl : ""));
      const photoUrl = urlFromPhoto || (isDirectPhotoUrl(urlFromLink) ? urlFromLink : "");
      const link = String(profileUrl || "")
        .trim()
        .replaceAll("&amp;", "&");
      const position = cleanStoredText(pickByNormalizedHeader(record, ["Posição", "Posicao"]));
      const number = String(pickByNormalizedHeader(record, ["Nº Camisola", "No Camisola", "Numero Camisola", "Número Camisola"]) || "").trim();
      const birthYear = String(pickByNormalizedHeader(record, ["Ano", "Ano Nascimento"]) || "").trim();

      const sub13NameOnly = level === "Sub13";
      players.push({
        id: playerId(level, name),
        level,
        name,
        number: sub13NameOnly ? "" : number,
        position: sub13NameOnly ? "" : position,
        birthYear: sub13NameOnly ? "" : birthYear,
        photoUrl: isDirectPhotoUrl(photoUrl) ? photoUrl : "",
        profileUrl: sub13NameOnly ? "" : link,
        history: [],
      });
    }
  }

  return {
    meta: {
      club: "Casa Pia AC",
      createdAt: new Date().toISOString(),
      sourceWorkbook: filename,
      sportsRecordsResetVersion: SPORTS_RESET_VERSION,
      importMode: "players-bd26-27",
      note: "Base de jogadoras 26/27 importada ignorando as primeiras 3 linhas de cada folha. Registos desportivos anteriores foram limpos.",
    },
    teams: MATCH_TEAMS.map(team => ({ ...team })),
    players,
    matches: [],
    matchReports: {},
    live: null,
    liveGames: {},
    hiddenLiveGames: [],
    deletedMatchIds: [],
    zerozero: {},
    events: [],
  };
}

async function importWorkbookBuffer(buffer, filename = "upload.xlsx") {
  const XLSX = await xlsxTool();
  if (!XLSX) {
    throw new Error("Importacao XLSX indisponivel. Executa npm install para instalar a dependencia xlsx.");
  }

  const workbook = XLSX.read(buffer, { type: "buffer", cellDates: false });
  const sheetRows = (sheetName) => {
    const sheet = workbook.Sheets[sheetName];
    return sheet ? XLSX.utils.sheet_to_json(sheet, { header: 1, defval: null }) : [];
  };
  if (!hasWorkbookSheet(workbook, "TUDO")) {
    return importPlayerDatabaseWorkbook(workbook, sheetRows, filename);
  }
  const photoRows = sheetRows("Plantel");
  const photoMap = new Map();
  for (const row of photoRows.slice(1)) {
    const name = String(row[0] || "").trim();
    const photoUrl = String(row[2] || "").trim().replaceAll("&amp;", "&");
    if (name && photoUrl) photoMap.set(playerKey(name), photoUrl);
  }

  const rows = sheetRows("TUDO");
  if (!rows.length) throw new Error("O Excel importado nao tem a folha TUDO.");
  const headers = rows[0].map((h) => String(h || ""));

  const matches = rows
    .slice(1)
    .filter((row) => row.some((cell) => cell !== null && cell !== ""))
    .map((row, index) => {
      const record = Object.fromEntries(headers.map((h, i) => [h || `col${i}`, row[i] ?? null]));
      const goalsFor = record["Golos Marcados"];
      const goalsAgainst = record["Golos Sofridos"];
      return {
        id: record.ID_Jogo || `jogo_${index + 1}`,
        opponent: record["Equipa Adv"] || "",
        round: record.Jornada || "",
        venue: record.Local || "",
        level: cleanLevel(pick(record, ["Escalão", "Escalao"])),
        competition: pick(record, ["Competição", "Competicao"]) || "",
        season: String(pick(record, ["Época", "Epoca", "Temporada", "Season"]) || EXCEL_DEFAULT_SEASON).trim(),
        goalsFor: goalsFor ?? null,
        goalsAgainst: goalsAgainst ?? null,
        status: goalsFor === null || goalsAgainst === null ? "scheduled" : "finished",
      };
    });

  const rosterSheets = {
    Sub19: "Jogardoras SUB19",
    Sub17: "Jogadoras SUB17",
    Sub15: "Jogadoras SUB15",
    Sub13: "Jogadoras SUB13",
  };
  const players = [];

  for (const [level, sheetName] of Object.entries(rosterSheets)) {
    const values = sheetRows(sheetName);
    const historyByPlayer = buildPlayerHistory(values);
    const seen = new Set();
    for (const row of values.slice(1)) {
      const name = String(row[1] || "").trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      const key = playerKey(name);
      players.push({
        id: playerId(level, name),
        level,
        name,
        number: "",
        position: "",
        photoUrl: photoMap.get(key) || "",
        history: historyByPlayer.get(key) || [],
      });
    }
  }

  return {
    meta: {
      club: "Casa Pia AC",
      createdAt: new Date().toISOString(),
      sourceDir: SOURCE_DIR,
      sourceWorkbook: filename,
    },
    teams: MATCH_TEAMS.map(team => ({ ...team })),
    players,
    matches,
    matchReports: {},
    live: null,
    events: [],
  };
}

function preserveAppData(imported, current) {
  if (imported.meta?.sportsRecordsResetVersion) {
    return {
      ...imported,
      meta: {
        ...(imported.meta || {}),
        previousDatabaseUpdatedAt: current.meta?.updatedAt || null,
      },
    };
  }
  const deleted = new Set(current.deletedMatchIds || []);
  imported.matches = (imported.matches || []).filter((match) => !deleted.has(match.id));
  const importedIds = new Set((imported.matches || []).map((match) => match.id));
  const preservedMatches = (current.matches || [])
    .filter((match) => !deleted.has(match.id))
    .filter((match) => !importedIds.has(match.id))
    .filter((match) => match.source === "ZEROZERO" || match.season !== EXCEL_DEFAULT_SEASON);
  return {
    ...imported,
    matches: [...(imported.matches || []), ...preservedMatches],
    events: current.events || [],
    matchReports: current.matchReports || {},
    liveGames: current.liveGames || {},
    hiddenLiveGames: current.hiddenLiveGames || [],
    deletedMatchIds: current.deletedMatchIds || [],
    zerozero: current.zerozero || imported.zerozero || {},
    live: current.live || null,
  };
}

async function importWorkbookUrl(url = SOURCE_XLSX_URL) {
  if (!url) throw new Error("CASA_PIA_XLSX_URL nao esta configurado.");
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Nao foi possivel descarregar o Excel (${response.status}).`);
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  return importWorkbookBuffer(buffer, url);
}

async function syncFromConfiguredUrl(currentDb) {
  if (!EXCEL_URL_SYNC_ENABLED) {
    throw new Error("Sincronizacao Excel URL desativada para evitar repor a base antiga. Define CASA_PIA_ENABLE_EXCEL_URL_SYNC=1 apenas se quiseres voltar a usar esse link.");
  }
  if (currentDb.meta?.sportsRecordsResetVersion === SPORTS_RESET_VERSION) {
    throw new Error("Base 26/27 ativa: a sincronizacao Excel URL antiga esta bloqueada para nao repor resultados e jogadoras antigos.");
  }
  const imported = await importWorkbookUrl();
  const db = preserveAppData(imported, currentDb);
  db.meta.importedAt = new Date().toISOString();
  db.meta.syncMode = "url";
  db.meta.sourceWorkbookUrl = SOURCE_XLSX_URL;
  await saveDb(db);
  lastSync = { ok: true, at: db.meta.importedAt, source: "url" };
  return db;
}

async function seedPersistentDb() {
  if (await exists(DB_PATH)) return;
  const bundledDb = path.join(__dirname, "data", "db.json");
  if (bundledDb !== DB_PATH && (await exists(bundledDb))) {
    const seed = await readFile(bundledDb, "utf8");
    await mkdir(DATA_DIR, { recursive: true });
    await writeFile(DB_PATH, seed, "utf8");
  }
}

async function mergeBundledSeasonSeed(db) {
  const bundledDb = path.join(__dirname, "data", "db.json");
  if (bundledDb === DB_PATH || !(await exists(bundledDb))) return false;
  const bundled = JSON.parse((await readFile(bundledDb, "utf8")).replace(/^\uFEFF/, ""));
  if (bundled.meta?.sportsRecordsResetVersion) return false;
  const seedMatches = (bundled.matches || []).filter((match) => match.season === "2024/2025");
  if (!seedMatches.length) return false;
  const current2425 = (db.matches || []).filter((match) => match.season === "2024/2025").length;
  if (current2425 >= seedMatches.length) return false;
  const byId = new Map((db.matches || []).map((match) => [match.id, match]));
  const deleted = new Set(db.deletedMatchIds || []);
  seedMatches.forEach((match) => {
    if (!deleted.has(match.id) && !byId.has(match.id)) byId.set(match.id, match);
  });
  db.matches = [...byId.values()].sort((a, b) =>
    `${a.season || ""}${a.level}${a.date || ""}${a.time || ""}`.localeCompare(`${b.season || ""}${b.level}${b.date || ""}${b.time || ""}`)
  );
  db.meta.seeded2425At = new Date().toISOString();
  return true;
}

async function applyBundledSportsReset(db) {
  const bundledDb = path.join(__dirname, "data", "db.json");
  if (bundledDb === DB_PATH || !(await exists(bundledDb))) return false;
  const bundled = JSON.parse((await readFile(bundledDb, "utf8")).replace(/^\uFEFF/, ""));
  const resetVersion = bundled.meta?.sportsRecordsResetVersion;
  if (!resetVersion || db.meta?.sportsRecordsResetVersion === resetVersion) return false;

  const deleted = new Set(db.deletedMatchIds || []);
  const allowedLevels = new Set((bundled.teams || []).map((team) => team.level));
  const manualMatches = (db.matches || []).filter((match) => match.source === "MANUAL" && allowedLevels.has(match.level) && !deleted.has(match.id));
  const manualMatchIds = new Set(manualMatches.map((match) => match.id));
  const manualReports = Object.fromEntries(
    Object.entries(db.matchReports || {}).filter(([matchId]) => manualMatchIds.has(matchId))
  );
  const manualLiveGames = Object.fromEntries(
    Object.entries(db.liveGames || {}).filter(([matchId]) => manualMatchIds.has(matchId))
  );
  const manualEvents = (db.events || []).filter((event) => manualMatchIds.has(event.matchId));
  const manualHiddenLiveGames = (db.hiddenLiveGames || []).filter((matchId) => manualMatchIds.has(matchId));
  const manualLive = db.live?.matchId && manualMatchIds.has(db.live.matchId) ? db.live : null;

  db.meta = {
    ...(db.meta || {}),
    ...(bundled.meta || {}),
    sportsRecordsResetVersion: resetVersion,
    sportsRecordsResetAppliedAt: new Date().toISOString(),
    manualMatchesPreserved: manualMatches.length,
  };
  db.teams = bundled.teams || [];
  db.players = bundled.players || [];
  db.matches = [...(bundled.matches || []), ...manualMatches];
  db.events = manualEvents;
  db.matchReports = manualReports;
  db.live = manualLive;
  db.liveGames = manualLiveGames;
  db.hiddenLiveGames = manualHiddenLiveGames;
  db.deletedMatchIds = [...deleted];
  db.zerozero = {};
  return true;
}

async function loadDb() {
  await mkdir(DATA_DIR, { recursive: true });
  await seedPersistentDb();
  await restoreDriveDb();
  if (!(await exists(DB_PATH))) {
    if (SOURCE_XLSX_URL) {
      const imported = await importWorkbookUrl();
      await writeFile(DB_PATH, JSON.stringify(imported, null, 2), "utf8");
      return imported;
    }
    if (!(await exists(SOURCE_XLSX))) {
      throw new Error(`Base de dados não encontrada em ${DB_PATH}. Publica o ficheiro data/db.json ou configura CASA_PIA_XLSX.`);
    }
    const imported = await importWorkbook();
    await writeFile(DB_PATH, JSON.stringify(imported, null, 2), "utf8");
    return imported;
  }
  const text = await readFile(DB_PATH, "utf8");
  const db = JSON.parse(text.replace(/^\uFEFF/, ""));
  const changedReset = driveStore.enabled ? false : await applyBundledSportsReset(db);
  const changedShape = ensureBaseShape(db);
  const changedPhotos = await mergeBundledPlayerPhotos(db);
  const changedSeed = await mergeBundledSeasonSeed(db);
  const changedCorrections = await mergeBundledMatchCorrections(db);
  const changedExpired = closeExpiredMatches(db);
  const changedResults = syncFinishedLiveResults(db);
  const changedCalendar = await mergeBundledCalendar(db);
  const changedMinutes = await mergeBundledPlayerMinutes(db);
  if (changedReset || changedShape || changedPhotos || changedSeed || changedCorrections || changedExpired || changedResults || changedCalendar || changedMinutes) {
    if (changedCorrections) await backupDb("correcoes-confirmadas");
    db.meta.migratedAt = new Date().toISOString();
    await saveDb(db);
  }
  return db;
}

async function saveDb(db) {
  closeExpiredMatches(db);
  await mergeBundledCalendar(db);
  syncFinishedLiveResults(db);
  db.meta.updatedAt = new Date().toISOString();
  if (driveStore.enabled) await driveStore.write(db);
  await writeFile(DB_PATH, JSON.stringify(db, null, 2), "utf8");
}

async function backupDb(reason = "alteracao") {
  if (!(await exists(DB_PATH))) return null;
  await mkdir(BACKUP_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const target = path.join(BACKUP_DIR, `db-${stamp}-${slugKey(reason)}.json`);
  await copyFile(DB_PATH, target);
  return target;
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : {};
}

function send(res, status, payload, type = "application/json; charset=utf-8") {
  const body = typeof payload === "string" || Buffer.isBuffer(payload) ? payload : JSON.stringify(payload);
  res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(body);
}

function notFound(res) {
  send(res, 404, { error: "Não encontrado" });
}

function currentMatch(db) {
  return db.matches.find((match) => match.id === db.live?.matchId) || null;
}

function ensureLiveGames(db) {
  db.liveGames ||= {};
  if (db.live?.matchId) {
    db.liveGames[db.live.matchId] ||= db.live;
  }
  return db.liveGames;
}

function syncFinishedLiveResults(db) {
  const games = { ...(db.liveGames || {}) };
  if (db.live?.matchId) games[db.live.matchId] = db.live;
  let changed = false;
  for (const [matchId, live] of Object.entries(games)) {
    if (!live.liveEnded) continue;
    const match = db.matches.find((item) => item.id === matchId);
    if (!match) continue;
    const goalsFor = Number(live.homeScore ?? 0);
    const goalsAgainst = Number(live.awayScore ?? 0);
    if (!Number.isFinite(goalsFor) || !Number.isFinite(goalsAgainst)) continue;
    if (match.goalsFor === goalsFor && match.goalsAgainst === goalsAgainst && match.status === "finished") continue;
    match.goalsFor = goalsFor;
    match.goalsAgainst = goalsAgainst;
    match.status = "finished";
    match.updatedAt = live.updatedAt || new Date().toISOString();
    changed = true;
  }
  return changed;
}

function applyEventToLive(db, event) {
  ensureLiveGames(db);
  const live = db.liveGames[event.matchId] || (db.live?.matchId === event.matchId ? db.live : null);
  if (!live) return;
  if (event.team === "Casa Pia" && event.type === "Golo") live.homeScore += 1;
  if (event.team === "Adversário" && event.type === "Golo") live.awayScore += 1;
  if (event.team === "Casa Pia" && event.type === "Canto") live.cornersFor += 1;
  if (event.team === "Adversário" && event.type === "Canto") live.cornersAgainst += 1;
  if (!live.liveEnded) live.status = live.status || "Em direto";
  live.period = event.period || live.period || "Jogo";
  live.updatedAt = new Date().toISOString();
  db.liveGames[event.matchId] = live;
  if (db.live?.matchId === event.matchId) db.live = live;
}

function recomputeLiveFromEvents(db, matchId) {
  const live = (db.liveGames || {})[matchId] || (db.live?.matchId === matchId ? db.live : null);
  if (!live) return;
  live.homeScore = 0;
  live.awayScore = 0;
  live.cornersFor = 0;
  live.cornersAgainst = 0;
  db.events
    .filter((event) => event.matchId === matchId)
    .slice()
    .reverse()
    .forEach((event) => {
      if (event.team === "Casa Pia" && event.type === "Golo") live.homeScore += 1;
      if (event.team === "Adversário" && event.type === "Golo") live.awayScore += 1;
      if (event.team === "Casa Pia" && event.type === "Canto") live.cornersFor += 1;
      if (event.team === "Adversário" && event.type === "Canto") live.cornersAgainst += 1;
    });
  live.updatedAt = new Date().toISOString();
  db.liveGames ||= {};
  db.liveGames[matchId] = live;
  if (db.live?.matchId === matchId) db.live = live;
}

async function exportXlsx(db) {
  const tool = await spreadsheetTool();
  if (!tool) {
    const filename = `casa-pia-registos-${new Date().toISOString().slice(0, 10)}.json`;
    const target = path.join(OUTPUT_DIR, filename);
    await mkdir(OUTPUT_DIR, { recursive: true });
    await writeFile(target, JSON.stringify(db, null, 2), "utf8");
    return { filename, href: `/outputs/${filename}`, path: target };
  }
  const { SpreadsheetFile, Workbook } = tool;
  await mkdir(OUTPUT_DIR, { recursive: true });
  const workbook = Workbook.create();

  const jogos = workbook.worksheets.add("Jogos");
  jogos.getRange("A1:H1").values = [["ID_Jogo", "Escalão", "Competição", "Adversário", "Local", "Jornada", "Golos CP", "Golos Adv"]];
  jogos.getRangeByIndexes(1, 0, db.matches.length, 8).values = db.matches.map((m) => [
    m.id,
    m.level,
    m.competition,
    m.opponent,
    m.venue,
    m.round,
    m.goalsFor,
    m.goalsAgainst,
  ]);

  const atletas = workbook.worksheets.add("Jogadoras");
  atletas.getRange("A1:E1").values = [["ID", "Escalão", "Nome", "Número", "Posição"]];
  atletas.getRangeByIndexes(1, 0, db.players.length, 5).values = db.players.map((p) => [p.id, p.level, p.name, p.number, p.position]);

  const eventos = workbook.worksheets.add("Eventos");
  eventos.getRange("A1:L1").values = [["Data", "ID_Jogo", "Período", "Tipo", "Equipa", "Jogadora", "Assistência", "Sai", "Entra", "Cantos CP", "Cantos Adv", "Notas"]];
  if (db.events.length) {
    eventos.getRangeByIndexes(1, 0, db.events.length, 12).values = db.events.map((e) => [
      e.createdAt,
      e.matchId,
      e.period,
      e.type,
      e.team,
      e.playerName,
      e.assistName,
      e.outPlayerName,
      e.inPlayerName,
      e.cornersFor,
      e.cornersAgainst,
      e.notes,
    ]);
  }

  const relatorios = workbook.worksheets.add("Relatorios");
  relatorios.getRange("A1:H1").values = [["ID_Jogo", "Tática", "Titulares", "Suplentes", "Notas", "Criado", "Atualizado", "Delegado"]];
  const reports = Object.entries(db.matchReports);
  if (reports.length) {
    relatorios.getRangeByIndexes(1, 0, reports.length, 8).values = reports.map(([matchId, report]) => [
      matchId,
      report.tactic || "",
      (report.starters || []).join(", "),
      (report.bench || []).join(", "),
      report.notes || "",
      report.createdAt || "",
      report.updatedAt || "",
      report.delegate || "",
    ]);
  }

  for (const sheet of [jogos, atletas, eventos, relatorios]) {
    sheet.getRange("A1:Z1").format = { fill: "#111111", font: { color: "#FFFFFF", bold: true } };
    sheet.freezePanes.freezeRows(1);
    sheet.getUsedRange().format.autofitColumns();
  }

  const filename = `casa-pia-registos-${new Date().toISOString().slice(0, 10)}.xlsx`;
  const target = path.join(OUTPUT_DIR, filename);
  const file = await SpreadsheetFile.exportXlsx(workbook);
  await file.save(target);
  return { filename, href: `/outputs/${filename}`, path: target };
}

async function api(req, res, url) {
  let db = await loadDb();
  const deviceId = typeof req.headers["x-delegate-device"] === "string" ? req.headers["x-delegate-device"].slice(0, 128) : "";

  if (req.method === "GET" && url.pathname === "/api/bootstrap") {
    ensureLiveGames(db);
    db.hiddenLiveGames ||= [];
    send(res, 200, { ...db, currentMatch: currentMatch(db) });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/reload-source") {
    if (db.meta?.sportsRecordsResetVersion === SPORTS_RESET_VERSION) {
      send(res, 409, { error: "Base 26/27 ativa: recarregar o Excel local antigo esta bloqueado." });
      return;
    }
    db = preserveAppData(await importWorkbook(), db);
    await saveDb(db);
    send(res, 200, { ...db, currentMatch: currentMatch(db) });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/import-xlsx") {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const filename = req.headers["x-filename"] || "upload.xlsx";
    db = preserveAppData(await importWorkbookBuffer(Buffer.concat(chunks), filename), db);
    db.meta.importedAt = new Date().toISOString();
    await saveDb(db);
    send(res, 200, { ...db, currentMatch: currentMatch(db) });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/sync-excel-url") {
    db = await syncFromConfiguredUrl(db);
    send(res, 200, { ...db, currentMatch: currentMatch(db), sync: lastSync });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/sync-status") {
    send(res, 200, {
      configured: Boolean(SOURCE_XLSX_URL && EXCEL_URL_SYNC_ENABLED),
      autoSyncMinutes: EXCEL_URL_SYNC_ENABLED ? AUTO_SYNC_MINUTES : 0,
      lastSync,
      zerozero: {
        configured: true,
        autoSyncMinutes: ZEROZERO_AUTO_SYNC_MINUTES,
        autoSyncSeason: ZEROZERO_AUTO_SYNC_SEASON,
        untilCurrent: ZEROZERO_AUTO_SYNC_UNTIL_CURRENT,
        lastSync: lastZerozeroSync || db.zerozero?.lastSync || null,
      },
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/results") {
    send(res, 200, {
      current: db.matches || [],
      zerozero: db.zerozero?.matches || [],
      zerozeroStatus: lastZerozeroSync || db.zerozero?.lastSync || null,
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/zerozero-review") {
    requireReviewAdmin(req);
    const body = await readBody(req);
    const season = String(body.season || '');
    if (!/^20\d{2}\/20\d{2}$/.test(season) || Number(season.slice(5)) !== Number(season.slice(0, 4)) + 1) {
      send(res, 400, { error: 'Seleciona uma epoca valida.' }); return;
    }
    const sources = [], warnings = [];
    for (const level of ['Sub13', 'Sub15', 'Sub17', 'Sub19']) {
      try { sources.push(...(await fetchZerozeroMatches({ season, levels: [level] })).matches); }
      catch (error) { warnings.push(`${level}: ${error.message}`); }
    }
    const review = buildZerozeroReview(db, sources, season);
    review.warnings.push(...warnings, 'Sub13 Futebol de 7: sem fonte ZeroZero configurada; mantido sem alteracoes.');
    review.id = randomUUID();
    review.createdAt = Date.now();
    for (const [id, item] of zerozeroReviews) if (Date.now() - item.createdAt > 15 * 60 * 1000) zerozeroReviews.delete(id);
    if (zerozeroReviews.size >= 20) zerozeroReviews.delete(zerozeroReviews.keys().next().value);
    zerozeroReviews.set(review.id, review);
    send(res, 200, review); return;
  }
  if (req.method === 'POST' && url.pathname === '/api/zerozero-review/apply') {
    requireReviewAdmin(req);
    const body = await readBody(req);
    const review = zerozeroReviews.get(body.reviewId);
    if (!review || Date.now() - review.createdAt > 15 * 60 * 1000 || !Array.isArray(body.matchIds)) {
      send(res, 409, { error: 'Verificacao expirada. Volta a verificar antes de aplicar.' }); return;
    }
    await backupDb('antes-verificacao-zerozero');
    const report = applyZerozeroReview(db, review, body.matchIds);
    if (report.changed.length) await saveDb(db);
    zerozeroReviews.delete(review.id);
    send(res, 200, { report, db }); return;
  }
  if (req.method === "POST" && url.pathname === "/api/sync-zerozero") {
    const body = await readBody(req);
    try {
      const result = await syncZerozeroResults(db, {
        dryRun: Boolean(body.dryRun),
        updateResults: body.updateResults !== false,
        season: body.season || body.seasonId || "2025/2026",
        untilCurrent: Boolean(body.untilCurrent),
        levels: Array.isArray(body.levels) ? body.levels : [],
      });
      db = result.db;
      lastZerozeroSync = result.status;
      if (!body.dryRun) await saveDb(db);
      send(res, 200, { ...db, currentMatch: currentMatch(db), status: result.status, zerozero: db.zerozero || {} });
    } catch (error) {
      lastZerozeroSync = {
        ok: false,
        at: new Date().toISOString(),
        source: "ZEROZERO",
        blocked: /403|429|401|bloque/i.test(error.message || ""),
        error: error.message || "Erro na sincronização ZeroZero",
      };
      send(res, 200, { status: lastZerozeroSync, zerozero: db.zerozero || {} });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/match-control") {
    const body = await readBody(req);
    assertMatchDevice(db, body.matchId, deviceId);
    const eventCount = db.events.length;
    let event;
    try { event = applyMatchControl(db, body.matchId, body.control); }
    catch (error) { send(res, 400, { error: error.message }); return; }
    const claimed = claimMatchDevice(db, body.matchId, deviceId);
    if (db.events.length !== eventCount || claimed) await saveDb(db);
    send(res, 200, { ...db, event, currentMatch: currentMatch(db) });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/live") {
    const body = await readBody(req);
    if (!body.matchId || !db.matches.some(match => match.id === body.matchId)) { send(res, 400, { error: "Indica o jogo desta ficha." }); return; }
    assertMatchDevice(db, body.matchId, deviceId);
    const previous = db.liveGames?.[body.matchId] || (db.live?.matchId === body.matchId ? db.live : null);
    if (body.reset && (previous?.liveEnded || previous?.homeScore || previous?.awayScore
      || db.matches.find(match => match.id === body.matchId)?.status === "finished"
      || db.events.some(event => event.matchId === body.matchId)
      || (previous?.period && !["Pre-jogo", "Pré-jogo", "Por iniciar"].includes(previous.period)))) {
      send(res, 409, { error: "Este jogo ja foi iniciado. A ficha e os eventos foram preservados." }); return;
    }
    if (body.reset && body.matchId) {
      db.events = (db.events || []).filter((event) => event.matchId !== body.matchId);
      db.liveGames ||= {};
      delete db.liveGames[body.matchId];
      if (db.live?.matchId === body.matchId) db.live = null;
    }
    const baseLive = body.reset ? {} : db.liveGames?.[body.matchId] || (db.live?.matchId === body.matchId ? db.live : {}) || {};
    db.live = { ...baseLive, ...body, updatedAt: new Date().toISOString() };
    delete db.live.reset;
    if (!db.live.status) db.live.status = "Em direto";
    ensureLiveGames(db);
    db.hiddenLiveGames = (db.hiddenLiveGames || []).filter((id) => id !== db.live.matchId);
    if (db.live.matchId) {
      db.liveGames[db.live.matchId] = db.live;
    }
    claimMatchDevice(db, body.matchId, deviceId);
    await saveDb(db);
    send(res, 200, { live: db.live, currentMatch: currentMatch(db) });
    return;
  }

  if (req.method === "DELETE" && url.pathname.startsWith("/api/live/")) {
    const matchId = decodeURIComponent(url.pathname.replace("/api/live/", ""));
    assertMatchDevice(db, matchId, deviceId);
    ensureLiveGames(db);
    delete db.liveGames[matchId];
    db.hiddenLiveGames ||= [];
    if (!db.hiddenLiveGames.includes(matchId)) db.hiddenLiveGames.push(matchId);
    if (db.live?.matchId === matchId) {
      db.live = { ...db.live, status: "Por iniciar", period: "Pre-jogo", liveEnded: false, updatedAt: new Date().toISOString() };
    }
    await saveDb(db);
    send(res, 200, { liveGames: db.liveGames });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/report") {
    const body = await readBody(req);
    assertMatchDevice(db, body.matchId, deviceId);
    if (body.clear) {
      const live = db.liveGames?.[body.matchId];
      if (!live?.liveEnded && db.events.some(event => event.matchId === body.matchId)) {
        send(res, 409, { error: "Termina o jogo antes de limpar a ficha." }); return;
      }
      delete db.matchReports[body.matchId];
      if (!live?.liveEnded) {
        delete db.liveGames[body.matchId];
        if (db.live?.matchId === body.matchId) db.live = null;
      }
    } else {
      const existing = db.matchReports[body.matchId] || {};
      db.matchReports[body.matchId] = {
        ...existing,
        ...body,
        updatedAt: new Date().toISOString(),
        createdAt: existing.createdAt || new Date().toISOString(),
      };
      claimMatchDevice(db, body.matchId, deviceId);
    }
    await saveDb(db);
    send(res, 200, { report: db.matchReports[body.matchId] || null });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/events") {
    const body = await readBody(req);
    const matchId = body.matchId;
    if (!matchId || !db.matches.some(match => match.id === matchId)) { send(res, 400, { error: "Indica o jogo do evento." }); return; }
    assertMatchDevice(db, matchId, deviceId);
    const matchLive = db.liveGames?.[matchId] || (db.live?.matchId === matchId ? db.live : null);
    if (body.team !== "Sistema") {
      if (!matchLive || !["1ª Parte", "2ª Parte"].includes(matchLive.period || "") || matchLive.liveEnded) {
        send(res, 400, { error: "Só é possível registar eventos durante a 1ª ou a 2ª parte." });
        return;
      }
    }
    const event = {
      id: `evt_${randomUUID()}`,
      matchId,
      period: matchLive?.period || body.period || "Jogo",
      type: body.type,
      team: body.team || "Casa Pia",
      playerId: body.playerId || "",
      playerName: body.playerName || "",
      assistId: body.assistId || "",
      assistName: body.assistName || "",
      outPlayerId: body.outPlayerId || "",
      outPlayerName: body.outPlayerName || "",
      inPlayerId: body.inPlayerId || "",
      inPlayerName: body.inPlayerName || "",
      cornersFor: matchLive?.cornersFor || 0,
      cornersAgainst: matchLive?.cornersAgainst || 0,
      notes: body.notes || "",
      createdAt: new Date().toISOString(),
    };
    db.events.unshift(event);
    applyEventToLive(db, event);
    event.cornersFor = db.liveGames[matchId]?.cornersFor || 0;
    event.cornersAgainst = db.liveGames[matchId]?.cornersAgainst || 0;
    claimMatchDevice(db, matchId, deviceId);
    await saveDb(db);
    send(res, 201, { ...db, event, currentMatch: currentMatch(db) });
    return;
  }

  if (req.method === "DELETE" && url.pathname.startsWith("/api/events/")) {
    const eventId = decodeURIComponent(url.pathname.replace("/api/events/", ""));
    const removed = db.events.find((event) => event.id === eventId);
    if (removed) assertMatchDevice(db, removed.matchId, deviceId);
    const before = db.events.length;
    db.events = db.events.filter((event) => event.id !== eventId);
    if (removed?.matchId) recomputeLiveFromEvents(db, removed.matchId);
    await saveDb(db);
    send(res, 200, { deleted: before - db.events.length, events: db.events });
    return;
  }

  if (req.method === "DELETE" && url.pathname.startsWith("/api/matches/")) {
    const matchId = decodeURIComponent(url.pathname.replace("/api/matches/", ""));
    const match = db.matches.find((item) => item.id === matchId);
    if (!match) {
      send(res, 404, { error: "Jogo não encontrado." });
      return;
    }
    await backupDb(`apagar-jogo-${matchId}`);
    db.deletedMatchIds ||= [];
    if (!db.deletedMatchIds.includes(matchId)) db.deletedMatchIds.push(matchId);
    if (match.calendarId && !db.deletedMatchIds.includes(match.calendarId)) db.deletedMatchIds.push(match.calendarId);
    db.matches = db.matches.filter((item) => item.id !== matchId);
    db.events = (db.events || []).filter((event) => event.matchId !== matchId);
    delete db.matchReports?.[matchId];
    delete db.liveGames?.[matchId];
    db.hiddenLiveGames = (db.hiddenLiveGames || []).filter((id) => id !== matchId);
    if (db.live?.matchId === matchId) db.live = null;
    if (db.zerozero?.matches) db.zerozero.matches = db.zerozero.matches.filter((item) => item.id !== matchId);
    if (db.zerozero?.seasons) {
      for (const season of Object.keys(db.zerozero.seasons)) {
        db.zerozero.seasons[season] = db.zerozero.seasons[season].filter((item) => item.id !== matchId);
      }
    }
    await saveDb(db);
    send(res, 200, { deleted: 1, matchId });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/manual-match") {
    const body = await readBody(req);
    const level = cleanLevel(body.level || "Sub13");
    const season = String(body.season || "").trim();
    const competition = String(body.competition || "").trim();
    const opponent = String(body.opponent || "").trim();
    const existingMatch = db.matches.find(item => item.id === body.id);
    const preset = competitionDefinition(level, competition);
    const format = body.format == null
      ? preset?.format || matchFormat(level, existingMatch, db.matchReports?.[body.id])
      : Number(body.format);
    if (preset && preset.format !== format) {
      send(res, 400, { error: "O formato nao corresponde a competicao selecionada." });
      return;
    }
    if (body.format != null && !availableFormats(level).includes(format)) {
      send(res, 400, { error: "Formato de jogo invalido para este escalao." });
      return;
    }
    if (!competition || !opponent) {
      send(res, 400, { error: "Indica pelo menos competição e adversário." });
      return;
    }
    const goalsFor = body.goalsFor === "" || body.goalsFor === null || body.goalsFor === undefined ? null : Number(body.goalsFor);
    const goalsAgainst = body.goalsAgainst === "" || body.goalsAgainst === null || body.goalsAgainst === undefined ? null : Number(body.goalsAgainst);
    const id = body.id || `manual_${level}_${slugKey(`${season}_${competition}_${opponent}_${body.round || ""}_${body.venue || ""}`)}`;
    const match = {
      id,
      opponent,
      round: String(body.round || "").trim(),
      venue: String(body.venue || "").trim() || "Casa",
      level,
      format,
      season,
      competition,
      date: String(body.date || "").trim(),
      time: String(body.time || "").trim(),
      goalsFor,
      goalsAgainst,
      status: goalsFor === null || goalsAgainst === null ? "scheduled" : "finished",
      source: "MANUAL",
      calendarLinkDeclined: body.calendarLinkDeclined === true || existingMatch?.calendarLinkDeclined === true,
      createdBy: String(body.createdBy || "").trim(),
      createdAt: db.matches.find((item) => item.id === id)?.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const index = db.matches.findIndex((item) => item.id === id);
    if (index >= 0) db.matches[index] = { ...db.matches[index], ...match };
    else db.matches.push(match);
    db.matches.sort((a, b) => `${a.season || ""}${a.level}${a.date || ""}${a.time || ""}`.localeCompare(`${b.season || ""}${b.level}${b.date || ""}${b.time || ""}`));
    await saveDb(db);
    send(res, 200, { ...db, currentMatch: currentMatch(db), manualMatch: match });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/export") {
    const exported = await exportXlsx(db);
    send(res, 200, exported);
    return;
  }

  notFound(res);
}

async function staticFile(req, res, url) {
  let relative = decodeURIComponent(url.pathname);
  if (relative === "/") relative = "/index.html";
  const root = relative.startsWith("/outputs/") ? OUTPUT_DIR : path.join(__dirname, "public");
  const file = relative.startsWith("/outputs/")
    ? path.join(root, relative.replace("/outputs/", ""))
    : path.join(root, relative);

  if (!file.startsWith(root)) {
    notFound(res);
    return;
  }

  try {
    const body = await readFile(file);
    send(res, 200, body, MIME[path.extname(file)] || "application/octet-stream");
  } catch {
    notFound(res);
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    if (url.pathname.startsWith("/api/")) await withDatabaseLock(() => api(req, res, url));
    else await staticFile(req, res, url);
  } catch (error) {
    console.error(error);
    send(res, error.statusCode || 500, { error: error.message || "Erro no servidor" });
  }
});

function startAutoSync() {
  if (!SOURCE_XLSX_URL || !AUTO_SYNC_MINUTES || !EXCEL_URL_SYNC_ENABLED) return;
  const run = () => withDatabaseLock(async () => {
    try {
      const db = await loadDb();
      await syncFromConfiguredUrl(db);
      console.log(`Excel sincronizado em ${lastSync.at}`);
    } catch (error) {
      lastSync = { ok: false, at: new Date().toISOString(), error: error.message || "Erro na sincronização" };
      console.error("Falha na sincronização Excel:", error);
    }
  });
  setTimeout(run, 5000);
  setInterval(run, AUTO_SYNC_MINUTES * 60 * 1000);
}

function startZerozeroAutoSync() {
  if (!ZEROZERO_AUTO_SYNC_MINUTES) return;
  const run = () => withDatabaseLock(async () => {
    try {
      const db = await loadDb();
      const result = await syncZerozeroResults(db, {
        season: ZEROZERO_AUTO_SYNC_SEASON,
        untilCurrent: ZEROZERO_AUTO_SYNC_UNTIL_CURRENT,
        updateResults: true,
      });
      lastZerozeroSync = result.status;
      await saveDb(result.db);
      console.log(`ZeroZero sincronizado em ${lastZerozeroSync.at}`);
    } catch (error) {
      lastZerozeroSync = { ok: false, at: new Date().toISOString(), error: error.message || "Erro na sincronização ZeroZero" };
      console.error("Falha na sincronização ZeroZero:", error);
    }
  });
  setTimeout(run, 12000);
  setInterval(run, ZEROZERO_AUTO_SYNC_MINUTES * 60 * 1000);
}

server.listen(PORT, () => {
  console.log(`Casa Pia Live disponível em http://localhost:${PORT}`);
  console.log(`Fonte de dados: ${SOURCE_DIR}`);
  console.log(driveStore.enabled ? "Persistencia Excel no Google Drive ativa." : "Google Drive nao configurado: os dados ficam apenas no disco local.");
  if (SOURCE_XLSX_URL && EXCEL_URL_SYNC_ENABLED) console.log(`Sincronização Excel URL ativa: ${AUTO_SYNC_MINUTES || "manual"} min`);
  if (SOURCE_XLSX_URL && !EXCEL_URL_SYNC_ENABLED) console.log("Sincronização Excel URL bloqueada para preservar a base 26/27.");
  if (ZEROZERO_AUTO_SYNC_MINUTES) console.log(`Sincronização ZeroZero ativa: ${ZEROZERO_AUTO_SYNC_MINUTES} min`);
  startAutoSync();
  startZerozeroAutoSync();
  const checkExpired = () => withDatabaseLock(async () => {
    try { await loadDb(); }
    catch (error) { console.error("Falha no fecho automatico dos jogos:", error.message); }
  });
  void checkExpired();
  setInterval(checkExpired, 60 * 1000).unref();
});
