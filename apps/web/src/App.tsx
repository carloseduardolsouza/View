import { searchStudies, type StudySummary } from "@view/dicom-client";
import { lazy, Suspense, useEffect, useState } from "react";
import { DICOMWEB } from "./api";
import { Viewer } from "./features/Viewer";
import { prefetchSeries } from "./lib/series-prefetch";
import { rememberStudy } from "./lib/worklist";
import { Splash } from "./ui/LogoLoader";

// MPR/3D and fusion pull in the volume loader and are rarely opened: keep them out of the initial bundle.
const FusionView = lazy(() => import("./features/FusionView").then((m) => ({ default: m.FusionView })));
const MprView = lazy(() => import("./features/MprView").then((m) => ({ default: m.MprView })));
const Loading = () => <Splash message="Carregando visualizador…" />;

// MPR and fusion create their own render engine and replace the stack viewer while open: they never coexist.
type Mode = { kind: "mpr"; seriesUid: string } | { kind: "fusion"; ct: string; pt: string } | null;

// The host app opens us as ?StudyInstanceUIDs=<uid>: the viewer goes straight to that study (no worklist).
const studyUidFromUrl = () => new URLSearchParams(location.search).get("StudyInstanceUIDs")?.split(",")[0]?.trim() || null;

export function App() {
  const [study, setStudy] = useState<StudySummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>(null);

  useEffect(() => {
    const uid = studyUidFromUrl();
    if (!uid) return setError("Nenhum estudo informado (StudyInstanceUIDs).");
    const ac = new AbortController();
    prefetchSeries(uid); // series list loads in parallel with the study lookup instead of after it
    searchStudies(DICOMWEB, { StudyInstanceUID: uid, limit: "1" }, ac.signal)
      .then((rows) => {
        if (!rows[0]) return setError("Estudo não encontrado.");
        rememberStudy(rows[0]);
        setStudy(rows[0]);
      })
      .catch(() => !ac.signal.aborted && setError("Não foi possível carregar o estudo. Reabra o visualizador pelo sistema."));
    return () => ac.abort();
  }, []);

  if (!study) {
    if (!error) return <Splash message="Carregando estudo…" hint="Localizando exames no PACS" />;
    const missing = error.startsWith("Nenhum estudo");
    return (
      <div className="fatal" role="alert">
        <div>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10" /><path d="M12 8v4M12 16h.01" /></svg>
          <h2>{missing ? "Nenhum estudo informado" : error}</h2>
          {missing && <p>Abra o visualizador a partir do sistema ou informe <code>StudyInstanceUIDs</code> na URL.</p>}
        </div>
      </div>
    );
  }
  if (mode?.kind === "mpr") return <Suspense fallback={<Loading />}><MprView study={study} seriesUid={mode.seriesUid} onClose={() => setMode(null)} /></Suspense>;
  if (mode?.kind === "fusion") return <Suspense fallback={<Loading />}><FusionView study={study} ctSeriesUid={mode.ct} ptSeriesUid={mode.pt} onClose={() => setMode(null)} /></Suspense>;
  return <Viewer study={study} onOpenMpr={(seriesUid) => setMode({ kind: "mpr", seriesUid })} onOpenFusion={(ct, pt) => setMode({ kind: "fusion", ct, pt })} />;
}
