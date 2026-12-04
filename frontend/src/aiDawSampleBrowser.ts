import { useEffect, useRef, useState } from 'react';
import { useDAWStore } from './store/useDAWStore';
import { matchesSample, type SampleInfo } from './aiDawSampleSearch';

type Folder = { name: string; path: string };
type Index = { folders: Folder[]; files: Map<string, SampleInfo> };
const fileKey = (path: string) => path.replace(/\\/g, '/').toLowerCase();

export function useSampleBrowser(visible: boolean, selectPreview: (path: string | null) => void) {
  const [index, setIndex] = useState<Index>({ folders: [], files: new Map() });
  const audio = useRef<HTMLAudioElement | null>(null);
  useEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    async function load() {
      const response = await fetch('./ai-daw-samples/catalog.json', { signal: controller.signal, cache: 'no-store' });
      if (!response.ok) throw new Error(`Samplekatalog: HTTP ${response.status}`);
      const bank: { folders: Folder[]; samples: SampleInfo[] } = await response.json();
      if (!controller.signal.aborted) setIndex({ folders: bank.folders, files: new Map(bank.samples.map(s => [fileKey(s.path), s])) });
    }
    void load().catch(error => { if (!controller.signal.aborted) useDAWStore.getState().showToast(String(error), 'error'); });
    return () => {
      controller.abort();
      if (audio.current) { audio.current.pause(); audio.current = null; selectPreview(null); }
    };
  }, [visible, selectPreview]);

  function preview(path: string, stopping: boolean) {
    if (audio.current) { audio.current.pause(); audio.current = null; }
    const sample = index.files.get(fileKey(path));
    if (!sample) return false;
    if (stopping) { selectPreview(null); return true; }
    const filename = sample.path.split(/[\\/]/).pop()!;
    const player = new Audio(`./ai-daw-samples/${encodeURIComponent(sample.pack)}/${encodeURIComponent(filename)}`);
    audio.current = player;
    selectPreview(path);
    player.onended = () => { if (audio.current === player) { audio.current = null; selectPreview(null); } };
    void player.play().catch(error => {
      if (audio.current !== player) return;
      audio.current = null;
      selectPreview(null);
      useDAWStore.getState().showToast(`Vorhören fehlgeschlagen: ${error}`, 'error');
    });
    return true;
  }

  function matches(path: string, query: string) {
    const sample = index.files.get(fileKey(path));
    return sample ? matchesSample(sample, query) : false;
  }
  return { folders: index.folders, matches, preview };
}
