import { afterAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import { opendir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import request from "supertest";
import JSZip from "jszip";

const temporaryRoot = os.tmpdir();
const directory = fs.mkdtempSync(path.join(temporaryRoot, "ifop-kardex-test-"));
process.env.DATABASE_PATH = path.join(directory, "school.db");
process.env.JWT_SECRET = "synthetic-kardex-test";
const { app } = await import("./app.js");
const { all, db, get, run } = await import("./db.js");
const { loadUser, signToken } = await import("./auth.js");
const { kardexArchiveOptions, kardexPathPart } = await import("./services/kardex-archive.js");
const insert = (sql: string, ...args: (string | number | null)[]) => Number(run(sql, ...args).lastInsertRowid);
const admin = get<{ id: number }>("SELECT u.id FROM users u JOIN roles r ON r.id=u.role_id WHERE r.name='Administrador'")!.id;
const auth = `Bearer ${signToken(loadUser(admin)!)}`;
run("UPDATE institution_settings SET public_app_url='https://escuela.example.test' WHERE id=1");
run("UPDATE students SET is_active=0"); // This isolated synthetic database starts with only this suite's roster.
let sequence = 0;
function fixture(count = 1, semester = 3) {
  const n = ++sequence;
  const program = insert("INSERT INTO programs(code,name,duration_periods) VALUES(?,'Licenciatura en Enfermería IFOP',6)", `KDX-${n}`);
  const plan = insert("INSERT INTO academic_plans(program_id,code,name,version) VALUES(?,?,?,'2026')", program, `KDX-PLAN-${n}`, `Plan ${n}`);
  const cycle = insert("INSERT INTO school_cycles(name,start_date,end_date) VALUES(?,'2026-08-10','2027-01-23')", `KDX ciclo ${n}`);
  const shift = get<{ id: number }>("SELECT id FROM shifts LIMIT 1")!.id;
  const cp = get<{ id: number }>("SELECT id FROM curricular_periods WHERE sequence=?", semester)!.id;
  const group = insert("INSERT INTO groups(name,program_id,shift_id,cycle_id,active_cycle_id,plan_id,curricular_period_id) VALUES(?,?,?,?,?,?,?)", `KDX Grupo ${n}`, program, shift, cycle, cycle, plan, cp);
  const subjects = Array.from({ length: 6 }, (_, index) => {
    const number = index + 1;
    const id = insert("INSERT INTO subjects(code,name,program_id,credits) VALUES(?,?,?,5)", `KDX-${n}-S${number}`, `Materia ${number} muestra ${n}`, program);
    run("INSERT INTO plan_subjects(plan_id,subject_id,subject_type,credits,recommended_period) VALUES(?,?,'mandatory',5,?)", plan, id, number);
    return id;
  });
  const students = Array.from({ length: count }, (_, index) => {
    const number = `KDX-${n}-${String(index).padStart(3, '0')}`;
    const id = insert("INSERT INTO students(student_number,first_name,last_name,status_id,email) VALUES(?,'Estudiante',?,(SELECT id FROM student_statuses LIMIT 1),'private@example.invalid')", number, `Apellido ${index}`);
    const enrollment = insert("INSERT INTO enrollments(student_id,program_id,shift_id,group_id,cycle_id,plan_id,curricular_period_id) VALUES(?,?,?,?,?,?,?)", id, program, shift, group, cycle, plan, cp);
    subjects.forEach((subject, i) => run("INSERT INTO student_subjects(student_id,enrollment_id,plan_id,subject_id,school_cycle_id,semester_number,status,final_score) VALUES(?,?,?,?,?,?,?,?)",
      id, enrollment, plan, subject, cycle, i + 1, i + 1 < semester ? 'completed' : i + 1 === semester ? 'in_progress' : 'pending', i + 1 < semester ? 8 : null));
    return { id, enrollment, number };
  });
  return { group, cycle, cp, students, semester, n };
}
function binary(res: any, callback: any) { const chunks: Buffer[] = []; res.on("data", (chunk: Buffer) => chunks.push(chunk)); res.on("end", () => callback(null, Buffer.concat(chunks))); }
const download = (query = "") => request(app).get(`/api/reports/kardex.zip${query}`).set("Authorization", auth).buffer(true).parse(binary);
async function pdfText(buffer: Buffer) {
  const worker = new Worker(new URL('./services/pdf-reader-worker.mjs', import.meta.url), { workerData: buffer, execArgv: [] });
  try {
    const result: any = await new Promise((resolve, reject) => { worker.once('message', resolve); worker.once('error', reject); });
    expect(result.error).toBeUndefined(); return result.pages.map((page: any) => page.matrix.flat().join(' ')).join(' ').replace(/\s+/g, ' ');
  } finally { await worker.terminate(); }
}
async function folders() {
  const result: string[] = []; const entries = await opendir(temporaryRoot);
  for await (const entry of entries) if (entry.isDirectory() && entry.name.startsWith('ifop-kardex-')) result.push(entry.name);
  return result;
}
afterAll(() => { db.close(); fs.rmSync(directory, { recursive: true, force: true }); });

describe('Kardex ZIP archive', () => {
  it('exports all students beyond the search limit, once under their latest group and enrollment', async () => {
    const f = fixture(26), other = fixture(1, 2);
    run("UPDATE students SET is_active=0 WHERE id=?", f.students[0].id);
    insert("INSERT INTO enrollments(student_id,program_id,shift_id,group_id,cycle_id,curricular_period_id) SELECT ?,program_id,shift_id,group_id,cycle_id,curricular_period_id FROM enrollments WHERE id=?", f.students[1].id, other.students[0].enrollment);
    expect(kardexArchiveOptions({ groupId: f.group }).studentCount).toBe(24);
    const response = await download(`?groupId=${f.group}`).expect(200);
    const zip = await JSZip.loadAsync(response.body), pdfs = Object.keys(zip.files).filter(name => name.endsWith('.pdf'));
    expect(pdfs).toHaveLength(24); expect(response.headers['x-kardex-generated']).toBe('24');
    expect(pdfs.some(name => name.includes(f.students[0].number))).toBe(false);
    expect(pdfs.some(name => name.includes(f.students[1].number))).toBe(false);
    const allResponse = await download().expect(200);
    const allZip = await JSZip.loadAsync(allResponse.body);
    expect(Object.keys(allZip.files).filter(name => name.endsWith('.pdf'))).toHaveLength(26);
  }, 20000);
  it('preserves accumulated grades, current load and the exact QR snapshot in separate named PDFs', async () => {
    const f = fixture();
    const response = await download(`?groupId=${f.group}`).expect(200);
    expect(response.headers['content-disposition']).toContain('.zip'); expect(response.headers['cache-control']).toBe('no-store');
    const zip = await JSZip.loadAsync(response.body), pdfName = Object.keys(zip.files).find(name => name.endsWith('.pdf'))!;
    expect(pdfName).toContain(`Grupo-${f.group}-KDX-Grupo-${f.n}/Semestre-03/${f.students[0].number}`);
    const buffer = await zip.file(pdfName)!.async('nodebuffer'), text = await pdfText(buffer);
    for (const number of [1, 2, 3]) expect(text).toContain(`Materia ${number} muestra ${f.n}`);
    for (const number of [4, 5, 6]) expect(text).not.toContain(`Materia ${number} muestra ${f.n}`);
    expect(text).toContain('Universidad IFOP'); expect(text).toContain('HISTORIAL ACADÉMICO');
    const issued = get<{token:string;folio:string;verification_url:string}>("SELECT * FROM issued_documents WHERE student_id=? ORDER BY rowid DESC LIMIT 1", f.students[0].id)!;
    expect(buffer.toString('latin1')).toContain(issued.verification_url); expect(text).toContain(issued.folio);
    const verified = await request(app).get(`/api/documents/verify/${issued.token}`).expect(200);
    expect(verified.body.document.content.subjects.map((s: any) => s.semester)).toEqual([1, 2, 3]);
    expect(verified.body.document.student.program).toBe('Licenciatura en Enfermería');
    const csv = await zip.file('Indice.csv')!.async('string');
    expect(csv).toContain(issued.folio); expect(csv).toContain(pdfName); expect(csv).not.toContain('private@example.invalid');
    expect(await zip.file('LEEME.txt')!.async('string')).toContain('PDF generados: 1');
  });
  it('filters by the student curricular semester rather than the group semester or evaluation partial', async () => {
    const f = fixture(2), secondPeriod = get<{id:number}>("SELECT id FROM curricular_periods WHERE sequence=2")!.id;
    run("UPDATE enrollments SET curricular_period_id=? WHERE id=?", secondPeriod, f.students[1].enrollment);
    const options = await request(app).get(`/api/reports/kardex-options?groupId=${f.group}&semester=2`).set('Authorization', auth).expect(200);
    expect(options.body.studentCount).toBe(1);
    const response = await download(`?groupId=${f.group}&semester=2`).expect(200);
    const zip = await JSZip.loadAsync(response.body), files = Object.keys(zip.files).filter(name => name.endsWith('.pdf'));
    expect(files).toHaveLength(1); expect(files[0]).toContain('/Semestre-02/'); expect(files[0]).toContain(f.students[1].number);
    const text = await pdfText(await zip.file(files[0])!.async('nodebuffer'));
    expect(text).toContain(`Materia 1 muestra ${f.n}`); expect(text).toContain(`Materia 2 muestra ${f.n}`); expect(text).not.toContain(`Materia 3 muestra ${f.n}`);
  });
  it('reports missing enrollments and semesters explicitly and rejects an entirely incomplete selection', async () => {
    const f = fixture(2), unassigned = fixture();
    run("UPDATE enrollments SET curricular_period_id=NULL WHERE id=?", f.students[1].enrollment);
    run("UPDATE groups SET curricular_period_id=NULL WHERE id=?", f.group);
    run("UPDATE enrollments SET is_active=0 WHERE id=?", unassigned.students[0].enrollment);
    const response = await download(`?groupId=${f.group}`).expect(200);
    expect(response.headers['x-kardex-generated']).toBe('1'); expect(response.headers['x-kardex-omitted']).toBe('1');
    const zip = await JSZip.loadAsync(response.body), csv = await zip.file('Indice.csv')!.async('string');
    expect(csv).toContain(f.students[1].number); expect(csv).toContain('Configura el semestre actual');
    expect(all('SELECT id FROM issued_documents WHERE student_id=?', f.students[1].id)).toHaveLength(0);
    const allOptions = kardexArchiveOptions(); expect(allOptions.incompleteCount).toBeGreaterThan(1);
    run("UPDATE enrollments SET curricular_period_id=NULL WHERE id=?", f.students[0].enrollment);
    await download(`?groupId=${f.group}`).expect(409);
    const valid = fixture(); await download(`?groupId=${valid.group}`).expect(200);
  });
  it('uses safe, non-colliding paths and protects CSV fields from spreadsheet formulas', async () => {
    const f = fixture(2);
    run("UPDATE groups SET name='=formula/../../outside' WHERE id=?", f.group);
    run("UPDATE students SET first_name='=SUM(1)',last_name='Mismo nombre' WHERE id IN (?,?)", ...f.students.map(st => st.id));
    const zip = await JSZip.loadAsync((await download(`?groupId=${f.group}`).expect(200)).body);
    const names = Object.keys(zip.files).filter(name => name.endsWith('.pdf'));
    expect(names).toHaveLength(2); expect(new Set(names).size).toBe(2);
    for (const name of names) { expect(name).not.toContain('..'); expect(name.startsWith('/')).toBe(false); }
    expect(await zip.file('Indice.csv')!.async('string')).toContain("'=formula");
    expect(kardexPathPart('/../\\evil')).toBe('evil');
  });
  it('requires staff issuance permission and validates unknown or empty filters before creating a document', async () => {
    const f = fixture();
    const uid = insert("INSERT INTO users(full_name,email,password_hash,role_id) VALUES('Consulta','kardex-consulta@example.invalid','unused',(SELECT id FROM roles WHERE name='Consulta'))");
    for (const route of ['/api/reports/kardex-options', '/api/reports/kardex.zip']) {
      await request(app).get(route).expect(401);
      await request(app).get(route).set('Authorization', `Bearer ${signToken(loadUser(uid)!)}`).expect(403);
    }
    const before = get<{n:number}>('SELECT COUNT(*) AS n FROM issued_documents')!.n;
    await download('?groupId=-1').expect(400); await download('?semester=bad').expect(400);
    await download('?groupId=999999').expect(404); await download('?semester=999999').expect(400);
    await download(`?groupId=${f.group}&semester=6`).expect(409);
    expect(get<{n:number}>('SELECT COUNT(*) AS n FROM issued_documents')!.n).toBe(before);
  });
  it('bounds concurrent generations and cleans temporary files after cancellation', async () => {
    const f = fixture(8);
    const results = await Promise.all([download(`?groupId=${f.group}`), download(`?groupId=${f.group}`)]);
    expect(results.map(r => r.status).sort()).toEqual([200, 503]);
    const existing = new Set(await folders()), interrupted = download(`?groupId=${f.group}`);
    const pending = interrupted.then(() => undefined, () => undefined);
    await new Promise(resolve => setTimeout(resolve, 30)); interrupted.abort(); await pending;
    let result;
    for (let i = 0; i < 30; i++) {
      result = await download(`?groupId=${f.group}`); if (result.status !== 503) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    expect(result?.status).toBe(200);
    let remaining: string[] = [];
    for (let i = 0; i < 30; i++) {
      remaining = (await folders()).filter(name => !existing.has(name)); if (!remaining.length) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    expect(remaining).toEqual([]);
  }, 15000);
});
