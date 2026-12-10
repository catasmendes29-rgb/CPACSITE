const key = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();

export function mergePlayerMinutes(db, supplement) {
  let changed = false;
  const deleted = new Set(db.deletedMatchIds || []);
  for (const record of supplement.records || []) {
    if (deleted.has(record.matchId) || !Number.isFinite(record.minutes) || record.minutes < 0) continue;
    const match = db.matches.find(item => item.id === record.matchId && item.level === record.level
      && item.season === record.season && item.status === 'finished' && key(item.opponent) === key(record.opponent));
    const players = db.players.filter(item => item.level === record.level && key(item.name) === key(record.playerName));
    if (!match || players.length !== 1) continue;
    const player = players[0];
    player.history ||= [];
    const candidates = player.history.filter(item => item.matchId === match.id || (!item.matchId
      && item.season === match.season && key(item.opponent) === key(match.opponent)
      && (!item.competition || item.competition === match.competition)
      && ((item.date && item.date === match.date) || (item.round && String(item.round) === String(match.round)))));
    if (candidates.length > 1) continue;
    const existing = candidates[0];
    if (existing && existing.minutes !== '' && existing.minutes != null) continue;
    if (existing) {
      existing.minutes = record.minutes;
      existing.matchId ||= match.id;
      existing.minutesSource = record.source || supplement.source;
    } else {
      player.history.push({ matchId: match.id, season: match.season, competition: match.competition,
        level: match.level, format: match.format || 11, opponent: match.opponent,
        date: match.date, round: match.round, minutes: record.minutes, role: record.role,
        played: record.minutes > 0, minutesSource: record.source || supplement.source });
    }
    changed = true;
  }
  return changed;
}
