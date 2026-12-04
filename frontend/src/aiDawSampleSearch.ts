export type SampleInfo = { name: string; pack: string; path: string; tags: string[]; bpm?: number };

function normalize(text: string) {
  return text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/ß/g, 'ss')
    .replace(/hip[ -]?hop/g, 'hiphop').replace(/hi[ -]?hats?/g, 'hihat');
}

export function matchesSample(item: SampleInfo, query: string) {
  const text = normalize([item.name, item.pack, ...item.tags, item.bpm ?? ''].join(' '));
  return normalize(query.trim()).split(/\s+/).every(term => text.includes(term)
    || (term.length > 4 && text.includes(term.replace(/(?:en|er|es|e|s)$/, ''))));
}
