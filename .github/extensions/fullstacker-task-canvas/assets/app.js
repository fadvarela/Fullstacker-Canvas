const params = new URLSearchParams(location.search);
const token = params.get("token") ?? "";
const main = document.getElementById("main");
const banner = document.getElementById("banner");
const state = { profiles: [], profileId: null };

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
  state.profiles = await api("/api/profiles");
  if (!state.profiles.some((p) => p.profileId === state.profileId)) state.profileId = state.profiles[0]?.profileId ?? null;

  const tabs = el("div", { class: "profile-tabs" }, state.profiles.map((profile) =>
    el("button", {
      type: "button",
      "aria-pressed": String(profile.profileId === state.profileId),
      onclick: () => { state.profileId = profile.profileId; guarded(showHome); },
    }, profile.displayName)));
  tabs.append(el("button", { type: "button", class: "secondary", onclick: () => guarded(createProfile) }, "+ Perfil"));

  const content = [
    hero("Tareas de trabajo", "Creá una tarea, se genera su carpeta en el Workspace y abrila en Copilot App con un clic."),
    el("div", { class: "stack" }, tabs),
  ];

  if (state.profileId) {
    const tasks = await api(`/api/tasks?profileId=${state.profileId}`);
    content.push(el("div", { class: "row" },
      el("h2", {}, "Tareas"),
      el("button", { type: "button", class: "primary", onclick: () => guarded(createTask) }, "+ Nueva tarea")));
    content.push(el("div", { class: "stack" }, tasks.length
      ? tasks.map(taskRow)
      : el("div", { class: "card empty" }, "Todavía no hay tareas en este perfil.")));
  } else {
    content.push(el("div", { class: "card empty" }, "Creá un perfil para empezar."));
  }

  main.replaceChildren(...content);
}

function taskRow(task) {
  return el("div", { class: "card task-row" },
    el("div", { class: "task-row-content" },
      el("div", { class: "task-row-heading" },
        el("button", { class: "task-title-button", type: "button", onclick: () => guarded(() => showTask(task.taskId)) }, task.title)),
      el("div", { class: "task-row-meta" }, el("span", {}, task.status), el("span", {}, formatDate(task.createdAtUtc)))));
}

function formDialog(title, fields, submitLabel) {
  return new Promise((resolve) => {
    const form = el("form", { method: "dialog" }, el("h2", {}, title),
      fields.map((f) => el("label", { class: "field" }, f.label,
        f.multiline ? el("textarea", { name: f.name, maxlength: f.max }) : el("input", { name: f.name, type: "text", maxlength: f.max, required: f.required }))),
      el("div", { class: "row" },
        el("button", { class: "primary", type: "submit" }, submitLabel),
        el("button", { class: "secondary", type: "button", value: "cancel" }, "Cancelar")));
    const dialog = el("dialog", {}, form);
    form.querySelector("[value=cancel]").addEventListener("click", () => dialog.close("cancel"));
    dialog.addEventListener("close", () => {
      const values = Object.fromEntries(new FormData(form));
      dialog.remove();
      resolve(dialog.returnValue === "cancel" ? null : values);
    });
    document.body.append(dialog);
    dialog.showModal();
  });
}

async function createProfile() {
  const values = await formDialog("Nuevo perfil", [{ name: "displayName", label: "Nombre", max: 80, required: true }], "Crear");
  if (!values) return;
  const profile = await api("/api/profiles", { method: "POST", body: { displayName: values.displayName } });
  state.profileId = profile.profileId;
  await showHome();
}

async function createTask() {
  const values = await formDialog("Nueva tarea", [
    { name: "title", label: "Título", max: 120, required: true },
    { name: "description", label: "Descripción", max: 4000, multiline: true },
  ], "Crear");
  if (!values) return;
  const result = await api("/api/tasks", {
    method: "POST",
    body: { requestId: crypto.randomUUID(), profileId: state.profileId, title: values.title, description: values.description },
  });
  await showTask(result.task.taskId);
}

async function showTask(taskId) {
  const [task, sessions] = await Promise.all([
    api(`/api/tasks/${taskId}?profileId=${state.profileId}`),
    api(`/api/tasks/${taskId}/sessions?profileId=${state.profileId}`),
  ]);

  const fab = el("button", { class: "primary fab", type: "button" }, "🚀 Abrir en Copilot App");
  fab.addEventListener("click", () => guarded(async () => {
    fab.disabled = true;
    fab.textContent = "Creando sesión…";
    try {
      const launched = await api(`/api/tasks/${taskId}/launch`, { method: "POST", body: { profileId: state.profileId } });
      notify(`Sesión "${launched.session.name}" abierta en Copilot App.`);
    } finally {
      await showTask(taskId).catch(() => {});
    }
  }));

  main.replaceChildren(
    el("button", { class: "secondary", type: "button", onclick: () => guarded(showHome) }, "← Volver"),
    el("div", { class: "stack" },
      el("div", { class: "card" },
        el("h2", { class: "task-detail-title" }, task.title),
        el("div", { class: "task-row-meta" }, el("span", {}, task.status), el("span", {}, formatDate(task.createdAtUtc))),
        el("p", { class: "task-detail-description" }, task.description || "Sin descripción.")),
      el("div", { class: "card" }, el("h3", {}, "Sesiones de Copilot"),
        sessions.length
          ? sessions.map((s) => el("div", { class: "task-row-meta" }, el("span", {}, s.name), el("span", { class: "mono" }, s.sessionId), el("span", {}, formatDate(s.createdAtUtc))))
          : el("p", { class: "muted" }, "Aún no se abrió ninguna sesión."))),
    fab);
}

document.getElementById("brand-home").addEventListener("click", () => guarded(showHome));
guarded(async () => {
  const info = await api("/api/workspace");
  document.getElementById("workspace-label").textContent = info.rootPath;
  await showHome();
});
