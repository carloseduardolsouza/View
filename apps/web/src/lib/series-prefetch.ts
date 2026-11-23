import { searchSeries, type SeriesSummary } from "@view/dicom-client";
import { DICOMWEB } from "../api";

// The series list only needs the study UID, so it can be requested while the study lookup is still in flight.
// The result is handed over once: a later call (e.g. reopening after an error) always asks the PACS again.
const pending = new Map<string, Promise<SeriesSummary[]>>();

export function prefetchSeries(studyUid: string): void {
  if (pending.has(studyUid)) return;
  const p = searchSeries(DICOMWEB, studyUid);
  p.catch(() => pending.delete(studyUid)); // failures are not kept; the Viewer retries on its own
  pending.set(studyUid, p);
}

/** The prefetched series list (consumed), or a fresh request. */
export function takeSeries(studyUid: string, signal?: AbortSignal): Promise<SeriesSummary[]> {
  const p = pending.get(studyUid);
  pending.delete(studyUid);
  return p ?? searchSeries(DICOMWEB, studyUid, signal);
}
