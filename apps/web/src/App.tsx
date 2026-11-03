import { searchStudies, type StudySummary } from "@view/dicom-client";
import { useEffect, useState } from "react";
import { DICOMWEB } from "./api";
import { FusionView } from "./features/FusionView";
import { MprView } from "./features/MprView";
import { Viewer } from "./features/Viewer";
import { rememberStudy } from "./lib/worklist";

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
    if (!error) return <div role="status" style={{ padding: 24 }}>Carregando estudo…</div>;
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
  if (mode?.kind === "mpr") return <MprView study={study} seriesUid={mode.seriesUid} onClose={() => setMode(null)} />;
  if (mode?.kind === "fusion") return <FusionView study={study} ctSeriesUid={mode.ct} ptSeriesUid={mode.pt} onClose={() => setMode(null)} />;
  return <Viewer study={study} onOpenMpr={(seriesUid) => setMode({ kind: "mpr", seriesUid })} onOpenFusion={(ct, pt) => setMode({ kind: "fusion", ct, pt })} />;
}
