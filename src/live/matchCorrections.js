const key = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();

export function mergeMatchCorrections(db, corrections) {
  let changed = false;
  for (const correction of corrections.matches || []) {
    if (db.meta?.appliedMatchCorrections?.includes(correction.revision)) continue;
    const match = db.matches.find(item => item.id === correction.matchId && item.level === correction.level
      && item.season === correction.season && key(item.opponent) === key(correction.opponent));
    if (!match || db.deletedMatchIds?.includes(match.id)) continue;
    const additions = [];
    const updates = [];
    const used = new Set();
    const existing = (db.events || []).filter(event => event.matchId === match.id);
    // Refuse ambiguous reconciliations instead of duplicating an already recorded goal.
    if (correction.events && ['Casa Pia', 'Adversário'].some(team =>
      existing.filter(event => event.type === 'Golo' && event.team === team).length
        > correction.events.filter(event => event.type === 'Golo' && event.team === team).length)) continue;
    for (const source of correction.events || []) {
      const candidates = existing.filter(event => !used.has(event.id) && event.type === source.type && event.team === source.team
        && (event.id === source.id || key(event.playerName) === key(source.playerName)));
      const anonymous = existing.filter(event => !used.has(event.id) && event.type === source.type && event.team === source.team
        && !event.playerId && !event.playerName);
      const event = candidates.length === 1 ? candidates[0]
        : candidates.length === 0 && anonymous.length === 1 ? anonymous[0] : null;
      if (candidates.length > 1 || anonymous.length > 1 && !event) { additions.length = 0; updates.length = 0; break; }
      const players = source.team === 'Casa Pia' ? db.players.filter(player => key(player.name) === key(source.playerName)
        && player.level === (source.playerLevel || match.level)) : [];
      const fields = { minute: source.minute, source: 'ZEROZERO', sourceUrl: correction.sourceUrl };
      if (event) {
        used.add(event.id);
        if (!event.playerName) fields.playerName = source.playerName;
        if (!event.playerId && players.length === 1) fields.playerId = players[0].id;
        updates.push([event, fields]);
      } else {
        additions.push({ ...source, ...fields, matchId: match.id, playerId: players.length === 1 ? players[0].id : '',
          period: source.period || 'Jogo', importedAt: new Date().toISOString() });
      }
    }
    if (correction.events && additions.length + updates.length !== correction.events.length) continue;
    Object.assign(match, correction.fields);
    for (const [event, fields] of updates) Object.assign(event, fields);
    db.events ||= [];
    db.events.push(...additions);
    if (correction.liveFields) {
      if (db.liveGames?.[match.id]) Object.assign(db.liveGames[match.id], correction.liveFields);
      if (db.live?.matchId === match.id) Object.assign(db.live, correction.liveFields);
    }
    db.meta ||= {};
    db.meta.appliedMatchCorrections ||= [];
    db.meta.appliedMatchCorrections.push(correction.revision);
    changed = true;
  }
  return changed;
}
