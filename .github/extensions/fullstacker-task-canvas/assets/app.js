const params = new URLSearchParams(location.search);
const token = params.get("token") ?? "";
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

async function showHome() {
  const input = el("input", {
    name: "reference",
    type: "text",
    maxlength: "500",
    required: true,
    placeholder: "PROA-318659 o https://signe.atlassian.net/browse/PROA-318659",
  });
  const submit = el("button", { class: "primary", type: "submit" }, "Crear");
  const form = el("form", { class: "card stack" },
    el("label", { class: "field" }, "Código o link de la PROA", input),
    el("div", { class: "row" }, submit));
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    guarded(async () => {
      submit.disabled = true;
      submit.textContent = "Creando…";
      try {
        const result = await api("/api/proa-tasks", { method: "POST", body: { reference: input.value } });
        await showHome();
        notify(result.sessionError
          ? `Tarea ${result.task.code} creada, pero la sesión falló: ${result.sessionError}`
          : result.alreadyExists
            ? `La tarea ${result.task.code} ya existía; no se modificó.`
            : `Tarea ${result.task.code} creada y sesión abierta en Copilot App.`,
        result.sessionError ? "error" : "ok");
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
    el("h2", {}, "Tareas"),
    el("div", { class: "stack" }, tasks.length
      ? tasks.map(taskRow)
      : el("div", { class: "card empty" }, "Todavía no hay tareas en el Workspace.")));
}

function taskRow(task) {
  return el("div", { class: "card task-row" },
    el("div", { class: "task-row-content" },
      el("div", { class: "task-row-heading" },
        el("button", { class: "task-title-button", type: "button", onclick: () => guarded(() => showTask(task.code)) }, `${task.code} — ${task.title}`)),
      el("div", { class: "task-row-meta" }, el("span", {}, task.jiraStatus ?? ""), el("span", {}, formatDate(task.createdAtUtc)))));
}

async function showTask(code) {
  const { task, sessions } = await api(`/api/proa-tasks/${encodeURIComponent(code)}`);
  main.replaceChildren(
    el("button", { class: "secondary", type: "button", onclick: () => guarded(showHome) }, "← Volver"),
    el("div", { class: "stack" },
      el("div", { class: "card" },
        el("h2", { class: "task-detail-title" }, `${task.code} — ${task.title}`),
        el("div", { class: "task-row-meta" },
          el("span", {}, task.jiraStatus ?? ""), el("span", {}, task.issueType ?? ""), el("span", {}, formatDate(task.createdAtUtc))),
        el("p", { class: "task-detail-description" }, task.description || "Sin descripción."),
        el("p", { class: "muted mono" }, task.folderPath)),
      el("div", { class: "card" }, el("h3", {}, "Sesiones de Copilot"),
        sessions.length
          ? sessions.map((s) => el("div", { class: "task-row-meta" }, el("span", {}, s.name), el("span", { class: "mono" }, s.sessionId), el("span", {}, formatDate(s.createdAtUtc))))
          : el("p", { class: "muted" }, "Aún no se abrió ninguna sesión."))));
}

document.getElementById("brand-home").addEventListener("click", () => guarded(showHome));
guarded(async () => {
  const info = await api("/api/workspace");
  document.getElementById("workspace-label").textContent = info.rootPath;
  await showHome();
});
