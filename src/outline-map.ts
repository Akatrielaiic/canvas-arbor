// Maps as Markdown lists: copying one out, pasting one in. The text itself is in outline.ts.

import { Notice } from "obsidian";
import type { Canvas, CanvasNode } from "./canvas";
import { moveBy, unionBox } from "./geometry";
import { t } from "./i18n";
import type CanvasArbor from "./main";
import { type OutlineItem, formatOutline, parseOutline } from "./outline";
import { type Dir, SIDE_PAIR, buildTree, forgetBranches, hooks, outgoing, rootOf, structureOf } from "./tree";
import { randomId } from "./zone-engine";

/** What "Copy map as Markdown list" starts from: the selected node, or every map on the canvas. */
export function outlineTops(plugin: CanvasArbor, canvas: Canvas): CanvasNode[] {
	const node = plugin.selectedNode(canvas);
	return node ? [node] : plugin.roots(canvas);
}

function outlineText(plugin: CanvasArbor, node: CanvasNode, canvasPath: string): string {
	const d = node.getData();
	if (d.type === "text") return (node.text ?? d.text ?? "").trim();
	if (node.file) return `[[${plugin.app.metadataCache.fileToLinktext(node.file, canvasPath)}]]`;
	return (d.url ?? d.file ?? d.label ?? "").trim();
}

export async function copyOutline(plugin: CanvasArbor, canvas: Canvas) {
	const s = t();
	const path = plugin.viewOf(canvas)?.file?.path ?? "";
	plugin.syncFolds(canvas);
	// Collapsed branches are part of the map: everything is listed.
	const items = outlineTops(plugin, canvas).map((top) => {
		const tree = buildTree(top, true);
		const root = rootOf(top);
		if (structureOf(root, root === top ? tree : buildTree(root)) === "down") for (const kids of tree.values()) kids.sort((a, b) => a.x - b.x || a.y - b.y);
		const item = (n: CanvasNode): OutlineItem => ({ text: outlineText(plugin, n, path), children: (tree.get(n) ?? []).map(item) });
		return item(top);
	});
	try {
		await navigator.clipboard.writeText(formatOutline(items));
		new Notice(s.outlineCopied);
	} catch (e) {
		console.error("[canvas-arbor]", e);
		new Notice(s.clipboardFailed);
	}
}

/** The list on the clipboard becomes branches of the selected node, or new maps in the middle of the view. */
export async function pasteOutline(plugin: CanvasArbor, canvas: Canvas) {
	const s = t();
	let text: string;
	try {
		text = await navigator.clipboard.readText();
	} catch (e) {
		console.error("[canvas-arbor]", e);
		new Notice(s.clipboardFailed);
		return;
	}
	const items = parseOutline(text);
	if (!items.length) {
		new Notice(s.outlineEmpty);
		return;
	}
	const parent = plugin.singleSelected(canvas);
	if (parent?.isEditing) parent.blur();
	if (parent && hooks.collapsed(parent)) plugin.expand(parent);

	const { hGap, vGap, autoSize, inheritColor } = plugin.settings;
	const edges: unknown[] = [];
	const made: CanvasNode[] = [];
	// Siblings are ordered by where they sit, so every new node starts a little further along than the one before.
	let seq = 0;
	const make = (item: OutlineItem, from: CanvasNode | null, dir: Dir, start: { x: number; y: number }): CanvasNode => {
		const size = (autoSize && plugin.sizes.measure(canvas, item.text)) || { ...canvas.config.defaultTextNodeDimensions };
		seq++;
		let pos = { x: start.x, y: start.y + seq };
		if (from) {
			if (dir === "down") pos = { x: start.x + seq, y: from.y + from.height + hGap };
			else pos = { x: dir === "left" ? from.x - hGap - size.width : from.x + from.width + hGap, y: start.y + seq };
		}
		const node = canvas.createTextNode({ pos, size, text: item.text, focus: false, save: false });
		made.push(node);
		if (from) {
			const [fromSide, toSide] = SIDE_PAIR[dir];
			edges.push({ id: randomId(), fromNode: from.id, fromSide, toNode: node.id, toSide });
			if (inheritColor) plugin.paint(node, from.color);
		}
		for (const child of item.children) make(child, node, dir, pos);
		return node;
	};

	let tops: CanvasNode[];
	if (parent) {
		const dir = plugin.growDir(parent);
		// After the branches the node already has.
		const kids = outgoing(parent);
		const start = { x: Math.max(parent.x, ...kids.map((k) => k.x)), y: Math.max(parent.y, ...kids.map((k) => k.y)) };
		tops = items.map((item) => make(item, parent, dir, start));
	} else {
		const mid = canvas.posCenter?.() ?? { x: canvas.x ?? 0, y: canvas.y ?? 0 };
		tops = items.map((item) => make(item, null, "right", mid));
	}
	if (edges.length) canvas.importData({ nodes: [], edges });
	forgetBranches(canvas);

	if (parent) {
		plugin.layout(rootOf(parent));
	} else {
		// One map per top-level item, stacked from the middle of the view down.
		let top = tops[0].y;
		for (const root of tops) {
			const members = [...plugin.layout(root).keys()];
			const box = unionBox(members);
			const dy = top - box.minY;
			if (dy) members.forEach((n) => moveBy(n, 0, dy));
			top += box.maxY - box.minY + vGap * 3;
		}
	}
	canvas.requestSave();
	window.setTimeout(() => {
		canvas.selectOnly(parent ?? tops[0]);
		canvas.zoomToBbox(unionBox(parent ? [parent, ...made] : made));
		canvas.wrapperEl.focus();
	}, 0);
}
