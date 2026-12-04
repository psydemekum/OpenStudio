import { nativeBridge } from './services/NativeBridge';
import { useDAWStore, type AudioClip } from './store/useDAWStore';

export type SampleFolder = { name: string; path: string; files: string[] };

export async function importSampleCollection(groups: SampleFolder[], guard: () => void) {
  if (!groups.length || !window.__JUCE__?.backend.browseDirectory) throw new Error('Die native Samplebibliothek fehlt.');
  const media = await Promise.all(groups.map(async group => {
    if (!group.files.length || new Set(group.files).size !== group.files.length) throw new Error(`Ungültige Sampleliste: ${group.name}`);
    const entries = await nativeBridge.browseDirectory(group.path);
    const byName = new Map(entries.map(entry => [entry.name, entry]));
    return group.files.map(name => {
      const entry = byName.get(name);
      if (!entry || entry.isDirectory || entry.format !== 'wav' || !(entry.duration > 0 && entry.sampleRate > 0)) {
        throw new Error(`OpenStudio kann „${group.name} / ${name}“ nicht als WAV lesen.`);
      }
      return entry;
    });
  }));
  guard();
  const state = useDAWStore.getState();
  let cursor = 0;
  for (const track of state.tracks) {
    for (const clip of [...track.clips, ...track.midiClips]) cursor = Math.max(cursor, clip.startTime + clip.duration);
  }
  const beat = 60 / state.transport.tempo;
  cursor = Math.ceil(cursor / beat) * beat;
  const tracks = groups.map((group, i) => {
    const color = i === 0 ? '#bc7946' : '#378b8f';
    const clips: AudioClip[] = media[i].map(entry => {
      const startTime = cursor;
      cursor = Math.ceil((startTime + entry.duration + 0.12) / beat) * beat;
      return { id: crypto.randomUUID(), name: entry.name.slice(0, -4), filePath: entry.path, startTime,
        duration: entry.duration, offset: 0, color, volumeDB: 0, fadeIn: 0, fadeOut: 0,
        sampleRate: entry.sampleRate, sourceLength: entry.duration, importStatus: 'ready' };
    });
    return { id: crypto.randomUUID(), type: 'audio' as const, name: `Maschine · ${group.name}`, color, clips };
  });
  const added = await state.addTracksBatch(tracks);
  if (added.length !== tracks.length) throw new Error('OpenStudio hat den Sampleimport abgelehnt.');
  guard();
  return tracks.map(track => ({ track_id: track.id, name: track.name, clips: track.clips.length }));
}
