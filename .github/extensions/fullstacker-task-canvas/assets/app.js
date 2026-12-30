const params = new URLSearchParams(location.search);
const token = params.get("token") ?? "";
const lockedTask = params.get("task") ?? "";
if (lockedTask) document.body.classList.add("task-mode");
const main = document.getElementById("main");
const banner = document.getElementById("banner");

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error ?? `Error ${response.status}`);
  return data;
}

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "class") node.className = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (value !== false && value != null) node.setAttribute(key, value === true ? "" : value);
  }
  for (const child of children.flat()) node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  return node;
}

function notify(message, kind = "ok") {
  banner.hidden = !message;
  banner.className = `banner ${kind}`;
  banner.textContent = message ?? "";
}

async function guarded(action) {
  try {
    notify(null);
    await action();
  } catch (error) {
    notify(error.message, "error");
  }
}

const formatDate = (value) => new Date(value).toLocaleString("es-AR");

function hero(title, subtitle) {
  return el("section", { class: "home-hero" },
    el("div", { class: "home-hero-copy" }, el("h2", {}, title), el("p", {}, subtitle)));
}

function openManualModal(onCreated) {
  const field = (label, name, props = {}, tag = "input") =>
    el("label", { class: "field" }, label, el(tag, { name, ...props }));
  const title = field("Título *", "title", { type: "text", maxlength: "300", required: true });
  const form = el("form", { class: "card stack modal-card" },
    el("h3", {}, "Nueva tarea manual"),
    el("p", { class: "muted" }, "Sin Jira: completá la metadata a mano."),
    field("Código (opcional; si queda vacío se asigna ISSUE-DDMMAAAA-n)", "code", { type: "text", maxlength: "30", placeholder: "Ej. ISSUE-30122026-1" }),
    title,
    field("Descripción", "description", { rows: "5", maxlength: "60000" }, "textarea"),
    field("Tipo", "issueType", { type: "text", maxlength: "100", placeholder: "Ej. Evolutiva, Incidente" }),
    field("Prioridad", "priority", { type: "text", maxlength: "100" }),
    field("Responsable", "assignee", { type: "text", maxlength: "200" }),
    field("Etiquetas (separadas por coma)", "labels", { type: "text", maxlength: "500" }));
  const create = el("button", { class: "primary", type: "submit" }, "Crear tarea");
  const cancel = el("button", { class: "secondary", type: "button" }, "Cancelar");
  const errorLine = el("p", { class: "banner error", role: "alert" });
  form.append(errorLine, el("div", { class: "row" }, create, cancel));
  const overlay = el("div", { class: "modal-overlay" }, form);
  const close = () => overlay.remove();
  cancel.addEventListener("click", close);
  overlay.addEventListener("click", (event) => { if (event.target === overlay) close(); });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    create.disabled = true;
    create.textContent = "Creando…";
    errorLine.textContent = "";
    try {
      const body = Object.fromEntries(new FormData(form).entries());
      const result = await api("/api/proa-tasks/manual", { method: "POST", body });
      close();
      await onCreated(result);
    } catch (error) {
      errorLine.textContent = error.message;
    } finally {
      create.disabled = false;
      create.textContent = "Crear tarea";
    }
  });
  document.body.append(overlay);
  title.querySelector("input").focus();
}

async function showHome(view = "tasks") {
  setTab(view);
  if (view === "done") return showDone();
  const input = el("input", {
    name: "reference",
    id: "reference-input",
    type: "text",
    maxlength: "500",
    placeholder: "PROA-318659 o link de Jira. Vacío = tarea manual sin Jira",
  });
  const submit = el("button", { class: "primary", type: "submit" }, "Crear");
  const suggestions = el("div", { class: "suggestions" });
  const form = el("form", { class: "card stack" },
    el("label", { class: "field", for: "reference-input" }, "Código o link de la PROA (opcional)"),
    el("div", { class: "input-row" }, input, submit),
    suggestions);
  const report = (result) => notify(result.sessionError
    ? `Tarea ${result.task.code} creada, pero la sesión falló: ${result.sessionError}`
    : result.alreadyExists
      ? `La tarea ${result.task.code} ya existía; no se modificó.`
      : `Tarea ${result.task.code} creada y sesión abierta en Copilot App.`,
  result.sessionError ? "error" : "ok");
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!input.value.trim()) {
      openManualModal(async (result) => {
        await showHome();
        report(result);
      });
      return;
    }
    guarded(async () => {
      submit.disabled = true;
      submit.textContent = "Creando…";
      try {
        const result = await api("/api/proa-tasks", { method: "POST", body: { reference: input.value } });
        await showHome();
        report(result);
      } finally {
        submit.disabled = false;
        submit.textContent = "Crear";
      }
    });
  });

  const tasks = await api("/api/proa-tasks");
  main.replaceChildren(
    hero("Tareas de trabajo", "Ingresá una PROA: se obtiene su metadata de Jira, se crea su carpeta en el Workspace y se abre la sesión en Copilot App."),
    form,
    el("h2", {}, `En curso (${tasks.filter((t) => t.state !== "Finalizado").length})`),
    ...taskList(tasks.filter((t) => t.state !== "Finalizado"), "No hay tareas en curso."));
  loadSuggestions(suggestions);
}

async function loadSuggestions(container) {
  container.replaceChildren(el("p", { class: "muted" }, "Buscando tus tareas del sprint en Jira…"));
  try {
    const issues = await api("/api/jira/assigned");
    if (!container.isConnected) return;
    if (!issues.length) {
      container.replaceChildren(el("p", { class: "muted" }, "No tenés tareas en curso del sprint sin cargar en el Workspace."));
      return;
    }
    container.replaceChildren(
      el("div", { class: "muted" }, `Asignaciones en Jira (${issues.length})`),
      el("div", { class: "suggestion-list" }, issues.map((issue) => {
        const take = el("button", { class: "secondary icon-button", type: "button", title: "Importar", "aria-label": `Importar ${issue.key}` }, "⤓");
        take.addEventListener("click", () => guarded(async () => {
          take.disabled = true;
          take.textContent = "…";
          const result = await api("/api/proa-tasks", { method: "POST", body: { reference: issue.key } });
          await showHome();
          notify(result.sessionError
            ? `Tarea ${result.task.code} creada, pero la sesión falló: ${result.sessionError}`
            : `Tarea ${result.task.code} creada y sesión abierta en Copilot App.`,
          result.sessionError ? "error" : "ok");
        }));
        const kindLabel = { ticket: "Ticket", tactica: "Táctica", evolutiva: "Evolutiva" }[issue.kind] ?? (issue.classification || "Sin clasif.");
        return el("div", { class: `suggestion-row kind-${issue.kind}`, title: [kindLabel, issue.issueType, issue.priority, issue.status].filter(Boolean).join(" · ") },
          el("span", { class: `kind-badge kind-${issue.kind}` }, kindLabel),
          jiraLink(issue.key),
          el("span", { class: "suggestion-title" }, issue.title),
          el("span", { class: "muted suggestion-status" }, [issue.issueType, issue.status].filter(Boolean).join(" · ")),
          take);
      })));
  } catch (error) {
    if (container.isConnected) container.replaceChildren(el("p", { class: "muted" }, `No se pudo consultar Jira: ${error.message}`));
  }
}

async function showDone() {
  const tasks = (await api("/api/proa-tasks")).filter((t) => t.state === "Finalizado");
  main.replaceChildren(
    hero("Tareas finalizadas", "Podés abrir una tarea finalizada para ver su detalle o reabrirla (vuelve a En curso)."),
    el("h2", {}, `Finalizadas (${tasks.length})`),
    ...taskList(tasks, "Todavía no hay tareas finalizadas."));
}

function taskList(tasks, emptyText) {
  return [tasks.length ? el("div", { class: "stack" }, tasks.map(taskRow)) : el("div", { class: "card empty" }, emptyText)];
}

async function changeState(code, action) {
  const result = await api(`/api/proa-tasks/${encodeURIComponent(code)}/${action}`, { method: "POST", body: {} });
  const warnings = result.warnings ?? [];
  notify(warnings.length ? warnings.join(" ") : action === "finalize" ? "Tarea finalizada." : "Tarea reabierta.", warnings.length ? "error" : "ok");
  await showTask(code, action === "finalize");
}

async function launchSession(code) {
  await api(`/api/proa-tasks/${encodeURIComponent(code)}/launch-session`, { method: "POST", body: {} });
  await showTask(code);
  notify("Subsesión creada y abierta en Copilot App.");
}

async function openSession(code, sessionId) {
  await api(`/api/proa-tasks/${encodeURIComponent(code)}/open-session`, { method: "POST", body: { sessionId } });
  notify("Abriendo la sesión en Copilot App.");
}

const jiraKeyPattern = /^[A-Za-z][A-Za-z0-9]+-\d+$/;
const openJira = (key) => guarded(() => api("/api/open-jira", { method: "POST", body: { key } }));

function jiraLink(key, props = {}) {
  if (!jiraKeyPattern.test(key)) return el("strong", { class: "mono" }, key);
  return el("a", {
    class: "jira-link mono", href: "#", title: `Abrir ${key} en Jira`,
    onclick: (event) => { event.preventDefault(); event.stopPropagation(); openJira(key); },
    ...props,
  }, key);
}

function jiraButton(key) {
  if (!jiraKeyPattern.test(key)) return "";
  return el("button", { class: "secondary icon-button", type: "button", title: "Abrir en Jira", "aria-label": `Abrir ${key} en Jira`, onclick: () => openJira(key) }, "↗");
}

function taskRow(task) {
  return el("div", { class: "card task-row" },
    el("div", { class: "task-row-content" },
      el("div", { class: "task-row-heading" },
        jiraLink(task.code),
        el("button", { class: "task-title-button", type: "button", onclick: () => guarded(() => showTask(task.code)) }, `— ${task.title}`)),
      el("div", { class: "task-row-meta" }, el("span", {}, task.jiraStatus ?? ""), el("span", {}, formatDate(task.createdAtUtc)))),
    jiraButton(task.code));
}

async function showTask(code, archiveHint = false) {
  const { task, sessions, parentSessionId } = await api(`/api/proa-tasks/${encodeURIComponent(code)}`);
  main.replaceChildren(
    lockedTask
      ? (parentSessionId ? el("button", { class: "secondary", type: "button", onclick: () => guarded(async () => { await api("/api/open-parent", { method: "POST", body: { code: task.code } }); }) }, "← Volver") : "")
      : el("button", { class: "secondary", type: "button", onclick: () => guarded(() => showHome(task.state === "Finalizado" ? "done" : "tasks")) }, "← Volver"),
    el("div", { class: "card actions-panel" },
      el("h3", {}, "Acciones"),
      el("div", { class: "row" },
        el("button", { type: "button", onclick: () => guarded(() => changeState(task.code, task.state === "Finalizado" ? "reopen" : "finalize")) },
          task.state === "Finalizado" ? "Reabrir tarea" : "Finalizar tarea"),
        el("button", { type: "button", onclick: () => guarded(() => launchSession(task.code)) }, "Nueva subsesión"),
        jiraKeyPattern.test(task.code)
          ? el("button", { class: "secondary", type: "button", onclick: () => openJira(task.code) }, "↗ Abrir en Jira")
          : "")),
    el("div", { class: "stack" },
      el("div", { class: "card" },
        el("h2", { class: "task-detail-title" }, jiraLink(task.code), ` — ${task.title}`),
        el("div", { class: "task-row-meta" },
          el("span", {}, task.jiraStatus ?? ""), el("span", {}, task.issueType ?? ""), el("span", {}, formatDate(task.createdAtUtc))),
        el("p", { class: "task-detail-description" }, task.description || "Sin descripción."),
        el("p", { class: "muted mono" }, task.folderPath),
        el("div", { class: "task-row-meta" },
          el("span", {}, task.state === "Finalizado" ? "Finalizada" : "En curso")),
        archiveHint ? el("p", { class: "muted" }, "La carpeta se movió a Finalizado. Archivá la sesión manualmente desde Copilot App.") : ""),
      lockedTask ? "" : el("div", { class: "card" }, el("h3", {}, "Sesiones de Copilot"),
        sessions.length
          ? sessions.map((s) => el("div", { class: "task-row-meta" },
            el("span", {}, s.name), el("span", { class: "mono" }, s.sessionId), el("span", {}, formatDate(s.createdAtUtc)),
            el("button", { class: "secondary", type: "button", onclick: () => guarded(() => openSession(task.code, s.sessionId)) }, "Abrir")))
          : el("p", { class: "muted" }, "Aún no se abrió ninguna sesión."))));
}

let devTimer = null;

function setTab(name) {
  clearTimeout(devTimer);
  document.getElementById("tab-tasks").setAttribute("aria-pressed", String(name === "tasks"));
  document.getElementById("tab-done").setAttribute("aria-pressed", String(name === "done"));
  document.getElementById("tab-dev").setAttribute("aria-pressed", String(name === "dev"));
}

async function showDev() {
  setTab("dev");
  const status = await api("/api/dev/status");
  const message = el("input", { type: "text", maxlength: "200", placeholder: "feat: descripción del cambio" });
  const ship = el("button", { class: "primary", type: "button" }, "Publicar");
  const refresh = el("button", { class: "secondary", type: "button", onclick: () => guarded(showDev) }, "Actualizar estado");
  const output = el("pre", { class: "job-output mono" });
  const jobState = el("p", { class: "muted" });
  const jobCard = el("div", { class: "card stack" }, el("h3", {}, "Última publicación"), jobState, output);
  jobCard.hidden = true;

  const renderJob = (job) => {
    if (!job) return;
    jobCard.hidden = false;
    jobState.textContent = job.running
      ? `En curso: ${job.message}`
      : `${job.exitCode === 0 ? "Terminó bien" : `Falló (código ${job.exitCode})`}: ${job.message}`;
    output.textContent = job.output;
    output.scrollTop = output.scrollHeight;
    ship.disabled = job.running;
  };

  const poll = async () => {
    const current = await api("/api/dev/status");
    renderJob(current.job);
    if (current.job?.running) devTimer = setTimeout(() => guarded(poll), 1500);
    else if (current.job) notify(current.job.exitCode === 0
      ? "Publicado. Recargá las extensiones para aplicar los cambios."
      : "La publicación falló; revisá la salida.", current.job.exitCode === 0 ? "ok" : "error");
  };

  ship.addEventListener("click", () => guarded(async () => {
    if (!message.value.trim()) throw new Error("Escribí el mensaje de commit.");
    ship.disabled = true;
    renderJob(await api("/api/dev/ship", { method: "POST", body: { message: message.value } }));
    devTimer = setTimeout(() => guarded(poll), 1500);
  }));

  main.replaceChildren(
    hero("Desarrollo", "Publicá los cambios de Fullstacker: tests, republicación del Core, commit y push de ambos repos."),
    ...status.repos.map((repo) => el("div", { class: "card" },
      el("h3", {}, repo.name),
      !repo.available
        ? el("p", { class: "muted" }, repo.error ?? "Repositorio no disponible.")
        : [el("p", { class: "muted mono" }, repo.branch),
          repo.changes.length
            ? el("ul", { class: "change-list mono" }, repo.changes.map((line) => el("li", {}, line)))
            : el("p", { class: "muted" }, "Sin cambios pendientes.")])),
    el("div", { class: "card stack" },
      el("label", { class: "field" }, "Mensaje de commit", message),
      el("div", { class: "row" }, ship, refresh),
      status.scriptAvailable ? "" : el("p", { class: "muted" }, "No se encontró fs-ship.ps1.")),
    jobCard);
  renderJob(status.job);
  if (status.job?.running) devTimer = setTimeout(() => guarded(poll), 1500);
}

document.getElementById("brand-home").addEventListener("click", () => guarded(() => showHome("tasks")));
document.getElementById("tab-tasks").addEventListener("click", () => guarded(() => showHome("tasks")));
document.getElementById("tab-done").addEventListener("click", () => guarded(() => showHome("done")));
document.getElementById("tab-dev").addEventListener("click", () => guarded(showDev));
const aboutPanel = document.getElementById("about");
const loadAbout = async () => {
  const { canvas, core } = await api("/api/about");
  const fmt = (v) => (v ? new Date(v).toLocaleString("es-AR") : "—");
  const row = (label, value) => el("div", { class: "about-row" }, el("span", {}, label), el("span", { class: "mono" }, value));
  document.getElementById("about-body").replaceChildren(
    el("h3", {}, "Canvas"),
    row("Versión", `${canvas.version} (${canvas.commit || "sin commit"})${canvas.uncommittedChanges ? " · con cambios sin commitear" : ""}`),
    row("Último commit", fmt(canvas.commitDateUtc)),
    row("Cargado", fmt(canvas.loadedAtUtc)),
    el("h3", {}, "MCP Core"),
    row("Versión", `${core.version}${core.baseCommit ? ` (${core.baseCommit})` : ""}${core.uncommittedChanges ? " · compilado con cambios" : ""}`),
    row("Compilado", fmt(core.builtAtUtc)),
    row("Estado", core.running ? "En ejecución" : "Detenido"),
    row("Host", core.hostDll || "—"),
    core.note ? el("p", {}, core.note) : "");
};
aboutPanel.addEventListener("toggle", () => aboutPanel.open && guarded(loadAbout));

guarded(async () => {
  const info = await api("/api/workspace");
  document.getElementById("workspace-label").textContent = info.rootPath;
  if (lockedTask) return showTask(lockedTask);
  await showHome();
});
