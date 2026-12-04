import type { Response } from "express";
import { mkdtemp, open, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setImmediate } from "node:timers/promises";
import { all, get } from "../db.js";
import { ApiError, csvEscape } from "../utils.js";
import { getAcademicRecord } from "./academic-record.js";
import { drawAcademicDocument, printedSubjects, publicAcademicStudent } from "./academic-documents.js";
import { createPdfDocument } from "./files.js";
import { issueDocument, publicAppUrl } from "./document-verification.js";

export type KardexFilters = { groupId?: number; semester?: number };
type StudentRow = { id: number; student_number: string; name: string; group_id: number | null; group_name: string | null; semester: number | null };

function roster(filters: KardexFilters = {}) {
  if (filters.groupId !== undefined && !get("SELECT id FROM groups WHERE id=?", filters.groupId)) throw new ApiError(404, "No existe el grupo seleccionado.");
  if (filters.semester !== undefined && !get("SELECT id FROM curricular_periods WHERE sequence=?", filters.semester)) throw new ApiError(400, "Selecciona un semestre válido.");
  const rows = all<StudentRow>(`SELECT st.id,st.student_number,
    TRIM(st.first_name || ' ' || st.last_name || ' ' || COALESCE(st.second_last_name,'')) AS name,
    g.id AS group_id,g.name AS group_name,cp.sequence AS semester
    FROM students st LEFT JOIN enrollments e ON e.student_id=st.id AND e.is_active=1
      AND e.id=(SELECT MAX(latest.id) FROM enrollments latest WHERE latest.student_id=st.id AND latest.is_active=1)
    LEFT JOIN groups g ON g.id=e.group_id
    LEFT JOIN curricular_periods cp ON cp.id=COALESCE(e.curricular_period_id,g.curricular_period_id)
    WHERE st.is_active=1 ORDER BY spanish_sort(COALESCE(g.name,'')),g.id,cp.sequence,
      spanish_sort(st.last_name),spanish_sort(COALESCE(st.second_last_name,'')),spanish_sort(st.first_name),st.id`);
  return { all: rows, selected: rows.filter(row => (filters.groupId === undefined || row.group_id === filters.groupId)
    && (filters.semester === undefined || row.semester === filters.semester)) };
}

export function kardexArchiveOptions(filters: KardexFilters = {}) {
  const data = roster(filters), groups = new Map<number, { id: number; name: string }>();
  for (const row of data.all) if (row.group_id !== null) groups.set(row.group_id, { id: row.group_id, name: row.group_name ?? `Grupo ${row.group_id}` });
  const semesters = [...new Set(data.all.flatMap(row => row.semester === null ? [] : [row.semester]))].sort((a, b) => a - b);
  return { studentCount: data.selected.length, incompleteCount: data.selected.filter(row => row.group_id === null || row.semester === null).length,
    groups: [...groups.values()], semesters: semesters.map(value => ({ id: value, name: `Semestre ${value}` })) };
}

export function kardexPathPart(value: string, limit = 60) {
  return value.slice(0, 200).normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, limit) || "Sin-nombre";
}

function spreadsheetCell(value: unknown) {
  const text = String(value ?? "");
  return csvEscape(["=", "+", "@", "-"].includes(text.trimStart()[0]) ? `'${text}` : text);
}

type IndexRow = { student: StudentRow; file: string; folio: string; url: string; error: string };
let preparing = false;

async function writePrivateStream(source: NodeJS.ReadableStream, filename: string, signal: AbortSignal) {
  const output = await open(filename, "wx", 0o600);
  try { await pipeline(source, output.createWriteStream(), { signal }); }
  finally { await output.close(); }
}

/** Bounded generation: one student at a time and one active ZIP job per instance. */
export async function sendKardexArchive(res: Response, issuedBy: number, filters: KardexFilters = {}) {
  if (preparing) throw new ApiError(503, "Ya se está preparando una descarga de kárdex. Espera un momento y vuelve a intentarlo.");
  const students = roster(filters).selected;
  if (!students.length) throw new ApiError(409, "No hay alumnos activos que coincidan con los filtros seleccionados.");
  publicAppUrl();
  preparing = true;
  let ownsSlot = true;
  const release = () => { if (ownsSlot) { preparing = false; ownsSlot = false; } };
  const controller = new AbortController(), signal = controller.signal;
  const cancel = () => { if (!res.writableFinished) controller.abort(); };
  res.once("close", cancel);
  const inputs = new Set<Readable>();
  let directory: string | undefined, writing: Promise<void> | undefined;
  try {
    const { default: JSZip } = await import("jszip");
    signal.throwIfAborted();
    directory = await mkdtemp(path.join(os.tmpdir(), "ifop-kardex-"));
    const zip = new JSZip(), index: IndexRow[] = [];
    for (const student of students) {
      signal.throwIfAborted();
      let record;
      try {
        record = getAcademicRecord(student.id, "academic_history");
        if ((filters.groupId !== undefined && record.student.group_id !== filters.groupId)
          || (filters.semester !== undefined && record.student.curricular_period_number !== filters.semester)) {
          throw new ApiError(409, "El grupo o semestre del alumno cambió durante la preparación. Vuelve a descargar su kárdex.");
        }
      } catch (error) {
        if (!(error instanceof ApiError) || ![400, 404, 409].includes(error.status)) throw error;
        index.push({ student, file: "", folio: "", url: "", error: error.message }); continue;
      }
      const issued = await issueDocument("academic_history", student.id, issuedBy, publicAcademicStudent(record.student), {
        subjects: printedSubjects(record.subjects), average: record.average
      });
      signal.throwIfAborted();
      const archivePath = `Grupo-${record.student.group_id}-${kardexPathPart(record.student.group_name, 45)}/Semestre-${String(record.student.curricular_period_number).padStart(2, "0")}/${kardexPathPart(record.student.student_number, 35)}-${kardexPathPart(record.student.student_name)}-ID-${student.id}.pdf`;
      const file = path.join(directory, `${student.id}.pdf`);
      const doc = createPdfDocument("kardex.pdf");
      doc.info.Title = `Kárdex - ${record.student.student_name}`;
      writing = writePrivateStream(doc, file, signal);
      void writing.catch(() => undefined);
      drawAcademicDocument(doc, record, issued); doc.end(); await writing;
      // Open only the PDF currently being packed, rather than all student files at once.
      const input = Readable.from((async function* () {
        const source = await open(file, "r");
        try {
          for await (const chunk of source.createReadStream()) { signal.throwIfAborted(); yield chunk; }
        } finally { await source.close(); }
      })());
      inputs.add(input); input.once("close", () => inputs.delete(input));
      zip.file(archivePath, input);
      index.push({ student: { ...student, name: record.student.student_name, student_number: record.student.student_number,
        group_id: record.student.group_id, group_name: record.student.group_name, semester: record.student.curricular_period_number },
        file: archivePath, folio: issued.folio, url: issued.verificationUrl, error: "" });
      await setImmediate();
    }
    const generated = index.filter(row => row.file).length, omitted = index.length - generated;
    if (!generated) throw new ApiError(409, "No se pudo generar ningún kárdex. Revisa que los alumnos tengan inscripción activa y semestre configurado.");
    const csvRows = [["Matrícula", "Alumno", "Grupo", "Semestre actual", "Archivo PDF", "Folio institucional", "Validación QR", "Resultado"],
      ...index.map(row => [row.student.student_number, row.student.name, row.student.group_name ?? "Sin grupo", row.student.semester ?? "Sin configurar",
        row.file, row.folio, row.url, row.error || "GENERADO"])];
    zip.file("Indice.csv", "\uFEFF" + csvRows.map(row => row.map(spreadsheetCell).join(",")).join("\r\n"));
    zip.file("LEEME.txt", `KÁRDEX / HISTORIALES ACADÉMICOS\nAlumnos seleccionados: ${students.length}\nPDF generados: ${generated}\nAlumnos omitidos: ${omitted}\n\nOrganización: Grupo / Semestre actual / Matrícula-Nombre-ID.pdf\nCada PDF incluye el historial acumulado hasta el semestre actual, sin materias futuras, membrete y QR propio.\nEl semestre de la carpeta es el que cursa el alumno, no el número de parcial.\nIndice.csv contiene los archivos, sus folios y las causas de omisión, si las hay.\nCada nueva descarga emite nuevos folios. La validación conserva los datos de cada emisión.\n`);
    const target = path.join(directory, "kardex.zip");
    writing = writePrivateStream(zip.generateNodeStream({ streamFiles: true, compression: "DEFLATE", compressionOptions: { level: 3 } }), target, signal);
    await writing; signal.throwIfAborted(); release();
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Kardex-Generated", String(generated)); res.setHeader("X-Kardex-Omitted", String(omitted));
    res.setHeader("Access-Control-Expose-Headers", "X-Kardex-Generated, X-Kardex-Omitted");
    await new Promise<void>((resolve, reject) => res.download(target,
      `kardex-${filters.groupId ? `grupo-${filters.groupId}` : "todos"}${filters.semester ? `-semestre-${filters.semester}` : ""}.zip`, (error?: Error) => error ? reject(error) : resolve()));
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    controller.abort();
    for (const input of inputs) input.destroy();
    try {
      await writing?.catch(() => undefined);
      if (directory) await rm(directory, { recursive: true, force: true });
    } finally { res.removeListener("close", cancel); release(); }
  }
}
