import { test } from "node:test";
import assert from "node:assert/strict";
import { claveTiempo, lineaDeTiempo, resumirPorSede } from "../docente/analitica.js";

// 2026-11-25 08:30 en El Salvador (UTC-6) = 14:30 UTC
const DIA1_0830 = Date.UTC(2026, 10, 25, 14, 30);
const DIA1_0945 = Date.UTC(2026, 10, 25, 15, 45);
// 2026-11-26 00:30 UTC sigue siendo 25/11 (18:30) en El Salvador
const DIA1_1830 = Date.UTC(2026, 10, 26, 0, 30);
const DIA2_0800 = Date.UTC(2026, 10, 26, 14, 0);

const SEDES = { A1: "Sede Norte", A2: "Sede Norte", B1: "Sede Sur" };
const sedeDe = (id) => SEDES[id] ?? id;

const EVENTOS = [
  { tipo: "alerta", detalle: "segunda_persona", examenId: "A1", nie: "1", _sesionId: "s1", tsMs: DIA1_0830 },
  { tipo: "alerta", detalle: "mirada_fuera", examenId: "A2", nie: "2", _sesionId: "s2", tsMs: DIA1_0945 },
  { tipo: "alerta", detalle: "mirada_fuera", examenId: "B1", nie: "3", _sesionId: "s3", tsMs: DIA1_1830 },
  { tipo: "alerta", detalle: "objeto_no_permitido", examenId: "B1", nie: "3", _sesionId: "s3", tsMs: DIA2_0800 },
  { tipo: "advertencia", detalle: "salió", examenId: "B1", nie: "3", _sesionId: "s3", tsMs: DIA2_0800 },
  { tipo: "alerta", detalle: "mirada_fuera", examenId: "B1", nie: "4", _sesionId: "s4", tsMs: null },
];

test("claveTiempo agrupa en hora de El Salvador, no UTC", () => {
  assert.equal(claveTiempo(DIA1_0830), "2026-11-25");
  assert.equal(claveTiempo(DIA1_1830), "2026-11-25");
  assert.equal(claveTiempo(DIA1_0830, "hora"), "2026-11-25 08");
  assert.equal(claveTiempo(DIA1_1830, "hora"), "2026-11-25 18");
});

test("lineaDeTiempo por día cuenta solo alertas, por sede, en orden cronológico", () => {
  const { sedes, filas } = lineaDeTiempo(EVENTOS, { sedeDe });
  assert.deepEqual(filas.map((f) => [f.clave, f.total]), [["2026-11-25", 3], ["2026-11-26", 1]]);
  assert.deepEqual(filas[0].porSede, { "Sede Norte": 2, "Sede Sur": 1 });
  assert.deepEqual(sedes, [{ sede: "Sede Norte", total: 2 }, { sede: "Sede Sur", total: 2 }]);
});

test("lineaDeTiempo por hora", () => {
  const { filas } = lineaDeTiempo(EVENTOS, { sedeDe, granularidad: "hora" });
  assert.deepEqual(filas.map((f) => f.clave), ["2026-11-25 08", "2026-11-25 09", "2026-11-25 18", "2026-11-26 08"]);
});

test("resumirPorSede junta sesiones y alertas", () => {
  const sesiones = [
    { examenId: "A1", estado: "terminado" },
    { examenId: "A2", estado: "anulado" },
    { examenId: "B1", estado: "terminado" },
    { examenId: "B1", estado: "en_curso" },
  ];
  assert.deepEqual(resumirPorSede(sesiones, EVENTOS, sedeDe), [
    { sede: "Sede Sur", estudiantes: 2, anulados: 0, alertas: 3, estudiantesConAlertas: 2 },
    { sede: "Sede Norte", estudiantes: 2, anulados: 1, alertas: 2, estudiantesConAlertas: 2 },
  ]);
});
