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
  const cancel = el("button", { class: "ghost", type: "button" }, "Cancelar");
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

function taskSubtabs(active) {
  return el("div", { class: "subtabs", role: "tablist", "aria-label": "Estado de las tareas" },
    [["tasks", "En curso"], ["done", "Finalizadas"]].map(([id, label]) =>
      el("button", { class: "subtab", type: "button", role: "tab", "aria-selected": String(id === active), onclick: () => guarded(() => showHome(id)) }, label)));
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
    taskSubtabs("tasks"),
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
        const take = el("button", { class: "ghost icon-button sm", type: "button", title: "Importar", "aria-label": `Importar ${issue.key}` }, "⤓");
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
    taskSubtabs("done"),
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
  return el("button", { class: "ghost icon-button sm", type: "button", title: "Abrir en Jira", "aria-label": `Abrir ${key} en Jira`, onclick: () => openJira(key) }, "↗");
}

function taskRow(task) {
  return el("div", { class: "card task-row", style: "cursor:pointer", onclick: () => guarded(() => showTask(task.code)) },
    el("div", { class: "task-row-content" },
      el("div", { class: "task-row-heading" },
        jiraLink(task.code),
        el("span", { class: "task-title-button" }, `— ${task.title}`)),
      el("div", { class: "task-row-meta" }, el("span", {}, task.jiraStatus ?? ""), el("span", {}, formatDate(task.createdAtUtc)))));
}

async function showTask(code, archiveHint = false) {
  const { task, sessions, parentSessionId } = await api(`/api/proa-tasks/${encodeURIComponent(code)}`);
  main.replaceChildren(
    el("div", { class: "toolbar" },
      lockedTask
        ? (parentSessionId ? el("button", { class: "ghost", type: "button", onclick: () => guarded(async () => { await api("/api/open-parent", { method: "POST", body: { code: task.code } }); }) }, "← Volver") : el("span"))
        : el("button", { class: "ghost", type: "button", onclick: () => guarded(() => showHome(task.state === "Finalizado" ? "done" : "tasks")) }, "← Volver"),
      el("div", { class: "toolbar-actions" },
        jiraKeyPattern.test(task.code)
          ? el("button", { class: "secondary", type: "button", onclick: () => openJira(task.code) }, "↗ Abrir en Jira")
          : "",
        el("button", { class: "secondary", type: "button", onclick: () => guarded(() => launchSession(task.code)) }, "Nueva subsesión"),
        el("button", { class: "primary", type: "button", onclick: () => guarded(() => changeState(task.code, task.state === "Finalizado" ? "reopen" : "finalize")) },
          task.state === "Finalizado" ? "Reabrir tarea" : "Finalizar tarea"))),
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
      taskTabs(task),
      lockedTask ? "" : el("div", { class: "card" }, el("h3", {}, "Sesiones de Copilot"),
        sessions.length
          ? sessions.map((s) => el("div", { class: "task-row-meta" },
            el("span", {}, s.name), el("span", { class: "mono" }, s.sessionId), el("span", {}, formatDate(s.createdAtUtc)),
            el("button", { class: "secondary sm", type: "button", onclick: () => guarded(() => openSession(task.code, s.sessionId)) }, "Abrir")))
          : el("p", { class: "muted" }, "Aún no se abrió ninguna sesión."))));
}

const confirmButton = (label, onconfirm, cls = "secondary") => {
  const button = el("button", { class: cls, type: "button" }, label);
  let armed = null;
  button.addEventListener("click", () => {
    if (armed) { clearTimeout(armed); armed = null; button.classList.remove("danger"); onconfirm(); return; }
    button.textContent = "¿Seguro?";
    button.classList.add("danger");
    armed = setTimeout(() => { armed = null; button.textContent = label; button.classList.remove("danger"); }, 3000);
  });
  return button;
};

function taskTabs(task) {
  const code = task.code;
  const tabs = [
    ["notes", "📝 Subtareas y notas", () => notesPanel(code)],
    ["scripts", "🗄 Scripts", () => filesPanel(code, "scripts", "Scripts de la tarea (SQL u otros). Se guardan en la carpeta Scripts.")],
    ["resources", "📎 Recursos", () => filesPanel(code, "resources", "Documentos, capturas y archivos de apoyo. Se guardan en la carpeta Recursos.")],
    ["repos", "🌿 Ramas", () => reposPanel(code)],
  ];
  const body = el("div", { class: "stack" });
  const bar = el("div", { class: "nav-tabs task-tabs" });
  const select = (id) => {
    for (const button of bar.children) button.setAttribute("aria-pressed", String(button.dataset.tab === id));
    guarded(async () => body.replaceChildren(await tabs.find(([key]) => key === id)[2]()));
  };
  for (const [id, label] of tabs) bar.append(el("button", { class: "secondary", type: "button", "data-tab": id, onclick: () => select(id) }, label));
  queueMicrotask(() => select("notes"));
  return el("div", { class: "card stack" }, bar, body);
}

async function notesPanel(code) {
  const base = `/api/task-notes/${encodeURIComponent(code)}`;
  let state = await api(base);
  const root = el("div", { class: "stack" });
  let editingId = null;

  const send = (body) => guarded(async () => { state = await api(base, { method: "POST", body }); render(); });

  const formFor = (item) => {
    const isTask = (item?.type ?? "task") === "task";
    const type = el("select", {}, el("option", { value: "task" }, "✅ Subtarea"), el("option", { value: "note" }, "📝 Nota"));
    type.value = item?.type ?? "task";
    if (item) type.disabled = true;
    const title = el("input", { type: "text", maxlength: "200", placeholder: "Título (obligatorio en subtareas)", value: item?.title ?? "" });
    const category = el("select", {}, state.categories.map((c) => el("option", { value: c }, c)));
    category.value = item?.category ?? "General";
    const content = el("textarea", { rows: "4", maxlength: "20000", placeholder: "Detalle…" });
    content.value = item?.content ?? "";
    const important = el("input", { type: "checkbox" });
    important.checked = item?.isImportant === true;
    const save = el("button", { class: "primary", type: "button" }, item ? "Guardar cambios" : "Agregar");
    const cancel = el("button", { class: "ghost", type: "button" }, "Cancelar");
    save.addEventListener("click", () => {
      const common = { title: title.value, content: content.value, category: category.value, isImportant: important.checked };
      editingId = null;
      send(item ? { action: "update", id: item.id, ...common } : { action: "add", type: type.value, ...common });
    });
    cancel.addEventListener("click", () => { editingId = null; render(); });
    return el("div", { class: "card stack note-form" },
      el("div", { class: "row" }, type, category, el("label", { class: "row" }, important, "⭐ Importante")),
      title, content, el("div", { class: "row" }, save, item || addOpen ? cancel : ""));
  };

  let addOpen = false;
  const noteCard = (item) => {
    if (editingId === item.id) return formFor(item);
    const isTask = item.type === "task";
    const check = isTask ? el("input", { type: "checkbox", title: "Completada" }) : "";
    if (isTask) { check.checked = item.completed; check.addEventListener("change", () => send({ action: "update", id: item.id, completed: check.checked })); }
    return el("div", { class: `card note-item${item.completed ? " done" : ""}${item.isImportant ? " important" : ""}` },
      el("div", { class: "row note-head" },
        check,
        el("strong", { class: "grow" }, `${item.isImportant ? "⭐ " : ""}${isTask ? item.title : "Nota"}`),
        el("span", { class: "muted" }, item.category),
        el("button", { class: "ghost icon-button sm", type: "button", title: "Importante", onclick: () => send({ action: "update", id: item.id, isImportant: !item.isImportant }) }, item.isImportant ? "★" : "☆"),
        el("button", { class: "ghost icon-button sm", type: "button", title: "Editar", onclick: () => { editingId = item.id; render(); } }, "✎"),
        confirmButton("🗑", () => send({ action: "delete", id: item.id }), "secondary icon-button")),
      item.content ? el("p", { class: "task-detail-description" }, item.content) : "",
      el("p", { class: "muted" }, formatDate(item.createdAtUtc)));
  };

  const order = (a, b) => (a.type === "task" ? 0 : 1) - (b.type === "task" ? 0 : 1)
    || Number(a.completed) - Number(b.completed)
    || Number(b.isImportant) - Number(a.isImportant)
    || b.createdAtUtc.localeCompare(a.createdAtUtc);

  function render() {
    const tasks = state.items.filter((i) => i.type === "task");
    const done = tasks.filter((i) => i.completed).length;
    root.replaceChildren(
      el("div", { class: "row" },
        el("span", { class: "muted grow" }, tasks.length ? `Subtareas: ${done}/${tasks.length} completadas · Notas: ${state.items.length - tasks.length}` : "Sin elementos todavía."),
        el("button", { class: "primary", type: "button", onclick: () => { addOpen = !addOpen; render(); } }, addOpen ? "✕ Cerrar" : "➕ Agregar")),
      addOpen ? formFor(null) : "",
      ...[...state.items].sort(order).map(noteCard));
  }
  render();
  return root;
}

async function reposPanel(code) {
  const base = `/api/task-repos/${encodeURIComponent(code)}`;
  let state = await api(base);
  const root = el("div", { class: "stack" });
  let lastLog = null;
  let adding = false;

  const send = (body, { reload = true } = {}) => guarded(async () => {
    const result = await api(base, { method: "POST", body });
    if (result.log) { lastLog = { name: body.name, ok: result.ok, log: result.log }; state = await api(base); }
    else if (reload) state = result;
    render();
  });
  const refresh = () => guarded(async () => { state = await api(base); render(); });

  const flag = (text, cls = "") => el("span", { class: `pill ${cls}` }, text);
  const branchLine = (label, b) => el("span", { class: "muted" },
    `${label}: ${b.name} `, flag(b.local ? "local" : "–", b.local ? "ok" : ""), " ", flag(b.remote ? "remoto" : "–", b.remote ? "ok" : ""));

  const repoCard = (repo) => {
    if (!repo.available) {
      return el("div", { class: "card stack" }, el("strong", {}, repo.name), el("p", { class: "muted" }, repo.error),
        el("button", { class: "danger sm", type: "button", onclick: () => send({ action: "unassign", name: repo.name }) }, "Quitar de la tarea"));
    }
    const blocked = repo.dirty > 0 || repo.merging;
    const push = el("input", { type: "checkbox" });
    const actions = el("div", { class: "row" },
      confirmButton("Preparar rama", () => send({ action: "prepare", name: repo.name }), "primary"),
      ["tst", "pre"].map((env) => confirmButton(`Promover a ${env.toUpperCase()}`, () => send({ action: "promote", name: repo.name, env, push: push.checked }))),
      el("label", { class: "row" }, push, "Publicar rama intermedia y abrir MR"));
    const mrs = el("div", { class: "row" }, ["tst", "pre"].filter((env) => repo.branches[env]?.remote).map((env) =>
      el("button", { class: "secondary sm", type: "button", onclick: () => send({ action: "open-mr", name: repo.name, env }, { reload: false }) }, `Abrir MR ${env.toUpperCase()} en Chrome`)));
    const log = lastLog?.name === repo.name
      ? el("pre", { class: `mono ${lastLog.ok ? "" : "error"}` }, lastLog.log.join("\n")) : "";
    return el("div", { class: "card stack" },
      el("div", { class: "row note-head" }, el("strong", {}, repo.name), el("span", { class: "grow" }),
        flag(`rama: ${repo.branch}`), repo.base ? flag(`base: ${repo.base}`) : "",
        repo.dirty ? flag(`${repo.dirty} cambios sin confirmar`, "warn") : flag("limpio", "ok"),
        repo.merging ? flag("merge en curso", "warn") : ""),
      el("p", { class: "muted mono" }, repo.path),
      repo.branches.dev ? el("div", { class: "stack" }, branchLine("Desarrollo", repo.branches.dev), branchLine("Testing", repo.branches.tst), branchLine("Preprod", repo.branches.pre)) : "",
      blocked ? el("p", { class: "muted" }, "Dejá el repositorio limpio y sin merge pendiente para operar sobre las ramas.") : actions,
      mrs, log,
      el("div", { class: "row" },
        el("button", { class: "secondary", type: "button", onclick: refresh }, "↻ Refrescar"),
        confirmButton("Quitar de la tarea", () => send({ action: "unassign", name: repo.name }))));
  };

  const registerForm = () => {
    const name = el("input", { type: "text", maxlength: "60", placeholder: "Nombre (ej. Prevenet)" });
    const path = el("input", { type: "text", placeholder: "Ruta local del repositorio (ej. E:\\Sancor\\...\\Prevenet)" });
    return el("div", { class: "card stack" }, name, path, el("div", { class: "row" },
      el("button", { class: "primary", type: "button", onclick: () => { adding = false; send({ action: "register", name: name.value, path: path.value }); } }, "Registrar y asignar"),
      el("button", { class: "ghost", type: "button", onclick: () => { adding = false; render(); } }, "Cancelar")));
  };

  function render() {
    const free = state.registry.filter((r) => !state.assigned.some((a) => a.name === r.name));
    const pick = el("select", {}, el("option", { value: "" }, "Asignar repositorio registrado…"), free.map((r) => el("option", { value: r.name }, r.name)));
    pick.addEventListener("change", () => pick.value && send({ action: "assign", name: pick.value }));
    root.replaceChildren(
      el("p", { class: "muted" }, "Ramas por repositorio sin consumir IA: fetch, merge de la principal, rama TST/PRE y MR en Chrome. Los conflictos se dejan en curso para resolverlos a mano; nunca se hace commit, reset ni force-push."),
      el("div", { class: "row" }, free.length ? pick : "", el("button", { class: "secondary", type: "button", onclick: () => { adding = true; render(); } }, "➕ Registrar repositorio")),
      adding ? registerForm() : "",
      state.assigned.length ? state.assigned.map(repoCard) : el("p", { class: "muted" }, "Esta tarea no tiene repositorios asignados."));
  }
  render();
  return root;
}

async function filesPanel(code, area, hint) {
  const base = `/api/task-files/${encodeURIComponent(code)}/${area}`;
  const post = (action, body) => api(`${base}/${action}`, { method: "POST", body });
  const root = el("div", { class: "stack" });
  let path = "";
  let editor = null;
  let adding = null;

  async function load() {
    const listing = await api(`${base}?path=${encodeURIComponent(path)}`);
    render(listing);
  }
  const run = (action) => guarded(async () => { await action(); await load(); });

  function render(listing) {
    if (editor) return renderEditor();
    const parts = path ? path.split("/") : [];
    const crumbs = el("div", { class: "row breadcrumb" },
      el("a", { href: "#", class: "jira-link", onclick: (e) => { e.preventDefault(); path = ""; guarded(load); } }, listing.folder),
      parts.map((part, index) => [" / ", el("a", { href: "#", class: "jira-link", onclick: (e) => { e.preventDefault(); path = parts.slice(0, index + 1).join("/"); guarded(load); } }, part)]));
    const toolbar = el("div", { class: "row" },
      el("button", { class: "primary", type: "button", onclick: () => { adding = "file"; render(listing); } }, "➕ Nuevo archivo"),
      el("button", { class: "secondary", type: "button", onclick: () => { adding = "folder"; render(listing); } }, "📁 Nueva carpeta"),
      el("button", { class: "secondary", type: "button", onclick: () => run(() => post("open", { path })) }, "Abrir en el Explorador"));
    let addForm = "";
    if (adding) {
      const name = el("input", { type: "text", maxlength: "150", placeholder: adding === "file" ? "nombre.sql" : "nombre de la carpeta" });
      const ok = el("button", { class: "primary", type: "button" }, "Crear");
      ok.addEventListener("click", () => run(async () => {
        const target = path ? `${path}/${name.value.trim()}` : name.value.trim();
        const kind = adding;
        adding = null;
        if (kind === "folder") await post("mkdir", { path, name: name.value });
        else { await post("create", { path: target, content: "" }); editor = { path: target, content: "", isNew: true }; }
      }));
      addForm = el("div", { class: "row" }, name, ok, el("button", { class: "ghost", type: "button", onclick: () => { adding = null; render(listing); } }, "Cancelar"));
    }
    const rows = listing.entries.map((entry) => {
      const rename = () => {
        const input = el("input", { type: "text", value: entry.name, maxlength: "150" });
        const ok = el("button", { class: "primary", type: "button" }, "OK");
        ok.addEventListener("click", () => run(() => post("rename", { path: entry.path, name: input.value })));
        row.replaceChildren(input, ok, el("button", { class: "ghost", type: "button", onclick: () => guarded(load) }, "Cancelar"));
      };
      const label = entry.isDirectory
        ? el("a", { href: "#", class: "jira-link grow", onclick: (e) => { e.preventDefault(); path = entry.path; guarded(load); } }, `📁 ${entry.name}`)
        : el("a", { href: "#", class: "grow", onclick: (e) => { e.preventDefault(); guarded(async () => { const file = await api(`${base}/file?path=${encodeURIComponent(entry.path)}`); editor = file; render(listing); }); } }, `📄 ${entry.name}`);
      const row = el("div", { class: "row file-row" },
        label,
        el("span", { class: "muted" }, entry.isDirectory ? "" : `${Math.max(1, Math.round(entry.size / 1024))} KB`),
        entry.isDirectory ? "" : el("button", { class: "ghost icon-button sm", type: "button", title: "Abrir con la aplicación predeterminada", onclick: () => run(() => post("open-default", { path: entry.path })) }, "↗"),
        el("button", { class: "ghost icon-button sm", type: "button", title: "Renombrar", onclick: rename }, "✎"),
        confirmButton("🗑", () => run(() => post("delete", { path: entry.path })), "ghost icon-button sm"));
      return row;
    });
    root.replaceChildren(el("p", { class: "muted" }, hint), crumbs, toolbar, addForm,
      rows.length ? el("div", { class: "stack" }, rows) : el("p", { class: "muted" }, "Carpeta vacía."));
  }

  function renderEditor() {
    const text = el("textarea", { class: "mono file-editor", rows: "20", spellcheck: "false" });
    text.value = editor.content;
    const save = el("button", { class: "primary", type: "button" }, "Guardar");
    save.addEventListener("click", () => guarded(async () => { await post("save", { path: editor.path, content: text.value }); notify("Archivo guardado."); }));
    const close = el("button", { class: "ghost", type: "button" }, "← Volver a la lista");
    close.addEventListener("click", () => { editor = null; guarded(load); });
    root.replaceChildren(el("div", { class: "row" }, el("strong", { class: "grow mono" }, editor.path), save, close), text);
  }

  await load();
  return root;
}

let devTimer = null;
let folderTimer = null;

// Para agregar un módulo: sumar una entrada acá y su función show*.
const modules = [
  { id: "start", label: "Inicio", home: false, show: () => showStart() },
  { id: "tasks", label: "Tareas", icon: "📋", title: "Tareas", description: "Tareas en curso y finalizadas: importá PROAs desde Jira, abrí su sesión en Copilot App o reabrilas.", show: () => showHome("tasks") },  { id: "dev", label: "Desarrollo", icon: "🛠️", title: "Desarrollo", description: "Subsesiones de desarrollo, carpetas de trabajo y gestión del contexto.", developerOnly: true, show: () => showDev() },
];
let isDeveloper = false;
const visibleModules = () => modules.filter((m) => !m.developerOnly || isDeveloper);

function buildNav() {
  const nav = document.getElementById("main-nav");
  nav.replaceChildren(...visibleModules().map((m) =>
    el("button", { id: `tab-${m.id}`, class: "nav-tab", type: "button", "aria-pressed": "false", onclick: () => guarded(m.show) }, m.label)));
}

async function showStart() {
  setTab("start");
  const cards = visibleModules().filter((m) => m.home !== false).map((m) =>
    el("button", { class: "home-module", type: "button", onclick: () => guarded(m.show) },
      el("span", { class: "home-module-icon", "aria-hidden": "true" }, m.icon),
      el("h3", {}, m.title),
      el("p", {}, m.description)));
  main.replaceChildren(
    hero("Fullstacker", "Elegí un módulo para empezar."),
    el("section", { class: "home-modules" },
      el("div", { class: "home-section-heading" }, el("h2", {}, "Módulos")),
      el("div", { class: "home-grid" }, cards)));
}

function setTab(name) {
  clearTimeout(devTimer);
  clearInterval(folderTimer);
  if (name !== "dev" && workspaceRoot) setWorkspaceLink(workspaceRoot);
  const active = name === "done" ? "tasks" : name;
  for (const m of modules) document.getElementById(`tab-${m.id}`)?.setAttribute("aria-pressed", String(m.id === active));
}

async function openFolder(path) {
  await api("/api/open-folder", { method: "POST", body: { path } });
}

let workspaceRoot = "";
let hasSessionFolder = false;
function setWorkspaceLink(path) {
  const label = document.getElementById("workspace-label");
  label.textContent = path;
  label.classList.add("folder-link");
  label.title = "Abrir en el Explorador";
  label.onclick = () => guarded(() => openFolder(path));
}

async function showDev() {
  setTab("dev");
  const status = await api("/api/dev/status");

  const repoSelect = el("select", {}, status.repos.map((r) => el("option", { value: r.name }, r.name)));
  repoSelect.value = status.repos.find((r) => r.name === "Fullstacker-Canvas")?.name ?? status.repos[0]?.name;

  const purpose = el("input", { type: "text", maxlength: "40", placeholder: "Para qué es (opcional)" });

  const auto = el("input", { type: "checkbox" });
  const everyMessages = el("input", { type: "number", min: "1", max: "100", step: "1", value: "10", style: "width:4.5em", title: "Cantidad de mensajes entre limpiezas" });
  auto.addEventListener("change", () => guarded(async () => {
    await api("/api/dev/autocompact", { method: "POST", body: { enabled: auto.checked, everyMessages: Number(everyMessages.value) } });
    notify(auto.checked ? `Limpieza automática con reinyección activada (cada ${everyMessages.value} mensajes).` : "Limpieza automática desactivada.");
  }));
  everyMessages.addEventListener("change", () => guarded(async () => {
    const r = await api("/api/dev/autocompact", { method: "POST", body: { everyMessages: Number(everyMessages.value) } });
    everyMessages.value = r.everyMessages;
    notify(`La limpieza automática se hará cada ${r.everyMessages} mensajes.`, "ok");
  }));
  const directives = el("textarea", { rows: "5", maxlength: "4000", placeholder: "Una directiva por línea. Se reinyectan tras cada limpieza o compactación del contexto." });
  const saveDirectives = el("button", { class: "secondary", type: "button", onclick: () => guarded(async () => {
    const r = await api("/api/dev/directives", { method: "POST", body: { directives: directives.value } });
    directives.value = r.directives;
    notify("Directivas guardadas: se conservarán en cada limpieza de contexto.", "ok");
  }) }, "Guardar directivas");
  const counter = el("p", { class: "muted" }, "Contador: —");
  const renderCounter = (r) => {
    const every = Number(r.everyMessages);
    const done = Math.min(Number(r.idleMessages) || 0, every);
    counter.textContent = r.autoCompact
      ? `Mensajes desde la última limpieza: ${done} de ${every} · faltan ${Math.max(every - done, 0)} para la limpieza automática.`
      : `Limpieza automática desactivada · mensajes contados: ${done}.`;
  };
  api("/api/dev/folders").then((r) => { auto.checked = r.autoCompact; everyMessages.value = r.everyMessages; directives.value = r.directives ?? ""; renderCounter(r); }).catch(() => {});
  const showCompactModal = () => {
    const close = () => overlay.remove();
    const confirm = el("button", { class: "primary", type: "button", onclick: () => { close(); guarded(async () => {
      notify("Compactando el contexto de esta sesión…");
      await api("/api/dev/compact", { method: "POST", body: {} });
      notify("Contexto compactado.", "ok");
    }); } }, "Compactar");
    const overlay = el("div", { class: "modal-overlay", role: "dialog", "aria-modal": "true" },
      el("div", { class: "modal card stack" },
        el("h3", {}, "¿Compactar el contexto?"),
        el("p", { class: "muted" }, "Se resumirá la conversación de esta sesión: se conservan los últimos pedidos y el diseño general, y se descarta el resto del historial. No se puede deshacer."),
        el("div", { class: "row" }, el("button", { class: "ghost", type: "button", onclick: close }, "Cancelar"), confirm)));
    document.body.append(overlay);
    confirm.focus();
  };
  const compact = el("button", { class: "secondary", type: "button", onclick: showCompactModal }, "Compactar contexto ahora");
  const showResetModal = () => {
    const close = () => overlay.remove();
    const confirm = el("button", { class: "primary", type: "button", onclick: () => { close(); guarded(async () => {
      await api("/api/dev/reset", { method: "POST", body: {} });
      notify("Se pidió al agente armar el resumen; el contexto se limpiará y se reinyectará.", "ok");
    }); } }, "Limpiar y reinyectar");
    const overlay = el("div", { class: "modal-overlay", role: "dialog", "aria-modal": "true" },
      el("div", { class: "modal card stack" },
        el("h3", {}, "¿Limpiar el contexto por completo?"),
        el("p", { class: "muted" }, "El agente arma un resumen evolutivo (últimos 3 pedidos, decisiones y pendientes), se borra todo el contexto de la conversación y se reinyecta ese resumen junto con el diseño general. No se puede deshacer."),
        el("div", { class: "row" }, el("button", { class: "ghost", type: "button", onclick: close }, "Cancelar"), confirm)));
    document.body.append(overlay);
    confirm.focus();
  };
  const reset = el("button", { class: "secondary", type: "button", onclick: showResetModal }, "Limpiar y reinyectar contexto");

  const folders = status.folders;
  const folderLink = (path, text) => el("a", { href: "#", class: "mono folder-link", title: "Abrir en el Explorador", onclick: (e) => { e.preventDefault(); guarded(() => openFolder(path)); } }, text);
  setWorkspaceLink(hasSessionFolder ? workspaceRoot : folders.root);

  const pageSize = 8;
  let allFolders = folders.subfolders;
  let page = 0;
  const filter = el("input", { type: "search", placeholder: "Filtrar subcarpetas…" });
  const folderList = el("div", {});
  const pager = el("div", { class: "row" });
  const renderFolders = () => {
    const term = filter.value.trim().toLowerCase();
    const items = allFolders.filter((f) => f.name.toLowerCase().includes(term));
    const pages = Math.max(1, Math.ceil(items.length / pageSize));
    page = Math.min(page, pages - 1);
    const slice = items.slice(page * pageSize, (page + 1) * pageSize);
    folderList.replaceChildren(slice.length
      ? el("ul", {}, slice.map((f) => el("li", {}, folderLink(f.path, f.name))))
      : el("p", { class: "muted" }, allFolders.length ? "Ninguna subcarpeta coincide con el filtro." : "Todavía no hay subsesiones: cada una crea su subcarpeta acá."));
    pager.replaceChildren(
      el("button", { class: "secondary sm", type: "button", disabled: page === 0, onclick: () => { page--; renderFolders(); } }, "Anterior"),
      el("span", { class: "muted" }, `Página ${page + 1} de ${pages} · ${items.length} carpetas`),
      el("button", { class: "secondary sm", type: "button", disabled: page >= pages - 1, onclick: () => { page++; renderFolders(); } }, "Siguiente"));
  };
  filter.addEventListener("input", () => { page = 0; renderFolders(); });
  const reloadFolders = async () => {
    const r = await api("/api/dev/folders");
    allFolders = r.subfolders;
    renderFolders();
    if (document.activeElement !== everyMessages) renderCounter(r);
  };
  renderFolders();
  clearInterval(folderTimer);
  folderTimer = setInterval(() => { reloadFolders().catch(() => {}); }, 4000);

  main.replaceChildren(
    hero("Desarrollo", "Subsesiones de desarrollo, carpetas de trabajo y gestión del contexto de esta sesión."),
    el("div", { class: "card stack" },
      el("h3", {}, "Nueva subsesión de desarrollo"),
      el("div", { class: "toolbar" },
        el("div", { class: "toolbar-actions" }, repoSelect, purpose),
        el("div", { class: "toolbar-actions" },
          el("button", { class: "primary", type: "button", onclick: () => guarded(async () => {
            await api("/api/dev/launch-session", { method: "POST", body: { repo: repoSelect.value, purpose: purpose.value } });
            notify("Pedido enviado a esta sesión: el agente va a crear la subsesión hija.");
          }) }, "Crear subsesión"),
          el("button", { class: "ghost", type: "button", onclick: () => guarded(showDev) }, "Actualizar")))),
    el("div", { class: "card stack" },
      el("h3", {}, "Carpetas de trabajo"),
      el("p", {}, "General: ", folderLink(folders.root, folders.root)),
      filter, folderList, pager),
    el("div", { class: "card stack" },
      el("h3", {}, "Gestión de contexto"),
      el("label", {}, auto, " Limpiar y reinyectar automáticamente cada ", everyMessages, " mensajes (resumen evolutivo + diseño general)"),
      counter,
      el("div", { class: "row" }, reset, compact),
      el("label", { class: "field" }, "Directivas permanentes (se reinyectan en cada limpieza o compactación)", directives),
      el("div", { class: "row" }, saveDirectives)));
}

document.getElementById("brand-home").addEventListener("click", () => guarded(showStart));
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

function formatCount(value) {
  return Number(value).toLocaleString("es-AR", { maximumFractionDigits: 0 });
}

async function refreshQuota(force = false) {
  const button = document.getElementById("ai-usage-nav");
  const value = document.getElementById("ai-usage-nav-value");
  const label = document.getElementById("ai-usage-nav-label");
  const progress = document.getElementById("ai-usage-nav-progress");
  let result = null;
  let error = "";
  try {
    result = await api(force ? "/api/copilot-quota?forceRefresh=true" : "/api/copilot-quota");
  } catch (e) {
    error = e.message;
  }
  const metric = result?.quota?.mainQuota;
  const available = Boolean(metric?.available);
  button.classList.toggle("nav-usage-available", available);
  value.textContent = available
    ? metric.unlimited ? "Uso ilimitado" : `${formatCount(metric.used)} / ${formatCount(metric.entitlement)} · ${metric.percentage.toLocaleString("es-AR", { maximumFractionDigits: 1 })}%`
    : "Cuota no disponible";
  label.textContent = result?.account || "Cuenta";
  progress.style.width = available && !metric.unlimited ? `${metric.percentage}%` : "0%";
  button.title = available
    ? `${result.account} · ${result.quota.plan} · ${metric.unlimited ? "uso ilimitado" : `${formatCount(metric.used)} usados, ${formatCount(metric.remaining)} disponibles de ${formatCount(metric.entitlement)}`}. Clic para actualizar.`
    : `Cuota de GitHub Copilot: ${error || "no disponible"}`;
}

document.getElementById("ai-usage-nav").addEventListener("click", () => refreshQuota(true));
refreshQuota();
setInterval(() => refreshQuota(), 5 * 60 * 1000);

guarded(async () => {
  const info = await api("/api/workspace");
  workspaceRoot = info.sessionFolder || info.rootPath;
  hasSessionFolder = Boolean(info.sessionFolder);
  setWorkspaceLink(workspaceRoot);
  isDeveloper = Boolean(info.isDeveloper);
  buildNav();
  if (lockedTask) return showTask(lockedTask);
  if (isDeveloper) return showDev();
  await showStart();
});
