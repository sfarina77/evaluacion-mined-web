import { nube, nubeConfigurada } from "../src/nube/nube.js";
import { obtener as obtenerExamenes } from "../src/login/examenConfig.js";
import { describirEvento, SITUACIONES } from "../docente/etiquetas.js";
import {
  filtrarEventos,
  soloConFoto,
  contarPorSituacion,
  resumirPorExamen,
  combinarBitacora,
  lineaDeTiempo,
  resumirPorSede,
  claveTiempo,
  ZONA_HORARIA,
} from "../docente/analitica.js";

/**
 * Consola de integridad (evaluacionsv.com/docente/admin.html): galería de
 * evidencia y análisis entre TODOS los exámenes, no uno a la vez como el
 * panel en vivo (index.html/panel.js). Es la respuesta a "¿no es fácil
 * copiarse? y si lo hacen, ¿lo bloqueamos o lo analizamos?" -- ver
 * docente/README.md.
 *
 * Acceso: admins (documento en `admins/{correo}`) y supervisores (documento
 * en `supervisores/{correo}`, 2026-11-27): el supervisor ve TODO lo de esta
 * consola en todas las sedes, pero solo lectura -- no puede crear/editar
 * exámenes ni asignar docentes como un admin. Un docente normal ve
 * el panel en vivo de sus propios exámenes, no esta consola -- las reglas de
 * Firestore (nube/firestore.rules) ya limitan lo que puede leer un docente a
 * sus exámenes asignados, así que esta pantalla no podría mostrarle más de lo
 * que las reglas permiten aunque quisiera: lo que hace este archivo es negar
 * el acceso ANTES, con un mensaje claro, en vez de dejar que cada consulta
 * falle una por una.
 *
 * Todo lo que viene de Firestore se pinta con textContent, nunca como HTML.
 */

const $ = (id) => document.getElementById(id);
const VENTANA_POR_OMISION_DIAS = 7;

const estado = {
  n: null,
  correo: null,
  infoExamenes: {},
  examenesNube: new Map(), // codigo -> documento examenes/{codigo} (colegio = sede)
  tramo: null, // clave de día/hora elegida en la línea de tiempo
  temporizador: null,
  sesiones: [],
  eventos: [], // de la ventana de fechas actual, con _sesionId y tsMs ya resueltos
  bitacora: [], // acciones de docentes (colección bitacora), ventana de fechas actual
  bitacoraErrores: [], // errores técnicos (colección bitacora_errores), misma ventana
  vista: "tiempo",
};

function mostrar(vista) {
  for (const id of ["vista-entrada", "vista-sin-config", "vista-sin-permiso", "vista-admin"]) {
    $(id).hidden = id !== vista;
  }
}

function el(etiqueta, { clase, texto } = {}, ...hijos) {
  const nodo = document.createElement(etiqueta);
  if (clase) nodo.className = clase;
  if (texto !== undefined) nodo.textContent = texto;
  nodo.append(...hijos);
  return nodo;
}

// ------------------------------------------------------------------ entrada

async function arrancar() {
  if (!nubeConfigurada()) {
    mostrar("vista-sin-config");
    return;
  }
  estado.n = await nube();
  const { auth, fa } = estado.n;

  $("boton-google").addEventListener("click", async () => {
    $("mensaje-entrada").hidden = true;
    const proveedor = new fa.GoogleAuthProvider();
    proveedor.setCustomParameters({ prompt: "select_account" });
    try {
      await fa.signInWithPopup(auth, proveedor);
    } catch (error) {
      if (error?.code !== "auth/popup-closed-by-user") avisarEntrada("No se pudo entrar. Intenta de nuevo.");
    }
  });
  $("boton-salir").addEventListener("click", () => fa.signOut(auth));

  fa.onAuthStateChanged(auth, (usuario) => {
    if (!usuario || usuario.isAnonymous) {
      $("usuario").hidden = true;
      mostrar("vista-entrada");
      return;
    }
    entrar(usuario).catch((error) => {
      console.error(error);
      avisarEntrada("No se pudo cargar la consola. Intenta de nuevo.");
      fa.signOut(auth);
    });
  });
}

function avisarEntrada(texto) {
  $("mensaje-entrada").textContent = texto;
  $("mensaje-entrada").hidden = false;
}

async function entrar(usuario) {
  const { db, fs, fa, auth } = estado.n;
  const correo = usuario.email?.toLowerCase() ?? "";
  const [admin, supervisor] = await Promise.all(
    ["admins", "supervisores"].map((coleccion) =>
      fs.getDoc(fs.doc(db, coleccion, correo)).then((d) => d.exists(), () => false),
    ),
  );
  if (!admin && !supervisor) {
    $("correo-sin-permiso").textContent = correo;
    mostrar("vista-sin-permiso");
    return;
  }
  estado.correo = correo;
  $("correo-usuario").textContent = correo;
  $("usuario").hidden = false;
  mostrar("vista-admin");

  const [{ examenes }, fotoExamenes] = await Promise.all([
    obtenerExamenes({}),
    fs.getDocs(fs.collection(db, "examenes")).catch((error) => {
      console.warn("[consola] no se pudieron leer los exámenes de la nube:", error);
      return { docs: [] };
    }),
  ]);
  estado.infoExamenes = examenes;
  estado.examenesNube = new Map(fotoExamenes.docs.map((d) => [d.id, d.data()]));
  llenarFiltroExamen();
  llenarFiltroSituacion();
  configurarFiltros();
  configurarPestanas();
  configurarDialogos();
  configurarLineaDeTiempo();

  // Semana por omisión: consultar TODO el historial desde el navegador no
  // escala (ver docs/escala_500mil.md) y acá no hay backend propio que
  // pre-agregue -- se amplía la ventana a mano si hace falta más rango.
  const hoy = new Date();
  const hace7 = new Date(hoy.getTime() - VENTANA_POR_OMISION_DIAS * 86_400_000);
  $("filtro-desde").value = formatoFecha(hace7);
  $("filtro-hasta").value = formatoFecha(hoy);

  await cargar();
}

function formatoFecha(fecha) {
  return fecha.toISOString().slice(0, 10);
}

// ------------------------------------------------------------------ filtros

function llenarFiltroExamen() {
  const select = $("filtro-examen");
  const codigos = new Set([...Object.keys(estado.infoExamenes), ...estado.examenesNube.keys()]);
  for (const codigo of [...codigos].sort()) {
    const opcion = el("option", { texto: `${codigo} — ${nombreExamen(codigo)}` });
    opcion.value = codigo;
    select.append(opcion);
  }
}

function nombreExamen(codigo) {
  return estado.examenesNube.get(codigo)?.nombre || estado.infoExamenes[codigo]?.nombre || "";
}

/**
 * Sede de un examen: el colegio que se le puso en la autoría (examenes/{codigo}
 * en Firestore). Las sesiones no guardan sede propia, así que un examen sin
 * colegio cuenta como su propia sede (nombre + código) -- si varias sedes
 * comparten el mismo código de examen, esta consola no las puede separar.
 */
function sedeDe(examenId) {
  const colegio = estado.examenesNube.get(examenId)?.colegio?.trim();
  if (colegio) return colegio;
  const nombre = nombreExamen(examenId);
  return nombre ? `${nombre} (${examenId})` : examenId ?? "—";
}

/** El select de sede se rehace con cada carga: salen las sedes de los datos
 * de la ventana actual, conservando la que estaba elegida. */
function llenarFiltroSede() {
  const select = $("filtro-sede");
  const elegida = select.value;
  const sedes = new Set();
  for (const sesion of estado.sesiones) sedes.add(sedeDe(sesion.examenId));
  for (const evento of estado.eventos) sedes.add(sedeDe(evento.examenId));
  if (elegida) sedes.add(elegida);
  const opciones = [...sedes].sort((a, b) => a.localeCompare(b, "es")).map((sede) => {
    const opcion = el("option", { texto: sede });
    opcion.value = sede;
    return opcion;
  });
  select.replaceChildren(Object.assign(el("option", { texto: "Todas" }), { value: "" }), ...opciones);
  select.value = elegida;
}

function llenarFiltroSituacion() {
  const select = $("filtro-situacion");
  for (const [clave, titulo] of Object.entries(SITUACIONES)) {
    const opcion = el("option", { texto: titulo });
    opcion.value = clave;
    select.append(opcion);
  }
}

function configurarFiltros() {
  $("boton-refrescar").addEventListener("click", () => cargar());
  // Examen/situación/NIE no necesitan volver a pedirle nada a Firestore: ya
  // tenemos los eventos de la ventana de fechas en memoria, solo se vuelve a
  // pintar. Cambiar las fechas sí vuelve a consultar (cambia la ventana).
  for (const id of ["filtro-sede", "filtro-examen", "filtro-situacion", "filtro-nie"]) {
    $(id).addEventListener("input", pintarTodo);
  }
  $("filtro-bitacora-tipo").addEventListener("input", pintarTodo);
}

function filtrosActuales() {
  const desde = $("filtro-desde").value ? new Date(`${$("filtro-desde").value}T00:00:00`).getTime() : null;
  const hasta = $("filtro-hasta").value ? new Date(`${$("filtro-hasta").value}T23:59:59`).getTime() : null;
  return {
    sede: $("filtro-sede").value || undefined,
    examenId: $("filtro-examen").value || undefined,
    situacion: $("filtro-situacion").value || undefined,
    nie: $("filtro-nie").value.trim() || undefined,
    desdeMs: desde ?? undefined,
    hastaMs: hasta ?? undefined,
  };
}

function configurarPestanas() {
  for (const boton of document.querySelectorAll(".pestana")) {
    boton.addEventListener("click", () => {
      estado.vista = boton.dataset.vista;
      for (const otro of document.querySelectorAll(".pestana")) otro.setAttribute("aria-selected", String(otro === boton));
      for (const seccion of document.querySelectorAll(".seccion-vista")) {
        seccion.hidden = seccion.id !== `seccion-${estado.vista}`;
      }
    });
  }
}

// -------------------------------------------------------------------- carga

async function cargar() {
  const { db, fs } = estado.n;
  $("mensaje-carga").hidden = false;
  $("mensaje-error-carga").hidden = true;
  const { desdeMs, hastaMs } = filtrosActuales();
  $("aviso-ventana").textContent =
    `Mostrando del ${$("filtro-desde").value} al ${$("filtro-hasta").value}. ` +
    "Una ventana más amplia tarda más y lee más datos.";

  try {
    const desdeFecha = desdeMs ? new Date(desdeMs) : null;
    const hastaFecha = hastaMs ? new Date(hastaMs) : null;

    // Rango simple en un solo campo (inicio/ts): no exige índice compuesto.
    // El resto de los filtros (examen, situación, NIE) se aplican en memoria
    // con las funciones puras de analitica.js, sobre este conjunto ya acotado.
    // El limit() es un tope de seguridad si alguien borra las dos fechas: sin
    // eso, una consulta sin rango leería la colección entera.
    const TOPE_LECTURA = 5000;
    const consultaSesiones = fs.query(
      fs.collection(db, "sesiones"),
      ...(desdeFecha ? [fs.where("inicio", ">=", desdeFecha)] : []),
      ...(hastaFecha ? [fs.where("inicio", "<=", hastaFecha)] : []),
      fs.orderBy("inicio", "desc"),
      fs.limit(TOPE_LECTURA),
    );
    const consultaEventos = fs.query(
      fs.collectionGroup(db, "eventos"),
      ...(desdeFecha ? [fs.where("ts", ">=", desdeFecha)] : []),
      ...(hastaFecha ? [fs.where("ts", "<=", hastaFecha)] : []),
      fs.orderBy("ts", "desc"),
      fs.limit(TOPE_LECTURA),
    );
    // Bitácora (2026-11-03): mismo criterio de ventana simple en un campo
    // (ts) que arriba, sin índice compuesto. `bitacora`/`bitacora_errores`
    // los escribe solo el Admin SDK (ver nube/firestore.rules) -- acá solo
    // se leen, filtradas y combinadas por docente/analitica.js.
    const consultaBitacora = fs.query(
      fs.collection(db, "bitacora"),
      ...(desdeFecha ? [fs.where("ts", ">=", desdeFecha)] : []),
      ...(hastaFecha ? [fs.where("ts", "<=", hastaFecha)] : []),
      fs.orderBy("ts", "desc"),
      fs.limit(TOPE_LECTURA),
    );
    const consultaErrores = fs.query(
      fs.collection(db, "bitacora_errores"),
      ...(desdeFecha ? [fs.where("ts", ">=", desdeFecha)] : []),
      ...(hastaFecha ? [fs.where("ts", "<=", hastaFecha)] : []),
      fs.orderBy("ts", "desc"),
      fs.limit(TOPE_LECTURA),
    );

    // La bitácora es secundaria: si sus reglas no dejan leerla (o la
    // colección no existe todavía) no debe tumbar la línea de tiempo ni la
    // evidencia -- antes un permiso denegado acá dejaba la consola en blanco.
    const secundaria = (consulta, nombre) =>
      fs.getDocs(consulta).catch((error) => {
        console.warn(`[consola] ${nombre} no disponible:`, error);
        return { docs: [] };
      });
    const [fotoSesiones, fotoEventos, fotoBitacora, fotoErrores] = await Promise.all([
      fs.getDocs(consultaSesiones),
      fs.getDocs(consultaEventos),
      secundaria(consultaBitacora, "bitácora"),
      secundaria(consultaErrores, "bitácora de errores"),
    ]);

    estado.sesiones = fotoSesiones.docs.map((d) => ({ id: d.id, ...d.data({ serverTimestamps: "estimate" }) }));
    estado.eventos = fotoEventos.docs.map((d) => {
      const datos = d.data({ serverTimestamps: "estimate" });
      return { ...datos, _sesionId: d.ref.parent.parent.id, tsMs: datos.ts?.toMillis?.() ?? null };
    });
    estado.bitacora = fotoBitacora.docs.map((d) => d.data({ serverTimestamps: "estimate" }));
    estado.bitacoraErrores = fotoErrores.docs.map((d) => d.data({ serverTimestamps: "estimate" }));
    estado.cargadoMs = Date.now();

    llenarFiltroSede();
    pintarTodo();
  } catch (error) {
    console.error("[consola] no se pudo cargar:", error);
    // El error más probable la primera vez es un índice compuesto que falta
    // -- Firestore lo dice en la consola del navegador con un link directo
    // para crearlo en un clic. Si no es eso, se muestra el mensaje tal cual.
    $("mensaje-error-carga").textContent =
      "No se pudo cargar. Si la consola del navegador (F12) muestra un enlace para crear un índice, ábrelo y espera " +
      "a que termine de construirse (unos minutos), luego vuelve a Actualizar. Detalle: " + (error?.message ?? error);
    $("mensaje-error-carga").hidden = false;
  } finally {
    $("mensaje-carga").hidden = true;
  }
}

function eventosFiltrados() {
  const filtros = filtrosActuales();
  const eventos = filtrarEventos(estado.eventos, filtros);
  return filtros.sede ? eventos.filter((e) => sedeDe(e.examenId) === filtros.sede) : eventos;
}

function sesionesFiltradas() {
  const { sede, examenId, nie } = filtrosActuales();
  return estado.sesiones.filter(
    (sesion) =>
      (!sede || sedeDe(sesion.examenId) === sede) &&
      (!examenId || sesion.examenId === examenId) &&
      (!nie || sesion.nie === nie),
  );
}

// ------------------------------------------------------------------ resumen

function pintarTodo() {
  pintarLineaDeTiempo();
  pintarResumen();
  pintarGaleria();
  pintarPorExamen();
  pintarBitacora();
}

function pintarResumen() {
  const sesiones = sesionesFiltradas();
  const eventos = eventosFiltrados();
  const anulados = sesiones.filter((s) => s.estado === "anulado").length;

  const cifra = (valor, texto) => el("div", { clase: "cifra" }, el("strong", { texto: String(valor) }), el("span", { texto }));
  $("cifras-globales").replaceChildren(
    cifra(sesiones.length, "sesiones en la ventana"),
    cifra(anulados, "exámenes anulados"),
    cifra(sesiones.length ? `${Math.round((anulados / sesiones.length) * 100)}%` : "—", "tasa de anulación"),
    cifra(eventos.filter((e) => e.tipo === "alerta").length, "alertas que contaron"),
  );

  const ranking = contarPorSituacion(eventos);
  $("sin-alertas").hidden = ranking.length > 0;
  const max = ranking[0]?.cantidad ?? 1;
  $("ranking-situaciones").replaceChildren(...ranking.map(({ titulo, cantidad }) => filaRanking(titulo, cantidad, max)));
}

function filaRanking(titulo, cantidad, max) {
  const relleno = el("div", { clase: "ranking-relleno" });
  relleno.style.width = `${Math.max(4, Math.round((cantidad / max) * 100))}%`;
  return el(
    "li",
    {},
    el("div", { clase: "ranking-fila" }, el("span", { texto: titulo }), el("strong", { texto: String(cantidad) })),
    el("div", { clase: "ranking-barra" }, relleno),
  );
}

// --------------------------------------------------------- línea de tiempo

const AUTO_REFRESCO_MS = 2 * 60_000;

function configurarLineaDeTiempo() {
  $("filtro-granularidad").addEventListener("input", () => {
    estado.tramo = null;
    pintarLineaDeTiempo();
  });
  $("boton-quitar-tramo").addEventListener("click", () => {
    estado.tramo = null;
    pintarLineaDeTiempo();
  });
  $("auto-refresco").addEventListener("change", () => {
    clearInterval(estado.temporizador);
    estado.temporizador = null;
    if ($("auto-refresco").checked) {
      // Mueve "hasta" a hoy para que la recarga alcance las alertas nuevas.
      $("filtro-hasta").value = formatoFecha(new Date());
      estado.temporizador = setInterval(() => {
        if (!document.hidden) cargar();
      }, AUTO_REFRESCO_MS);
    }
  });
}

function etiquetaTramo(clave, granularidad) {
  const [fecha, hora] = clave.split(" ");
  const [a, m, d] = fecha.split("-").map(Number);
  const dia = new Date(Date.UTC(a, m - 1, d, 12)).toLocaleDateString("es-SV", {
    weekday: "short",
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  });
  return granularidad === "hora" ? `${dia} · ${hora}:00–${hora}:59` : dia;
}

function pintarLineaDeTiempo() {
  const granularidad = $("filtro-granularidad").value;
  $("titulo-granularidad").textContent = granularidad === "hora" ? "hora" : "día";
  const eventos = eventosFiltrados();
  const sesiones = sesionesFiltradas();
  const alertas = eventos.filter((e) => e.tipo === "alerta");
  const { sedes, filas } = lineaDeTiempo(eventos, { granularidad, sedeDe });

  // Cifras de arriba: lo de la ventana y lo de hoy, para la jornada en curso.
  const hoy = claveTiempo(Date.now());
  const alertasHoy = alertas.filter((e) => e.tsMs != null && claveTiempo(e.tsMs) === hoy).length;
  const sesionesHoy = sesiones.filter((s) => s.inicio?.toMillis && claveTiempo(s.inicio.toMillis()) === hoy).length;
  const cifra = (valor, texto) => el("div", { clase: "cifra" }, el("strong", { texto: String(valor) }), el("span", { texto }));
  $("cifras-tiempo").replaceChildren(
    cifra(alertas.length, "alertas en la ventana"),
    cifra(alertasHoy, "alertas hoy"),
    cifra(sesionesHoy, "estudiantes hoy"),
    cifra(new Set(sesiones.map((s) => sedeDe(s.examenId))).size, "sedes con actividad"),
  );

  // Matriz tramo × sede. Con muchas sedes se muestran las 8 con más alertas
  // y el resto se suma en "Otras", para que la tabla siga siendo legible.
  const MAX_COLUMNAS = 8;
  const visibles = sedes.slice(0, MAX_COLUMNAS).map((s) => s.sede);
  const hayOtras = sedes.length > MAX_COLUMNAS;
  const maxCelda = Math.max(1, ...filas.flatMap((f) => Object.values(f.porSede)));
  const maxTotal = Math.max(1, ...filas.map((f) => f.total));

  $("encabezado-tiempo").replaceChildren(
    el("th", { texto: granularidad === "hora" ? "Hora" : "Día" }),
    el("th", { texto: "Total" }),
    ...visibles.map((sede) => el("th", { texto: sede })),
    ...(hayOtras ? [el("th", { texto: `Otras (${sedes.length - MAX_COLUMNAS})` })] : []),
  );
  $("sin-tiempo").hidden = filas.length > 0;
  $("filas-tiempo").replaceChildren(
    ...filas
      .slice()
      .reverse()
      .map((fila) => {
        const barra = el("div", { clase: "barra-tiempo" });
        barra.style.width = `${Math.max(4, Math.round((fila.total / maxTotal) * 100))}%`;
        const celdas = visibles.map((sede) => celdaCalor(fila.porSede[sede] ?? 0, maxCelda));
        if (hayOtras) {
          const otras = Object.entries(fila.porSede)
            .filter(([sede]) => !visibles.includes(sede))
            .reduce((suma, [, n]) => suma + n, 0);
          celdas.push(celdaCalor(otras, maxCelda));
        }
        const tr = el(
          "tr",
          { clase: `fila-tramo${estado.tramo === fila.clave ? " elegida" : ""}` },
          el("td", { clase: "tramo", texto: etiquetaTramo(fila.clave, granularidad) }),
          el("td", { clase: "total-tramo" }, el("strong", { texto: String(fila.total) }), barra),
          ...celdas,
        );
        tr.tabIndex = 0;
        const elegir = () => {
          estado.tramo = estado.tramo === fila.clave ? null : fila.clave;
          pintarLineaDeTiempo();
        };
        tr.addEventListener("click", elegir);
        tr.addEventListener("keydown", (e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            elegir();
          }
        });
        return tr;
      }),
  );

  // Comparación entre sedes
  $("filas-sedes").replaceChildren(
    ...resumirPorSede(sesiones, eventos, sedeDe).map((f) =>
      el(
        "tr",
        {},
        el("td", { texto: f.sede }),
        el("td", { texto: String(f.estudiantes) }),
        el("td", { texto: String(f.estudiantesConAlertas) }),
        el("td", { clase: f.alertas > 0 ? "texto-grave" : "", texto: String(f.alertas) }),
        el("td", { clase: f.anulados > 0 ? "texto-grave" : "", texto: String(f.anulados) }),
      ),
    ),
  );

  // Lista consolidada de alertas (todas las sedes), la más reciente primero.
  const delTramo = estado.tramo
    ? alertas.filter((e) => e.tsMs != null && claveTiempo(e.tsMs, granularidad) === estado.tramo)
    : alertas;
  $("titulo-tramo").textContent = estado.tramo ? `· ${etiquetaTramo(estado.tramo, granularidad)}` : "";
  $("boton-quitar-tramo").hidden = !estado.tramo;
  const ordenadas = delTramo.slice().sort((a, b) => (b.tsMs ?? Infinity) - (a.tsMs ?? Infinity));
  const MAX_FILAS = 500;
  $("filas-alertas").replaceChildren(...ordenadas.slice(0, MAX_FILAS).map(filaAlerta));
  const nota = $("nota-alertas");
  nota.hidden = ordenadas.length <= MAX_FILAS && ordenadas.length > 0;
  nota.textContent = ordenadas.length
    ? `Mostrando las ${MAX_FILAS} más recientes de ${ordenadas.length}. Elige un día/hora o una sede para ver el resto.`
    : "No hay alertas con los filtros actuales.";
  if (estado.cargadoMs) {
    $("aviso-ventana").textContent =
      `Mostrando del ${$("filtro-desde").value} al ${$("filtro-hasta").value} · actualizado ` +
      new Date(estado.cargadoMs).toLocaleTimeString("es-SV", { hour: "2-digit", minute: "2-digit" }) +
      " · Una ventana más amplia tarda más y lee más datos.";
  }
}

function celdaCalor(valor, max) {
  const td = el("td", { clase: "celda-calor", texto: valor ? String(valor) : "·" });
  if (valor) td.style.setProperty("--calor", String(0.12 + 0.6 * (valor / max)));
  return td;
}

function filaAlerta(evento) {
  const { titulo } = describirEvento(evento);
  const fecha = evento.tsMs
    ? new Date(evento.tsMs).toLocaleString("es-SV", {
        timeZone: ZONA_HORARIA,
        day: "2-digit",
        month: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      })
    : "—";
  const celdaFoto = el("td");
  if (typeof evento.foto === "string" && evento.foto.startsWith("data:image/jpeg;base64,")) {
    const imagen = el("img", { clase: "miniatura" });
    imagen.src = evento.foto;
    imagen.alt = `Foto: ${titulo}`;
    imagen.loading = "lazy";
    imagen.addEventListener("click", (e) => {
      e.stopPropagation();
      $("foto-grande").src = evento.foto;
      $("dialogo-foto").showModal();
    });
    celdaFoto.append(imagen);
  }
  const tr = el(
    "tr",
    { clase: "fila-alerta" },
    el("td", { texto: fecha }),
    el("td", { texto: sedeDe(evento.examenId) }),
    el("td", { texto: evento.examenId ?? "—" }),
    el("td", { texto: evento.nie ?? "—" }),
    el("td", {}, el("span", { clase: "chip grave", texto: titulo })),
    celdaFoto,
  );
  tr.title = "Ver la línea de tiempo de esta sesión";
  tr.addEventListener("click", () => abrirSesion(evento._sesionId, evento.examenId, evento.nie));
  return tr;
}

// ------------------------------------------------------------------ galería

function pintarGaleria() {
  const fotos = soloConFoto(eventosFiltrados());
  $("sin-fotos").hidden = fotos.length > 0;
  $("galeria").replaceChildren(
    ...fotos.slice(0, 300).map((evento) => {
      const { titulo } = describirEvento(evento);
      const tarjeta = el("button", { clase: "foto-tarjeta" });
      tarjeta.type = "button";
      const imagen = el("img");
      imagen.src = evento.foto;
      imagen.alt = titulo;
      imagen.loading = "lazy";
      tarjeta.append(
        imagen,
        el("div", { clase: "foto-pie" }, el("span", { texto: titulo }), el("span", { clase: "tenue", texto: evento.nie ?? "" })),
      );
      tarjeta.addEventListener("click", () => abrirSesion(evento._sesionId, evento.examenId, evento.nie));
      return tarjeta;
    }),
  );
  if (fotos.length > 300) {
    $("galeria").append(
      el("p", { clase: "tenue", texto: `Mostrando las primeras 300 de ${fotos.length} fotos. Acota los filtros para ver el resto.` }),
    );
  }
}

// -------------------------------------------------------------- por examen

function pintarPorExamen() {
  const resumen = resumirPorExamen(sesionesFiltradas());
  $("filas-examenes").replaceChildren(
    ...resumen.map((fila) =>
      el(
        "tr",
        {},
        el("td", { texto: `${fila.examenId} — ${nombreExamen(fila.examenId)}` }),
        el("td", { texto: String(fila.total) }),
        el("td", { clase: fila.anulado > 0 ? "texto-grave" : "", texto: String(fila.anulado) }),
        el("td", { texto: String(fila.terminado) }),
        el("td", { texto: String(fila.en_curso) }),
        el("td", { texto: `${Math.round(fila.tasaAnulacion * 100)}%` }),
      ),
    ),
  );
}

// ----------------------------------------------------------------- bitácora

const TITULOS_TIPO_BITACORA = { docente: "Docente", sesion: "Sesión", sistema: "Sistema" };

function pintarBitacora() {
  // examenId/nie de los filtros de arriba aplican igual acá -- eventosFiltrados()
  // ya los respeta; bitacora/bitacoraErrores no traen nie (no son por
  // estudiante), solo se acotan por examen cuando corresponde.
  const { examenId } = filtrosActuales();
  const porExamen = (lista) => (examenId ? lista.filter((e) => e.examenId === examenId) : lista);
  const filas = combinarBitacora({
    accionesDocentes: porExamen(estado.bitacora),
    eventosSesion: eventosFiltrados(),
    erroresSistema: porExamen(estado.bitacoraErrores),
    filtroTipo: $("filtro-bitacora-tipo").value || undefined,
  });
  $("sin-bitacora").hidden = filas.length > 0;
  $("filas-bitacora").replaceChildren(
    ...filas.slice(0, 500).map((fila) =>
      el(
        "tr",
        {},
        el("td", { texto: fila.tsMs ? new Date(fila.tsMs).toLocaleString("es-SV") : "—" }),
        el("td", {}, el("span", { clase: `chip ${fila.tipo}`, texto: TITULOS_TIPO_BITACORA[fila.tipo] ?? fila.tipo })),
        el("td", { texto: fila.origen }),
        el("td", { texto: fila.examenId ?? "—" }),
        el("td", { texto: fila.detalle }),
      ),
    ),
  );
}

// ------------------------------------------------------------ línea de tiempo

function configurarDialogos() {
  $("boton-cerrar-sesion").addEventListener("click", () => $("dialogo-sesion").close());
  $("dialogo-foto").addEventListener("click", () => $("dialogo-foto").close());
}

function abrirSesion(sesionId, examenId, nie) {
  const { db, fs } = estado.n;
  $("titulo-sesion").textContent = `NIE ${nie ?? ""}`;
  $("subtitulo-sesion").textContent = examenId ? `${sedeDe(examenId)} · ${examenId}` : "";
  $("linea-tiempo").replaceChildren(el("li", { clase: "tenue", texto: "Cargando…" }));
  $("dialogo-sesion").showModal();

  fs.getDocs(fs.query(fs.collection(db, "sesiones", sesionId, "eventos"), fs.orderBy("ts")))
    .then((foto) => pintarEventosSesion(foto.docs.map((d) => d.data({ serverTimestamps: "estimate" }))))
    .catch((error) => {
      console.error("[consola] eventos de sesión:", error);
      $("linea-tiempo").replaceChildren(el("li", { clase: "mensaje-error", texto: "No se pudo cargar la línea de tiempo." }));
    });
}

function pintarEventosSesion(eventos) {
  const horaCorta = (ms) => new Date(ms).toLocaleTimeString("es-SV", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  $("linea-tiempo").replaceChildren(
    ...eventos.map((evento) => {
      const { titulo, detalle, clase } = describirEvento(evento);
      const cuerpo = el("div", {}, el("span", { clase: `chip ${clase}`, texto: titulo }));
      if (detalle) cuerpo.append(el("p", { clase: "detalle", texto: detalle }));
      const item = el("li", {}, el("span", { clase: "hora", texto: evento.ts ? horaCorta(evento.ts.toMillis()) : "" }), cuerpo);
      if (typeof evento.foto === "string" && evento.foto.startsWith("data:image/jpeg;base64,")) {
        const imagen = el("img");
        imagen.src = evento.foto;
        imagen.alt = `Foto: ${titulo}`;
        imagen.addEventListener("click", () => {
          $("foto-grande").src = evento.foto;
          $("dialogo-foto").showModal();
        });
        item.append(imagen);
      }
      return item;
    }),
  );
  if (!eventos.length) $("linea-tiempo").replaceChildren(el("li", { clase: "tenue", texto: "Sin eventos." }));
}

arrancar();
