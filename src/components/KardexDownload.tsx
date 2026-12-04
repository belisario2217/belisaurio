import { useEffect, useState } from "react";
import { Archive, Download } from "lucide-react";
import { api, downloadWithHeaders } from "../lib/api";
import { Button, Field } from "./Ui";
import { useToast } from "./Toast";
import "./kardex-download.css";

type Options = { studentCount: number; incompleteCount: number; groups: { id: number; name: string }[]; semesters: { id: number; name: string }[] };

export function KardexDownload() {
  const toast = useToast();
  const [options, setOptions] = useState<Options | null>(null);
  const [groupId, setGroupId] = useState("");
  const [semester, setSemester] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState<{ generated: number; omitted: number } | null>(null);
  useEffect(() => {
    const controller = new AbortController(); setLoading(true); setError(""); setResult(null);
    const query = new URLSearchParams();
    if (groupId) query.set("groupId", groupId);
    if (semester) query.set("semester", semester);
    api<Options>(`/reports/kardex-options?${query.toString()}`, { signal: controller.signal })
      .then(value => { if (!controller.signal.aborted) setOptions(value); })
      .catch((error: unknown) => { if (!controller.signal.aborted) setError(error instanceof Error ? error.message : "No fue posible consultar los alumnos."); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [groupId, semester, retry]);
  async function exportZip() {
    if (!options?.studentCount || busy || loading) return;
    setBusy(true); setError(""); setResult(null);
    try {
      const query = new URLSearchParams();
      if (groupId) query.set("groupId", groupId);
      if (semester) query.set("semester", semester);
      const headers = await downloadWithHeaders(`/reports/kardex.zip?${query.toString()}`, `kardex-${groupId ? `grupo-${groupId}` : "todos"}${semester ? `-semestre-${semester}` : ""}.zip`);
      const generated = Number(headers.get("X-Kardex-Generated") ?? 0), omitted = Number(headers.get("X-Kardex-Omitted") ?? 0);
      setResult({ generated, omitted });
      toast.success(`ZIP descargado con ${generated} kárdex.${omitted ? ` Revisa ${omitted} pendiente${omitted === 1 ? "" : "s"} en el índice.` : ""}`);
    } catch (error) { setError(error instanceof Error ? error.message : "No fue posible descargar los kárdex."); }
    finally { setBusy(false); }
  }
  return <section className="kardex-download" aria-labelledby="kardex-download-title">
    <header><span className="kardex-download-icon"><Archive size={24} /></span><div><h2 id="kardex-download-title">Descargar todos los kárdex</h2><p>Un ZIP con un PDF por alumno, organizado en carpetas por grupo y semestre actual.</p></div></header>
    <div className="kardex-download-filters">
      <Field label="Grupo de los kárdex"><select value={groupId} disabled={busy || !options} onChange={event => setGroupId(event.target.value)}><option value="">Todos los grupos</option>{options?.groups.map(group => <option key={group.id} value={group.id}>{group.name}</option>)}</select></Field>
      <Field label="Semestre actual de los alumnos"><select value={semester} disabled={busy || !options} onChange={event => setSemester(event.target.value)}><option value="">Todos los semestres</option>{options?.semesters.map(period => <option key={period.id} value={period.id}>{period.name}</option>)}</select></Field>
    </div>
    <p className="kardex-download-help">Cada PDF incluye el historial académico acumulado hasta el semestre que cursa el alumno, con membrete, firma y QR de validación. El filtro de semestre selecciona alumnos; conserva sus materias cursadas de semestres anteriores.</p>
    <p role="status" aria-live="polite">{busy ? "Preparando los PDF y el ZIP. La descarga comenzará cuando el archivo esté completo…" : loading ? "Consultando alumnos…" : result ? `Descarga completada: ${result.generated} PDF generados${result.omitted ? ` y ${result.omitted} pendiente${result.omitted === 1 ? "" : "s"} de revisión` : ""}.` : options ? `Alumnos activos seleccionados: ${options.studentCount}.` : "No fue posible consultar los alumnos."}</p>
    {!loading && options && options.incompleteCount > 0 && <p className="kardex-download-notice">{options.incompleteCount} alumno{options.incompleteCount === 1 ? " no tiene" : "s no tienen"} grupo o semestre configurado. Consulta sus pendientes en el índice del ZIP.</p>}
    {result && result.omitted > 0 && <p className="kardex-download-notice">El ZIP incluye los kárdex disponibles. Abre Indice.csv para identificar los alumnos omitidos y los datos que debes corregir.</p>}
    {error && <p role="alert">{error} <Button variant="ghost" disabled={busy} onClick={() => setRetry(value => value + 1)}>Reintentar consulta</Button></p>}
    <Button icon={<Download size={17} />} busy={busy} disabled={loading || busy || !options?.studentCount || Boolean(error)} onClick={() => { void exportZip(); }}>Descargar kárdex ZIP</Button>
    <p className="kardex-download-help">Estructura: Grupo / Semestre actual / Matrícula–Nombre.pdf. Incluye un índice de archivos y un resumen con cualquier omisión. Cada descarga genera nuevos folios de validación.</p>
  </section>;
}
