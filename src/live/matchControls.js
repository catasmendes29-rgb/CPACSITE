import { randomUUID } from "node:crypto";

const controls = {
  "start-first": { before: ["Pre-jogo", "Pré-jogo", "Por iniciar"], period: "1ª Parte", status: "Em direto", event: "Início do jogo" },
  "half-time": { before: ["1ª Parte"], period: "Intervalo", status: "Intervalo", event: "Fim da 1ª parte" },
  "start-second": { before: ["Intervalo"], period: "2ª Parte", status: "Em direto", event: "Início da 2ª parte" },
  "full-time": { before: ["2ª Parte"], period: "Fim de jogo", status: "Terminado", event: "Fim de jogo" },
};

export function applyMatchControl(db, matchId, control) {
  const config = controls[control];
  const live = db.liveGames?.[matchId] || (db.live?.matchId === matchId ? db.live : null);
  if (!config || !live || !db.matchReports?.[matchId] || !db.matches.some(match => match.id === matchId)) throw new Error("Guarda primeiro a ficha de jogo.");
  // A retry may arrive after the first request was saved, or from a stale client.
  const existing = db.events.find(event => event.matchId === matchId && event.team === "Sistema" && event.type === config.event);
  if (existing) return existing;
  if (live.period === config.period) return null;
  if (live.liveEnded || !config.before.includes(live.period || "Pre-jogo")) throw new Error("Este controlo nao esta disponivel nesta fase do jogo.");
  const updatedAt = new Date().toISOString();
  const next = { ...live, matchId, period: config.period, status: config.status, liveEnded: control === "full-time", updatedAt };
  if (control === "start-first") next.startedAt = updatedAt;
  const event = { id: `evt_${randomUUID()}`, matchId, team: "Sistema", type: config.event, period: config.period, cornersFor: next.cornersFor || 0, cornersAgainst: next.cornersAgainst || 0, createdAt: updatedAt };
  db.liveGames ||= {};
  db.liveGames[matchId] = next;
  db.live = next;
  db.events.unshift(event);
  return event;
}

export function closeExpiredMatches(db, now = Date.now()) {
  const games = { ...(db.liveGames || {}) };
  if (db.live?.matchId) games[db.live.matchId] ||= db.live;
  let changed = false;
  for (const [matchId, live] of Object.entries(games)) {
    if (live.liveEnded || !["1ª Parte", "Intervalo", "2ª Parte"].includes(live.period)) continue;
    const match = db.matches?.find(item => item.id === matchId);
    if (!match || match.status === "finished") continue;
    const starts = (db.events || []).filter(event => event.matchId === matchId
      && event.team === "Sistema" && event.type === controls["start-first"].event)
      .map(event => Date.parse(event.createdAt)).filter(Number.isFinite);
    const savedStart = Date.parse(live.startedAt);
    if (Number.isFinite(savedStart)) starts.push(savedStart);
    if (!starts.length) continue;
    const deadline = Math.min(...starts) + 24 * 60 * 60 * 1000;
    if (now < deadline) continue;
    const home = Number(live.homeScore);
    const away = Number(live.awayScore);
    if (!Number.isFinite(home) || !Number.isFinite(away) || home < 0 || away < 0) continue;
    const endedAt = new Date(deadline).toISOString();
    const next = { ...live, period: "Fim de jogo", status: "Terminado", liveEnded: true,
      autoEnded: true, endedAt, updatedAt: new Date(now).toISOString() };
    db.liveGames ||= {};
    db.liveGames[matchId] = next;
    if (db.live?.matchId === matchId) db.live = next;
    db.events ||= [];
    if (!db.events.some(event => event.matchId === matchId && event.team === "Sistema" && event.type === "Fim de jogo")) {
      db.events.unshift({ id: `evt_${randomUUID()}`, matchId, team: "Sistema", type: "Fim de jogo",
        period: next.period, autoEnded: true, createdAt: endedAt,
        cornersFor: live.cornersFor || 0, cornersAgainst: live.cornersAgainst || 0 });
    }
    Object.assign(match, { goalsFor: home, goalsAgainst: away, status: "finished", updatedAt: next.updatedAt });
    changed = true;
  }
  return changed;
}
