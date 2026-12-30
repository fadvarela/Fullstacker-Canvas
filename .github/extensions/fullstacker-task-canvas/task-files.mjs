import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

const areas = { scripts: "Scripts", resources: "Recursos" };
const maximumTextBytes = 1024 * 1024;
const invalidName = /[<>:"/\\|?*\u0000-\u001f]/;
const noteCategories = ["General", "Análisis", "Desarrollo", "Base de datos", "Pruebas", "Despliegue", "Pendiente"];

export class FileError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

function areaRoot(folder, area) {
    if (!folder || !areas[area]) throw new FileError(400, "Área inválida.");
    const root = join(folder, areas[area]);
    mkdirSync(root, { recursive: true });
    return root;
}

function safeName(name) {
    const value = String(name ?? "").trim();
    if (!value || value === "." || value === ".." || value.length > 150 || invalidName.test(value) || value.endsWith(".")) {
        throw new FileError(400, "Nombre inválido.");
    }
    return value;
}

function resolveInside(root, path, allowRoot = true) {
    const rootPath = resolve(root);
    const target = resolve(rootPath, String(path ?? ""));
    if (target !== rootPath && !target.startsWith(rootPath + sep)) throw new FileError(400, "Ruta fuera del área de la tarea.");
    if (!allowRoot && target === rootPath) throw new FileError(400, "Ruta inválida.");
    let current = rootPath;
    for (const part of relative(rootPath, target).split(sep).filter(Boolean)) {
        current = join(current, part);
        if (existsSync(current) && lstatSync(current).isSymbolicLink()) throw new FileError(400, "No se permiten enlaces simbólicos.");
    }
    return target;
}

const toRelative = (root, path) => relative(root, path).split(sep).join("/");

export function listFiles(folder, area, path) {
    const root = areaRoot(folder, area);
    const directory = resolveInside(root, path);
    if (!existsSync(directory) || !lstatSync(directory).isDirectory()) throw new FileError(404, "Carpeta no encontrada.");
    const entries = readdirSync(directory, { withFileTypes: true })
        .filter((entry) => !entry.isSymbolicLink())
        .map((entry) => {
            const full = join(directory, entry.name);
            const stats = lstatSync(full);
            return {
                name: entry.name,
                path: toRelative(root, full),
                isDirectory: entry.isDirectory(),
                size: entry.isDirectory() ? 0 : stats.size,
                modifiedAtUtc: stats.mtime.toISOString(),
            };
        })
        .sort((a, b) => Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name, "es"));
    return { area, folder: areas[area], path: toRelative(root, directory), entries };
}

export function readFileText(folder, area, path) {
    const root = areaRoot(folder, area);
    const file = resolveInside(root, path, false);
    if (!existsSync(file) || !lstatSync(file).isFile()) throw new FileError(404, "Archivo no encontrado.");
    const bytes = readFileSync(file);
    if (bytes.length > maximumTextBytes) throw new FileError(413, "El archivo supera 1 MB; abrilo con una aplicación externa.");
    if (bytes.includes(0)) throw new FileError(415, "El archivo es binario; abrilo con una aplicación externa.");
    let text = bytes.toString("utf8");
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    return { path: toRelative(root, file), content: text };
}

export function writeFileText(folder, area, path, content, create) {
    const root = areaRoot(folder, area);
    const file = resolveInside(root, path, false);
    safeName(file.split(sep).pop());
    if (create && existsSync(file)) throw new FileError(409, "Ya existe un archivo con ese nombre.");
    if (!create && !existsSync(file)) throw new FileError(404, "Archivo no encontrado.");
    const text = String(content ?? "");
    if (Buffer.byteLength(text) > maximumTextBytes) throw new FileError(413, "El contenido supera 1 MB.");
    const bom = area === "scripts" && file.toLowerCase().endsWith(".sql") ? "\ufeff" : "";
    writeFileSync(file, bom + text, "utf8");
    return { path: toRelative(root, file) };
}

export function makeFolder(folder, area, parent, name) {
    const root = areaRoot(folder, area);
    const target = resolveInside(root, join(String(parent ?? ""), safeName(name)), false);
    if (existsSync(target)) throw new FileError(409, "Ya existe un elemento con ese nombre.");
    mkdirSync(target);
    return { path: toRelative(root, target) };
}

export function renameEntry(folder, area, path, newName) {
    const root = areaRoot(folder, area);
    const source = resolveInside(root, path, false);
    if (!existsSync(source)) throw new FileError(404, "Elemento no encontrado.");
    const target = resolveInside(root, join(source, "..", safeName(newName)), false);
    if (existsSync(target)) throw new FileError(409, "Ya existe un elemento con ese nombre.");
    renameSync(source, target);
    return { path: toRelative(root, target) };
}

export function deleteEntry(folder, area, path) {
    const root = areaRoot(folder, area);
    const target = resolveInside(root, path, false);
    if (!existsSync(target)) throw new FileError(404, "Elemento no encontrado.");
    rmSync(target, { recursive: true, force: true });
    return { deleted: true };
}

export function openEntry(folder, area, path) {
    const root = areaRoot(folder, area);
    const target = resolveInside(root, path);
    if (!existsSync(target)) throw new FileError(404, "Elemento no encontrado.");
    const directory = lstatSync(target).isDirectory();
    const args = directory || path === "" ? [target] : ["/select,", target];
    spawn("explorer.exe", args, { windowsHide: false, stdio: "ignore", detached: true }).unref();
    return { opened: true };
}

export function openEntryDefault(folder, area, path) {
    const root = areaRoot(folder, area);
    const target = resolveInside(root, path, false);
    if (!existsSync(target)) throw new FileError(404, "Elemento no encontrado.");
    spawn("cmd.exe", ["/c", "start", "", target], { windowsHide: true, stdio: "ignore", detached: true }).unref();
    return { opened: true };
}

const notesFile = (folder) => join(folder, "notas.json");

function loadNotes(folder) {
    try {
        const parsed = JSON.parse(readFileSync(notesFile(folder), "utf8"));
        return Array.isArray(parsed.items) ? parsed.items : [];
    } catch {
        return [];
    }
}

const saveNotes = (folder, items) => writeFileSync(notesFile(folder), JSON.stringify({ version: 1, items }, null, 2), "utf8");

export function listNotes(folder) {
    return { categories: noteCategories, items: loadNotes(folder) };
}

export function changeNotes(folder, body) {
    const items = loadNotes(folder);
    const clean = (value, max) => String(value ?? "").trim().slice(0, max);
    const action = body?.action;
    if (action === "add") {
        const type = body.type === "task" ? "task" : "note";
        const title = clean(body.title, 200);
        const content = clean(body.content, 20000);
        if (type === "task" && !title) throw new FileError(400, "Las subtareas requieren un título.");
        if (!content && !title) throw new FileError(400, "El contenido es requerido.");
        items.push({
            id: randomUUID(), type, title, content,
            category: noteCategories.includes(body.category) ? body.category : "General",
            isImportant: body.isImportant === true, completed: false, createdAtUtc: new Date().toISOString(),
        });
    } else {
        const item = items.find((candidate) => candidate.id === body?.id);
        if (!item) throw new FileError(404, "Elemento no encontrado.");
        if (action === "delete") {
            items.splice(items.indexOf(item), 1);
        } else if (action === "update") {
            if (body.title !== undefined) item.title = clean(body.title, 200);
            if (body.content !== undefined) item.content = clean(body.content, 20000);
            if (noteCategories.includes(body.category)) item.category = body.category;
            if (typeof body.isImportant === "boolean") item.isImportant = body.isImportant;
            if (typeof body.completed === "boolean") item.completed = body.completed;
            if (item.type === "task" && !item.title) throw new FileError(400, "Las subtareas requieren un título.");
        } else {
            throw new FileError(400, "Acción inválida.");
        }
    }
    saveNotes(folder, items);
    return { categories: noteCategories, items };
}
