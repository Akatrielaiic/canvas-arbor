// Images on a canvas: renaming pasted attachments, copying an image node.

import { type App, Notice, type TFile, normalizePath } from "obsidian";
import type { Canvas } from "./canvas";
import { t } from "./i18n";
import { applyReplacements, mentions, replacements } from "./text";

/** Gives a file just pasted into the canvas the canvas's name, if a node uses it within a few seconds. */
export async function renameIfUsedBy(app: App, file: TFile, canvas: Canvas, canvasFile: TFile) {
	const sleep = (ms: number) => new Promise((r) => window.setTimeout(r, ms));
	const originalPath = file.path;
	const oldName = file.name;
	const usedByCanvas = () => {
		for (const n of canvas.nodes.values()) if (n.file === file || (typeof n.text === "string" && mentions(n.text, oldName))) return true;
		return false;
	};

	// Only touch files this canvas adopts within a few seconds; anything else (sync, other plugins) is left alone.
	let deadline = Date.now() + 5000;
	while (!usedByCanvas()) {
		if (Date.now() >= deadline) return;
		await sleep(100);
	}
	if (file.path !== originalPath || app.vault.getAbstractFileByPath(originalPath) !== file) return; // someone else moved it

	const target = uniquePath(app, file, canvasFile.basename);
	const s = t();
	try {
		await app.fileManager.renameFile(file, target);
	} catch (e) {
		console.error("[canvas-arbor]", e);
		new Notice(`${s.renameFailed}: ${file.name}`);
		return;
	}
	deadline = Date.now() + 5000;
	while (app.vault.getAbstractFileByPath(target) !== file) {
		if (Date.now() >= deadline) {
			new Notice(`${s.renameFailed}: ${file.name}`);
			return;
		}
		await sleep(25);
	}
	// File nodes hold the TFile, so their saved path is already right, but their label and image
	// still show the old name: the node only reloads when handed a different file. Force it.
	// Links inside text nodes are not updated by Obsidian at all, so rewrite them here —
	// through the editor if the node is open.
	for (const n of canvas.nodes.values()) {
		if (n.file === file) {
			n.setFile?.(file, n.subpath ?? "", true);
			n.unloadChild?.();
			canvas.markDirty(n);
			continue;
		}
		if (typeof n.text !== "string" || !mentions(n.text, oldName)) continue;
		const cm = n.isEditing ? n.child?.editor?.cm : undefined;
		if (cm) {
			const doc = cm.state.doc.toString();
			const changes = replacements(doc, oldName, file.name);
			if (changes.length) cm.dispatch({ changes });
		} else if (n.setText) {
			n.setText(applyReplacements(n.text, replacements(n.text, oldName, file.name)));
		}
	}
	canvas.requestFrame();
	canvas.requestSave();
	new Notice(`${s.renamed} ${file.name}`);
}

/**
 * "<stem>.ext", then "<stem>-1.ext"… — a name no other file in the vault has, so a short link to it is never
 * ambiguous. Asked of Obsidian's own link resolution (which finds a file by name anywhere), not by listing files.
 */
function uniquePath(app: App, file: TFile, stem: string): string {
	const folder = file.parent && !file.parent.isRoot() ? file.parent.path + "/" : "";
	for (let i = 0; ; i++) {
		const name = `${stem}${i ? `-${i}` : ""}.${file.extension}`;
		const path = normalizePath(folder + name);
		const sameName = app.metadataCache.getFirstLinkpathDest(name, "");
		if ((!sameName || sameName === file) && !app.vault.getAbstractFileByPath(path)) return path;
	}
}

// ---------- Copying an image node (desktop only) ----------

/**
 * Puts the image on the clipboard as PNG — the one image type the clipboard API takes — so a paste
 * anywhere gets the full-size picture. PNGs go as they are; other formats are decoded and re-encoded.
 */
export async function copyImage(app: App, file: TFile) {
	const s = t();
	try {
		const png = await toPng(app, file);
		await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
		new Notice(s.copied);
	} catch (e) {
		console.error("[canvas-arbor] copy failed", e);
		new Notice(s.copyFailed);
	}
}

/** Decoded from the file's bytes, not the <img> on the page: that one taints a canvas and refuses to export. */
async function toPng(app: App, file: TFile): Promise<Blob> {
	const ext = file.extension.toLowerCase();
	const bytes = await app.vault.readBinary(file);
	if (ext === "png") return new Blob([bytes], { type: "image/png" });
	const type = ext === "svg" ? "image/svg+xml" : ext === "jpg" ? "image/jpeg" : `image/${ext}`;
	let source: ImageBitmap | HTMLImageElement;
	if (type === "image/svg+xml") {
		// createImageBitmap cannot decode SVG; an <img> from a blob URL can.
		const url = URL.createObjectURL(new Blob([bytes], { type }));
		const img = new Image();
		img.src = url;
		await img.decode().finally(() => URL.revokeObjectURL(url));
		source = img;
	} else {
		source = await createImageBitmap(new Blob([bytes], { type }));
	}
	const el = createEl("canvas");
	el.width = source.width;
	el.height = source.height;
	el.getContext("2d")?.drawImage(source, 0, 0);
	if (source instanceof ImageBitmap) source.close();
	const blob = await new Promise<Blob | null>((resolve) => el.toBlob(resolve, "image/png"));
	if (!blob) throw new Error("could not encode PNG");
	return blob;
}
