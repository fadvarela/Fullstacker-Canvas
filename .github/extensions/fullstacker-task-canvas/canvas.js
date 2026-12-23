const profileSelect = document.querySelector("#profile-id");
const profileForm = document.querySelector("#profile-form");
const taskForm = document.querySelector("#task-form");
const statusMessage = document.querySelector("#status");
const resultOutput = document.querySelector("#result");
const taskList = document.querySelector("#task-list");
const taskDetail = document.querySelector("#task-detail");
const taskButton = document.querySelector("#submit-task");
const refreshTasksButton = document.querySelector("#refresh-tasks");
let pendingTaskRequest = null;

function showStatus(message, isError = false) {
    statusMessage.textContent = message;
    statusMessage.setAttribute("role", isError ? "alert" : "status");
}

async function requestJson(path, options) {
    const response = await fetch(path, {
        cache: "no-store",
        ...options,
        headers: {
            ...(options?.headers ?? {}),
            ...(options?.body ? { "Content-Type": "application/json" } : {}),
        },
    });
    const value = await response.json();
    if (!response.ok) {
        throw new Error(value.error ?? `Request failed (${response.status}).`);
    }
    return value;
}

async function refreshProfiles(selectedId) {
    const profiles = await requestJson("/api/profiles");
    const previousSelection = selectedId ?? profileSelect.value;
    profileSelect.replaceChildren();

    for (const profile of profiles) {
        const option = document.createElement("option");
        option.value = profile.profileId;
        option.textContent = profile.displayName;
        profileSelect.append(option);
    }

    if (profiles.some((profile) => profile.profileId === previousSelection)) {
        profileSelect.value = previousSelection;
    } else if (profiles.length > 0) {
        profileSelect.selectedIndex = 0;
    }

    taskButton.disabled = profiles.length === 0;
    if (profiles.length === 0) {
        showStatus("Creá un perfil para habilitar la creación de tareas.");
    } else {
        showStatus(`${profiles.length} perfil(es) disponible(s).`);
    }

    await refreshTasks();
}

async function showTaskDetail(taskId) {
    const profileId = profileSelect.value;
    const task = await requestJson(
        `/api/tasks/${encodeURIComponent(taskId)}?profileId=${encodeURIComponent(profileId)}`,
    );
    taskDetail.textContent = JSON.stringify(task, null, 2);
}

async function refreshTasks() {
    const profileId = profileSelect.value;
    taskList.replaceChildren();
    taskDetail.textContent = "";

    if (!profileId) {
        return;
    }

    const tasks = await requestJson(`/api/tasks?profileId=${encodeURIComponent(profileId)}`);
    for (const task of tasks) {
        const item = document.createElement("li");
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = `${task.title} — ${task.status}`;
        button.addEventListener("click", async () => {
            try {
                await showTaskDetail(task.taskId);
            } catch (error) {
                showStatus(error.message, true);
            }
        });
        item.append(button);
        taskList.append(item);
    }

    showStatus(`${tasks.length} tarea(s) en este perfil.`);
}

profileSelect.addEventListener("change", () => {
    refreshTasks().catch((error) => showStatus(error.message, true));
});

refreshTasksButton.addEventListener("click", () => {
    refreshTasks().catch((error) => showStatus(error.message, true));
});

profileForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = profileForm.querySelector("button");
    button.disabled = true;
    resultOutput.textContent = "";

    try {
        const profile = await requestJson("/api/profiles", {
            method: "POST",
            body: JSON.stringify({ displayName: profileForm.elements.displayName.value }),
        });
        await refreshProfiles(profile.profileId);
        profileForm.reset();
        showStatus(`Perfil creado: ${profile.displayName}`);
        resultOutput.textContent = JSON.stringify(profile, null, 2);
    } catch (error) {
        showStatus(error.message, true);
    } finally {
        button.disabled = false;
    }
});

taskForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    taskButton.disabled = true;
    resultOutput.textContent = "";

    try {
        const payload = {
            profileId: profileSelect.value,
            title: taskForm.elements.title.value,
            description: taskForm.elements.description.value,
        };
        if (!pendingTaskRequest || JSON.stringify(pendingTaskRequest.payload) !== JSON.stringify(payload)) {
            pendingTaskRequest = { requestId: crypto.randomUUID(), payload };
        }

        const result = await requestJson("/api/tasks", {
            method: "POST",
            body: JSON.stringify({ requestId: pendingTaskRequest.requestId, ...pendingTaskRequest.payload }),
        });
        pendingTaskRequest = null;
        await refreshTasks();
        taskForm.reset();
        showStatus(result.alreadyExists ? "La solicitud ya había sido procesada." : "Tarea guardada en el Workspace.");
        resultOutput.textContent = JSON.stringify(result, null, 2);
    } catch (error) {
        showStatus(error.message, true);
    } finally {
        taskButton.disabled = false;
    }
});

refreshProfiles().catch((error) => showStatus(error.message, true));
