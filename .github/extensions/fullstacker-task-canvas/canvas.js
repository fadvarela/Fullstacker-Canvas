const profileSelect = document.querySelector("#profile-id");
const profileForm = document.querySelector("#profile-form");
const taskForm = document.querySelector("#task-form");
const statusMessage = document.querySelector("#status");
const resultOutput = document.querySelector("#result");
const taskButton = document.querySelector("#submit-task");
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
    profileSelect.replaceChildren();

    for (const profile of profiles) {
        const option = document.createElement("option");
        option.value = profile.profileId;
        option.textContent = profile.displayName;
        profileSelect.append(option);
    }

    if (selectedId) {
        profileSelect.value = selectedId;
    }

    taskButton.disabled = profiles.length === 0;
    if (profiles.length === 0) {
        showStatus("Creá un perfil para habilitar la creación de tareas.");
    } else {
        showStatus(`${profiles.length} perfil(es) disponible(s).`);
    }
}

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
