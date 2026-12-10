export function chronologicalEvents(events) {
  const timed = events.some(event => Number.isFinite(event.minute));
  const rank = event => {
    if (Number.isFinite(event.minute)) return event.minute;
    if (event.type === 'Início do jogo') return -1;
    if (event.type === 'Fim de jogo') return Infinity;
    if (event.type === 'Fim da 1ª parte') return 45;
    if (event.type === 'Início da 2ª parte') return 45.1;
    return 1000;
  };
  return events.slice().sort((a, b) => {
    if (timed && rank(a) !== rank(b)) return rank(a) - rank(b);
    return String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
  });
}
