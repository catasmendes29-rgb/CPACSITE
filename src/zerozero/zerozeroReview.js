import { createHash } from 'node:crypto';
import { matchFormat } from '../../public/matchFormats.js';
const normalize = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
const aliases = { fcalverca: 'alverca', futbenfica: 'futebolbenfica', slolivais: 'olivais',
  crleoesportosalvo: 'leoesportosalvo', crleoesportosalvoa: 'leoesportosalvo', leoesportosalvoa: 'leoesportosalvo',
  leoesdeportosalvo: 'leoesportosalvo', metodologiatocof: 'tocof', gssamora: 'gdsamoracorreia' };
const opponent = name => aliases[normalize(name)] || normalize(name);
export const reviewFingerprint = (db, match) => createHash('sha256').update(JSON.stringify({ match,
  report: db.matchReports?.[match.id], events: db.events?.filter(event => event.matchId === match.id),
  live: db.liveGames?.[match.id] || (db.live?.matchId === match.id ? db.live : null) })).digest('hex');

export function buildZerozeroReview(db, sources, season) {
  const changes = [], warnings = [];
  const seen = new Set();
  for (const source of sources) {
    if (source.season !== season || source.status !== 'finished') continue;
    if (![source.goalsFor, source.goalsAgainst].every(value => Number.isInteger(value) && value >= 0)) continue;
    const format = source.level === 'Sub13' ? 9 : 11;
    const candidates = db.matches.filter(match => match.level === source.level && match.season === season
      && matchFormat(match.level, match, db.matchReports?.[match.id]) === format
      && match.date === source.date && opponent(match.opponent) === opponent(source.opponent)
      && !db.deletedMatchIds?.includes(match.id));
    const description = `${source.level} · ${source.date} · ${source.opponent}`;
    if (candidates.length !== 1) {
      warnings.push(`${description}: ${candidates.length ? 'correspondencia ambigua' : 'sem jogo correspondente pela data'}; nao foi criado outro jogo.`);
      continue;
    }
    const match = candidates[0];
    if (seen.has(match.id)) { warnings.push(`${description}: mais de um resultado na fonte; rever manualmente.`); continue; }
    const live = db.liveGames?.[match.id] || (db.live?.matchId === match.id ? db.live : null);
    if (live && !live.liveEnded && ['1ª Parte', 'Intervalo', '2ª Parte'].includes(live.period)) {
      warnings.push(`${description}: jogo ainda em direto, mantido sem alteracoes.`); continue;
    }
    const fields = {};
    if (match.goalsFor !== source.goalsFor || match.goalsAgainst !== source.goalsAgainst || match.status !== 'finished') {
      Object.assign(fields, { goalsFor: source.goalsFor, goalsAgainst: source.goalsAgainst, status: 'finished' });
    }
    if (match.venue !== source.venue) Object.assign(fields, { venue: source.venue,
      homeTeam: source.venue === 'Casa' ? 'Casa Pia AC' : match.opponent,
      awayTeam: source.venue === 'Casa' ? match.opponent : 'Casa Pia AC' });
    if (!match.round && source.round) fields.round = source.round.replace(/^J/i, '');
    if (!Object.keys(fields).length) continue;
    seen.add(match.id);
    changes.push({ matchId: match.id, level: source.level, opponent: match.opponent, date: match.date,
      before: { goalsFor: match.goalsFor, goalsAgainst: match.goalsAgainst, venue: match.venue, round: match.round },
      after: { goalsFor: source.goalsFor, goalsAgainst: source.goalsAgainst, venue: source.venue, round: fields.round || match.round },
      fields, kind: match.goalsFor == null && match.goalsAgainst == null ? 'missing' : 'conflict',
      fingerprint: reviewFingerprint(db, match), sourceUrl: source.sourceUrl });
  }
  // A repeated source row must not leave the first candidate eligible for update.
  const ambiguous = new Set(changes.filter(change => sources.filter(source => source.season === season
    && source.status === 'finished' && source.level === change.level && source.date === change.date
    && opponent(source.opponent) === opponent(change.opponent)).length > 1).map(change => change.matchId));
  return { season, changes: changes.filter(change => !ambiguous.has(change.matchId)), warnings,
    checked: sources.filter(source => source.season === season && source.status === 'finished').length };
}

export function applyZerozeroReview(db, review, ids) {
  const selected = new Set(ids);
  const changed = [], skipped = [];
  for (const change of review.changes) {
    if (!selected.has(change.matchId)) continue;
    const match = db.matches.find(match => match.id === change.matchId);
    if (!match || db.deletedMatchIds?.includes(change.matchId) || reviewFingerprint(db, match) !== change.fingerprint) {
      skipped.push({ matchId: change.matchId, reason: 'O jogo mudou depois da verificacao. Volta a verificar.' }); continue;
    }
    Object.assign(match, change.fields, { updatedAt: new Date().toISOString(), verifiedSourceUrl: change.sourceUrl });
    if ('goalsFor' in change.fields) {
      const liveFields = { homeScore: match.goalsFor, awayScore: match.goalsAgainst, liveEnded: true, period: 'Fim de jogo', status: 'Terminado' };
      if (db.liveGames?.[match.id]) Object.assign(db.liveGames[match.id], liveFields);
      if (db.live?.matchId === match.id) Object.assign(db.live, liveFields);
    }
    changed.push({ matchId: match.id, level: change.level, opponent: change.opponent, date: change.date,
      before: change.before, after: change.after, sourceUrl: change.sourceUrl });
  }
  const report = { at: new Date().toISOString(), season: review.season, changed, skipped, warnings: review.warnings };
  if (changed.length) {
    db.meta ||= {};
    db.meta.zerozeroReviewHistory = [report, ...(db.meta.zerozeroReviewHistory || [])].slice(0, 10);
  }
  return report;
}
