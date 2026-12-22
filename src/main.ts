import { EventRef, ItemView, KeymapContext, KeymapEventHandler, Menu, Notice, Plugin, TAbstractFile, TFile, debounce, getIcon, normalizePath, setIcon, setTooltip } from "obsidian";
import { Prec } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { around } from "monkey-around";
import type { BBox, Canvas, CanvasEdge, CanvasMenu, CanvasNode, CanvasView, EdgeLabel } from "./canvas";
import { Side, SIDES, bboxOf, center, edgeCurve, inBox, labelSpace, linkReach, moveBy, overlaps, unionBox } from "./geometry";
import { HelpRow, commandKeys, watchCanvasHelp } from "./help";
import { t } from "./i18n";
import { NodeSize, Offset, positions, shapeOf, span } from "./layout";
import { OutlineItem, formatOutline, parseOutline } from "./outline";
import { CanvasSearch, isFindKey, usesCmd } from "./search";
import { DEFAULT_SETTINGS, Fold, SettingTab, Settings } from "./settings";
import { IMAGE_EXTENSIONS, applyReplacements, mentions, plainText, replacements } from "./text";
import { randomId } from "./zone-engine";
import { NodePicker } from "./node-picker";
import * as motion from "./motion";
import * as zones from "./zones";
import {
	AWAY,
	ArrowKey,
	BACK,
	Dir,
	SIDE_PAIR,
	Tree,
	branchEdgeBetween,
	branchEdges,
	buildTree,
	clockwise,
	dirFrom,
	forgetBranches,
	hooks,
	isBranchLook,
	isAbove,
	isGroup,
	isNode,
	neighbour,
	neighbourOfEdge,
	neighbourVia,
	outgoing,
	parentOf,
	readingOrder,
	rootOf,
	sideOf,
	structureOf,
	subtreeBottom,
} from "./tree";

type Action = "child" | "sibling";
interface Size { width: number; height: number }

/** The app's real window (see CLAUDE.md: the global `window` may be another object). Set on load. */
let appWin: Window = window;

/** Steps of a drag, in the console, when `window.arborDebug = true` is typed there. */
const debug = (...args: unknown[]) => {
	if ((appWin as unknown as { arborDebug?: boolean }).arborDebug) console.debug("Canvas Arbor", ...args);
};

/** How long a dragged node must stay over another before letting go makes it a child of that one. */
const DROP_DELAY = 500;

const ARROWS = new Set<string>(["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]);

/** Free space kept on each side of an arrow's label. */
const LABEL_AIR = 56;

/** A key registered in a Scope, as Obsidian keeps it (internal). */
interface ScopeKey { key: string | null; modifiers: string | null; func(evt: KeyboardEvent, ctx: KeymapContext): unknown }

/** A broom sweeping, where Obsidian has it (Lucide's brush-cleaning); a tree on older versions. */
const tidyIcon = () => (getIcon("brush-cleaning") ? "brush-cleaning" : "list-tree");

export default class CanvasArbor extends Plugin {
	settings: Settings = { ...DEFAULT_SETTINGS, folds: {} };
	private restoreMenu: (() => void) | null = null;

	async onload() {
		await this.loadSettings();
		hooks.linkArrows = () => this.settings.linkArrows;
		hooks.hidden = (n) => this.hiddenIds.get(n.canvas)?.has(n.id) ?? false;
		hooks.collapsed = (n) => !!this.foldsFor(n.canvas)?.[n.id];
		const reduced = (this.app.workspace.containerEl.ownerDocument.defaultView ?? window).matchMedia?.("(prefers-reduced-motion: reduce)");
		motion.motionHooks.enabled = (glide) => {
			const canvas = glide as unknown as Canvas;
			return this.settings.animate && !reduced?.matches && !canvas.readonly && !this.pensumOwns(canvas) && canvas.canvasEl.isShown();
		};
		this.glideMoves();
		const s = t();

		this.addCommand({ id: "add-child", name: s.addChild, icon: "arrow-right-from-line", checkCallback: (checking) => this.commandFor("child", checking) });
		this.addCommand({ id: "add-sibling", name: s.addSibling, icon: "arrow-down-from-line", checkCallback: (checking) => this.commandFor("sibling", checking) });
		/** Commands on the one selected node of an editable canvas. */
		const onNode = (able: (node: CanvasNode) => boolean, run: (node: CanvasNode) => void) => (checking: boolean) => {
			const canvas = this.activeCanvas();
			const node = canvas && this.singleSelected(canvas);
			if (!node || !able(node)) return false;
			if (!checking) run(node);
			return true;
		};
		this.addCommand({ id: "select-parent", name: s.selectParent, icon: "arrow-left-from-line", checkCallback: onNode((n) => !!parentOf(n), (n) => this.selectParent(n)) });
		this.addCommand({
			id: "toggle-fold",
			name: s.toggleFold,
			icon: "chevrons-down-up",
			checkCallback: onNode((n) => hooks.collapsed(n) || outgoing(n).length > 0, (n) => this.toggleFold(n)),
		});
		this.addCommand({ id: "indent", name: s.indent, icon: "indent", checkCallback: onNode((n) => this.canIndent(n), (n) => this.indent(n)) });
		this.addCommand({ id: "outdent", name: s.outdent, icon: "outdent", checkCallback: onNode((n) => this.canOutdent(n), (n) => this.outdent(n)) });
		this.addCommand({
			id: "move-under",
			name: s.moveUnder,
			icon: "git-branch",
			checkCallback: (checking) => {
				const canvas = this.activeCanvas();
				const nodes = canvas && !canvas.readonly ? [...canvas.selection].filter((n) => isNode(n) && !isGroup(n)) : [];
				if (!canvas || !nodes.length) return false;
				if (!checking) this.pickParent(canvas, nodes);
				return true;
			},
		});
		this.addCommand({ id: "move-before", name: s.moveBefore, icon: "arrow-up", checkCallback: onNode((n) => !!this.siblingAt(n, -1), (n) => this.reorder(n, -1)) });
		this.addCommand({ id: "move-after", name: s.moveAfter, icon: "arrow-down", checkCallback: onNode((n) => !!this.siblingAt(n, 1), (n) => this.reorder(n, 1)) });
		this.addCommand({
			id: "expand-all",
			name: s.expandAll,
			icon: "chevrons-up-down",
			checkCallback: (checking) => {
				const canvas = this.activeCanvas();
				if (!canvas || canvas.readonly || !Object.keys(this.foldsFor(canvas) ?? {}).length) return false;
				if (!checking) this.expandAll(canvas);
				return true;
			},
		});
		this.addCommand({
			id: "search-canvas",
			name: s.search,
			icon: "search",
			checkCallback: (checking) => {
				const view = this.activeCanvasView();
				if (!view) return false;
				if (!checking) this.openSearch(view);
				return true;
			},
		});
		const onMaps = (fn: (root: CanvasNode) => void) => (checking: boolean) => {
			const canvas = this.activeCanvas();
			if (!canvas || canvas.readonly) return false;
			const node = this.singleSelected(canvas);
			const roots = (node ? [rootOf(node)] : this.roots(canvas)).filter((r) => outgoing(r).length);
			if (!roots.length) return false;
			if (!checking) {
				for (const r of roots) fn(r);
				canvas.requestSave();
			}
			return true;
		};
		this.addCommand({ id: "balance-map", name: s.balance, icon: "git-fork", checkCallback: onMaps((r) => this.balance(r)) });
		this.addCommand({ id: "grow-right", name: s.growRight, icon: "arrow-right-to-line", checkCallback: onMaps((r) => this.restructure(r, "right")) });
		this.addCommand({ id: "grow-down", name: s.growDown, icon: "arrow-down-to-line", checkCallback: onMaps((r) => this.restructure(r, "down")) });
		this.addCommand({
			id: "tidy-layout",
			name: s.relayout,
			icon: tidyIcon(),
			checkCallback: (checking) => {
				const canvas = this.activeCanvas();
				if (!canvas || canvas.readonly) return false;
				if (!checking) this.tidy(canvas);
				return true;
			},
		});
		this.addCommand({
			id: "copy-outline",
			name: s.copyOutline,
			icon: "list",
			checkCallback: (checking) => {
				const canvas = this.activeCanvas();
				if (!canvas || !this.outlineTops(canvas).length) return false;
				if (!checking) void this.copyOutline(canvas);
				return true;
			},
		});
		this.addCommand({
			id: "paste-outline",
			name: s.pasteOutline,
			icon: "list-plus",
			checkCallback: (checking) => {
				const canvas = this.activeCanvas();
				if (!canvas || canvas.readonly) return false;
				if (!checking) void this.pasteOutline(canvas);
				return true;
			},
		});

		this.addCommand({
			id: "new-zone",
			name: s.newZone,
			icon: "square-dashed",
			checkCallback: (checking) => {
				const canvas = this.zoneCanvas();
				if (!canvas) return false;
				if (!checking) void this.newZone(canvas);
				return true;
			},
		});
		this.addCommand({
			id: "move-to-zone",
			name: s.moveToZone,
			icon: "folder-input",
			// No default hotkey: the key is registered on each canvas view's scope (see claimKeys). If
			// the user binds one hotkey to this command and to Canvas Pensum's, Obsidian runs only the
			// first of the two, even where it does not apply: so each hands over to the other.
			checkCallback: (checking) => this.zoneCommand(checking) || (!checking && !!this.pensum()?.zoneCommand?.(false)),
		});
		// Canvas context menus (events Obsidian fires but does not document).
		const menus = this.app.workspace as unknown as {
			on(name: "canvas:node-menu", cb: (menu: Menu, node: CanvasNode) => void): EventRef;
			on(name: "canvas:selection-menu", cb: (menu: Menu, canvas: Canvas) => void): EventRef;
		};
		const addZoneItem = (menu: Menu, canvas: Canvas, ids: string[]) => {
			if (canvas.readonly || !ids.length || this.pensumOwns(canvas)) return;
			menu.addItem((item) => item.setTitle(s.moveToZoneMenu).setIcon("folder-input").onClick(() => this.moveToZone(canvas, ids)));
		};
		this.registerEvent(menus.on("canvas:node-menu", (menu, node) => node?.canvas && !isGroup(node) && addZoneItem(menu, node.canvas, [node.id])));
		this.registerEvent(menus.on("canvas:selection-menu", (menu, canvas) => canvas?.selection && addZoneItem(menu, canvas, this.selectedIds(canvas))));

		// Typing inside a node: the editor lives in an iframe, so its keys never reach window listeners.
		this.registerEditorExtension([
			Prec.highest(EditorView.domEventHandlers({ keydown: (evt, view) => this.onEditorKeydown(evt, view) })),
			EditorView.updateListener.of((update) => {
				if (update.docChanged) this.onEditorChanged(update.view);
			}),
		]);

		// A node selected but not being edited.
		const listen = (win: Window) => {
			this.register(watchCanvasHelp(win.document, "arbor-help", s.helpTitle, () => this.helpRows()));
			this.registerDomEvent(win, "keydown", (evt) => this.onWindowKeydown(evt), { capture: true });
			// Writing on an arrow, or leaving its label (an empty one is removed): the map makes room for it.
			this.registerDomEvent(win, "input", (evt) => this.onLabelChanged(evt), { capture: true });
			this.registerDomEvent(win, "focusout", (evt) => this.onLabelChanged(evt), { capture: true });
		};
		// The app's window, from the DOM itself. See CLAUDE.md: the global `window` may be another object.
		appWin = this.app.workspace.containerEl.ownerDocument.defaultView ?? window;
		try {
			listen(appWin);
		} catch (e) {
			console.error("Canvas Arbor: could not listen for keys", e); // the rest of the plugin still loads
		}
		this.registerEvent(this.app.workspace.on("window-open", (_w, win) => listen(win)));

		this.app.workspace.onLayoutReady(() => {
			this.onLayoutChanged();
			// Registered after load: the vault fires "create" for every existing file while it starts up.
			this.registerEvent(this.app.vault.on("create", (file) => this.onFileCreated(file)));
		});
		this.registerEvent(this.app.workspace.on("layout-change", () => this.onLayoutChanged()));
		this.registerEvent(
			this.app.workspace.on("file-open", () => {
				for (const view of this.canvasViews()) if (view.canvas) this.watchPointer(view.canvas);
				this.refreshAllFolds(true);
			}),
		);
		// A saved canvas: nodes may have been deleted, restored by undo or moved by hand.
		this.registerEvent(
			this.app.vault.on("modify", (file) => {
				if (!(file instanceof TFile) || file.extension !== "canvas") return;
				for (const view of this.canvasViews()) {
					if (view.file !== file || !view.canvas) continue;
					this.refreshFolds(view.canvas);
					this.zonesSoon(view.canvas); // a node was dragged or resized by hand
				}
			}),
		);
		this.registerEvent(
			this.app.vault.on("rename", (file, oldPath) => {
				const folds = this.settings.folds[oldPath];
				if (!folds) return;
				delete this.settings.folds[oldPath];
				this.settings.folds[file.path] = folds;
				this.saveFolds();
			}),
		);
		this.registerEvent(
			this.app.vault.on("delete", (file) => {
				if (!this.settings.folds[file.path]) return;
				delete this.settings.folds[file.path];
				this.saveFolds();
			}),
		);

		// Measured sizes depend on the theme and on fonts that may still be loading.
		this.registerEvent(this.app.workspace.on("css-change", () => this.sizeCache.clear()));
		const fonts = this.app.workspace.containerEl.ownerDocument.fonts;
		const onFonts = () => this.sizeCache.clear();
		fonts?.addEventListener?.("loadingdone", onFonts);
		this.register(() => fonts?.removeEventListener?.("loadingdone", onFonts));

		// Every canvas, including those in popout windows, not just the active document.
		this.register(() => {
			for (const view of this.canvasViews()) {
				view.containerEl.querySelectorAll(".arbor-tidy, .arbor-fold-badge").forEach((el) => el.remove());
				view.containerEl.querySelectorAll(".arbor-hidden, .arbor-collapsed").forEach((el) => el.classList.remove("arbor-hidden", "arbor-collapsed"));
			}
		});

		this.addSettingTab(new SettingTab(this.app, this));
	}

	onunload() {
		this.dropEnd(false);
		this.restoreMenu?.();
		for (const timer of this.zoneTimers.values()) window.clearTimeout(timer);
		this.zoneTimers.clear();
		for (const [view, handlers] of this.claimedKeys) for (const handler of handlers) view.scope?.unregister(handler);
		for (const search of this.searches.values()) search.close(false);
		for (const timer of this.fitTimers.values()) window.clearTimeout(timer);
		this.fitTimers.clear();
		this.growFrames.clear(); // a frame still pending finds no editing node and does nothing
		this.grown.clear();
		hooks.linkArrows = () => true;
		hooks.hidden = () => false;
		hooks.collapsed = () => false;
	}

	async loadSettings() {
		const data = (await this.loadData()) as Partial<Settings> | null;
		this.settings = Object.assign({}, DEFAULT_SETTINGS, data, { folds: { ...data?.folds } });
	}

	async saveSettings() {
		this.sizeCache.clear(); // the maximum width may have changed
		await this.saveData(this.settings);
		// The canvas keys follow the settings: give them back and claim them again.
		for (const [view, handlers] of this.claimedKeys) for (const handler of handlers) view.scope?.unregister(handler);
		this.claimedKeys.clear();
		this.addTidyButtons();
	}

	// ---------- Entry points ----------

	/**
	 * Every operation that moves nodes runs as one motion batch: computed instantly, then the moved
	 * nodes glide to their new place (motion.ts). Nested calls join the outer batch.
	 */
	private glideMoves() {
		const names = [
			"layout", "tidy", "tidyMaps", "balance", "restructure", "add", "addBranch", "placeFreely", "reorder", "stepRound",
			"collapse", "expand", "expandAll", "runZones", "addZone", "refit", "selectParent", "onArrow", "indent", "outdent",
		];
		const self = this as unknown as Record<string, (...args: unknown[]) => unknown>;
		for (const name of names) {
			const own = self[name];
			if (typeof own !== "function") throw new Error(`Canvas Arbor: no method ${name} to animate`);
			self[name] = (...args: unknown[]) => motion.batch(canvasIn(args), () => own.apply(this, args));
		}
	}

	private canvasViews(): CanvasView[] {
		return this.app.workspace.getLeavesOfType("canvas").map((l) => l.view as CanvasView);
	}

	private viewOf(canvas: Canvas): CanvasView | null {
		return canvas.view ?? this.canvasViews().find((v) => v.canvas === canvas) ?? null;
	}

	private activeCanvasView(): CanvasView | null {
		const view = this.app.workspace.getActiveViewOfType(ItemView);
		return view && view.getViewType() === "canvas" && (view as CanvasView).canvas ? (view as CanvasView) : null;
	}

	private activeCanvas(): Canvas | null {
		return this.activeCanvasView()?.canvas ?? null;
	}

	// ---------- Help ----------

	/** Our keys, for the canvas help: as the settings have them, with any hotkey the user changed. */
	private helpRows(): HelpRow[] {
		const s = t();
		const { shiftEnterAddsChild, arrowKeys } = this.settings;
		const shiftTab = [["Shift", "Tab"]];
		const shiftEnter = [["Shift", "Enter"]];
		return [
			{ label: s.helpChild, keys: shiftEnterAddsChild ? shiftEnter : shiftTab },
			{ label: s.helpSibling, keys: shiftEnterAddsChild ? shiftTab : shiftEnter },
			{ label: s.helpEdit, keys: [["Enter"]] },
			{ label: s.helpMove, keys: arrowKeys ? [["Shift", "↑ ↓ ← →"]] : [] },
			{ label: s.helpReorder, keys: [["Alt", "↑ ↓"]] },
			{ label: s.helpLevel, keys: [["Alt", "← →"]] },
			{ label: s.helpZoneChild, keys: shiftEnterAddsChild ? shiftEnter : shiftTab },
			{ label: s.helpZoneSibling, keys: shiftEnterAddsChild ? shiftTab : shiftEnter },
			{ label: s.helpZoneMove, keys: [["Alt", "↑ ↓"]] },
			{ label: s.helpSearch, keys: [["Mod", "F"]] },
			{ label: s.helpZone, keys: [...(this.settings.zoneKey ? [["Mod", "Shift", "M"]] : []), ...commandKeys(this.app, `${this.manifest.id}:move-to-zone`)] },
		];
	}

	// ---------- Zones ----------

	private pensum(): { ownsCanvas?(path: string): boolean; zoneCommand?(checking: boolean): boolean; zoneKey?(): boolean } | undefined {
		type Other = { ownsCanvas?(path: string): boolean; zoneCommand?(checking: boolean): boolean; zoneKey?(): boolean };
		return (this.app as unknown as { plugins?: { plugins?: Record<string, Other | undefined> } }).plugins?.plugins?.["canvas-pensum"];
	}

	/** Canvas Pensum looks after the zones of its own canvas (the Pensatorium); we leave that one alone. */
	private pensumOwns(canvas: Canvas): boolean {
		const path = this.viewOf(canvas)?.file?.path;
		return !!path && !!this.pensum()?.ownsCanvas?.(path);
	}

	/** The canvas key for "Move to zone", when it is on and applies here. Public for Canvas Pensum, as below. */
	zoneKey(): boolean {
		return this.settings.zoneKey && this.zoneCommand(false);
	}

	/** "Move selected nodes to zone" on our canvases. Public so Canvas Pensum can hand the key over. */
	zoneCommand(checking: boolean): boolean {
		const canvas = this.zoneCanvas();
		const ids = canvas ? this.selectedIds(canvas) : [];
		if (!canvas || !ids.length) return false;
		if (!checking) this.moveToZone(canvas, ids);
		return true;
	}

	/** The active canvas, when zone commands apply to it. */
	private zoneCanvas(): Canvas | null {
		const canvas = this.activeCanvas();
		return canvas && !canvas.readonly && !this.pensumOwns(canvas) ? canvas : null;
	}

	private selectedIds(canvas: Canvas): string[] {
		return [...canvas.selection].filter((n) => typeof n.getData === "function" && !!canvas.nodes.get(n.id) && !isGroup(n)).map((n) => n.id);
	}

	private async newZone(canvas: Canvas) {
		const zone = await zones.promptZone(this.app);
		if (zone) motion.batch(canvas, () => zones.createZone(canvas, zone));
	}

	private moveToZone(canvas: Canvas, ids: string[]) {
		new zones.ZonePicker(this.app, zones.namedZones(canvas), (zone) =>
			motion.batch(canvas, () => {
				zones.sendToZone(canvas, ids, zone);
				this.zonesChanged(canvas);
			}),
		).open();
	}

	/** Zones changed by hand (moved, added, sent to): lay them out and save. */
	private zonesChanged(canvas: Canvas) {
		this.zonesChanged(canvas);
	}

	/** Nodes moved by the zone code: hidden branches follow, links are routed again. */
	private afterZones(canvas: Canvas) {
		this.syncFolds(canvas);
		forgetBranches(canvas);
		if (this.settings.linkArrows && this.settings.routeLinks) this.routeLinks(canvas);
	}

	private zoneTimers = new Map<Canvas, number>();

	/** Tidy the zones shortly: after a layout, or after the canvas was saved (a drag, a resize). */
	private zonesSoon(canvas: Canvas) {
		window.clearTimeout(this.zoneTimers.get(canvas));
		this.zoneTimers.set(
			canvas,
			window.setTimeout(() => {
				this.zoneTimers.delete(canvas);
				if (canvas.isDragging) this.zonesSoon(canvas);
				else this.runZones(canvas);
			}, 250),
		);
	}

	/**
	 * Responsive zones: groups wrap their contents, overlaps are pushed apart, zone maps take their
	 * shape. The selection stays put. Without it, only zone maps are laid out again.
	 */
	private runZones(canvas: Canvas) {
		if (canvas.readonly || this.pensumOwns(canvas) || !this.viewOf(canvas)) return;
		const moved = this.settings.zones ? zones.tidy(canvas, [...canvas.selection].map((n) => n.id)) : zones.arrangeMaps(canvas);
		if (!moved) return;
		this.afterZones(canvas);
		canvas.requestSave();
	}

	/** The one selected node, whether or not the canvas can be edited. */
	private selectedNode(canvas: Canvas): CanvasNode | null {
		if (canvas.selection.size !== 1) return null;
		const [node] = canvas.selection;
		if (!node || !isNode(node) || isGroup(node)) return null; // edges can be selected too
		return node;
	}

	/** The arrow that is the whole selection, if it is one. */
	private selectedEdge(canvas: Canvas): CanvasEdge | null {
		if (canvas.readonly || canvas.selection.size !== 1) return null;
		const [item] = canvas.selection as unknown as Set<CanvasNode | CanvasEdge>;
		return item && "from" in item && "to" in item ? item : null;
	}

	private edgeOfLabel(canvas: Canvas, label: Element): CanvasEdge | null {
		for (const e of canvas.edges.values()) if (e.labelElement?.textareaEl === label) return e;
		return null;
	}

	private labelTimers = new Map<CanvasEdge, number>();

	/** The label of a branch arrow changed: lay the map out again (debounced), so the label fits between its nodes. */
	private onLabelChanged(evt: Event) {
		const target = evt.target as HTMLElement | null;
		const label = target?.closest?.(".canvas-path-label");
		if (!label) return;
		const canvas = this.canvasViews().find((v) => v.canvas?.canvasEl.contains(label))?.canvas;
		const edge = canvas && !canvas.readonly ? this.edgeOfLabel(canvas, label) : null;
		if (!canvas || !edge) return;
		if (edge.labelElement) this.keepLabelCaret(edge.labelElement);
		if (!this.settings.autoLayout) return;
		window.clearTimeout(this.labelTimers.get(edge));
		this.labelTimers.set(
			edge,
			window.setTimeout(() => {
				this.labelTimers.delete(edge);
				const parent = edge.from.node;
				const child = edge.to.node;
				if (canvas.edges.get(edge.id) !== edge || branchEdgeBetween(parent, child) !== edge) return;
				this.layout(rootOf(child));
				canvas.requestSave();
			}, 150),
		);
	}

	private labelPatched = false;

	/**
	 * Canvas writes an arrow's label text again every time it redraws the arrow, and that puts the
	 * cursor back at the start of the label. Arrows are redrawn whenever their nodes move, so while
	 * the map makes room for a label being written the cursor kept jumping. While a label is being
	 * written and already shows that text, leave it alone. The label's class is not exported: it is
	 * patched through the first label seen.
	 */
	private keepLabelCaret(label: EdgeLabel) {
		if (this.labelPatched) return;
		const proto = Object.getPrototypeOf(label) as EdgeLabel | null;
		if (!proto || typeof proto.setText !== "function") return;
		this.labelPatched = true;
		this.register(
			around(proto, {
				setText(next) {
					return function (this: EdgeLabel, text: string) {
						const el = this.textareaEl;
						if (this.isEditing && el && el.innerText === text) return;
						next.call(this, text);
					};
				},
			}),
		);
	}

	/** Esc while writing an arrow's label: stop writing and keep the arrow selected, ready for Shift+arrow. */
	private leaveLabel(evt: KeyboardEvent, canvas: Canvas): boolean {
		const target = evt.target as HTMLElement | null;
		if (!target?.closest || !canvas.wrapperEl.contains(target)) return false;
		const label = target.closest(".canvas-path-label");
		if (!label) return false;
		const edge = this.edgeOfLabel(canvas, label);
		if (!edge) return false;
		edge.labelElement?.blur?.();
		// After the current key event, in case Canvas clears the selection on Esc.
		window.setTimeout(() => this.select(edge), 0);
		return true;
	}

	/** The one selected group, on a canvas that can be edited. */
	private selectedZone(canvas: Canvas): CanvasNode | null {
		if (canvas.readonly || canvas.selection.size !== 1) return null;
		const [item] = canvas.selection;
		return item && isNode(item) && isGroup(item) ? item : null;
	}

	/** A new zone in the selected zone's map, joined by an arrow, selected with its name open for typing. */
	private addZone(from: CanvasNode, kind: Action) {
		const canvas = from.canvas;
		for (const n of canvas.nodes.values()) if (n.isEditing) n.blur();
		const color = this.settings.inheritColor ? from.getData().color : undefined;
		const zone = zones.addZoneInMap(canvas, from, kind, this.settings.balanceFrom, color);
		if (!zone) return;
		this.zonesChanged(canvas);
		canvas.panIntoView(zone.getBBox());
		canvas.selectOnly(zone);
		// As Canvas does for a group it creates: attach and render it, then open its label.
		const focus = (z: CanvasNode) => {
			z.attach();
			z.render();
			z.focusLabel?.();
		};
		focus(zone);
		window.setTimeout(() => {
			const again = canvas.nodes.get(zone.id);
			const label = again?.labelEl;
			if (again && label && label.ownerDocument.activeElement !== label) {
				canvas.selectOnly(again);
				focus(again);
			}
		}, 150);
	}

	private singleSelected(canvas: Canvas): CanvasNode | null {
		return canvas.readonly ? null : this.selectedNode(canvas);
	}

	/** Central nodes of the maps on a canvas, top to bottom. */
	private roots(canvas: Canvas): CanvasNode[] {
		const roots = [...canvas.nodes.values()].filter((n) => !isGroup(n) && !hooks.hidden(n) && !parentOf(n) && (outgoing(n).length || hooks.collapsed(n)));
		return roots.sort((a, b) => a.y - b.y || a.x - b.x);
	}

	private commandFor(action: Action, checking: boolean): boolean {
		const canvas = this.activeCanvas();
		const node = canvas && this.singleSelected(canvas);
		if (!node) return false;
		if (!checking) this.add(node, action);
		return true;
	}

	/** Canvases whose pointer events are watched already. */
	private watchedCanvases = new WeakSet<Canvas>();

	/**
	 * Pointer events, listened to on each canvas itself (where they surely pass), not on a window:
	 * drags by hand, the only moves that take a node into or out of a zone, or under another node.
	 */
	private watchPointer(canvas: Canvas) {
		if (this.watchedCanvases.has(canvas)) return;
		this.watchedCanvases.add(canvas);
		const el = canvas.wrapperEl;
		/** Stops watching for a release outside the canvas (over the sidebar, a tab…), which `el` never hears of. */
		let forget = () => {};
		const end = (apply: boolean) => {
			forget();
			zones.dragEnd(canvas);
			this.dropEnd(apply);
		};
		this.registerDomEvent(el, "pointerdown", (evt) => {
			forget();
			const doc = el.ownerDocument;
			// Let go outside: the nodes did move, but under no other node.
			const outside = (e: Event) => {
				if (!el.contains(e.target as Node | null)) end(false);
			};
			for (const type of ["pointerup", "pointercancel"]) doc.addEventListener(type, outside, { capture: true });
			forget = () => {
				for (const type of ["pointerup", "pointercancel"]) doc.removeEventListener(type, outside, { capture: true });
				forget = () => {};
			};
			if (evt.view) appWin = evt.view;
			motion.settle(); // a drag must start from where the nodes really are
			this.dropEnd(false);
			if (!canvas.readonly && evt.button === 0) this.drop = { canvas, x: evt.clientX, y: evt.clientY, started: false, moving: null, target: null, ready: false, timer: 0 };
			debug("pointerdown", { armed: !!this.drop });
			if (!this.pensumOwns(canvas)) zones.dragStart(canvas);
		}, { capture: true });
		this.registerDomEvent(el, "pointermove", (evt) => {
			// Back with nothing pressed: let go where no page could hear it (outside the app's window).
			if (!evt.buttons && this.drop?.canvas === canvas) end(false);
			this.onPointerMove(evt);
		}, { capture: true });
		this.registerDomEvent(el, "pointerup", () => end(true), { capture: true });
		this.registerDomEvent(el, "pointercancel", () => end(false), { capture: true });
		this.register(() => forget());
	}

	private onLayoutChanged() {
		for (const view of this.canvasViews()) if (view.canvas) this.watchPointer(view.canvas);
		this.patchMenuFromOpenCanvas();
		this.addTidyButtons();
		this.refreshAllFolds(true);
	}

	private onWindowKeydown(evt: KeyboardEvent) {
		if (evt.isComposing || evt.key === "Process") return;
		if (motion.gliding()) motion.settle(); // keys read positions (and Canvas nudges nodes)
		if (evt.key === "Escape" && !evt.ctrlKey && !evt.metaKey && !evt.altKey && !evt.shiftKey) {
			if (this.drop?.ready) {
				// Changed your mind while dragging: let go and it is a plain move.
				this.dropEnd(false);
				evt.preventDefault();
				evt.stopPropagation();
				return;
			}
			const canvas = this.activeCanvas();
			if (canvas && this.settings.arrowEdges && this.leaveLabel(evt, canvas)) {
				evt.preventDefault();
				evt.stopPropagation();
			}
			return;
		}
		if (evt.defaultPrevented) return;
		if (isFindKey(evt)) {
			const view = this.activeCanvasView();
			if (!view) return;
			evt.preventDefault();
			evt.stopPropagation();
			this.openSearch(view);
			return;
		}
		const canvas = this.activeCanvas();
		if (!canvas) return;
		// Shift+arrow normally arrives through the canvas view's own keys (see claimKeys); Alt+arrow comes here.
		if (ARROWS.has(evt.key)) {
			if (this.onArrow(evt, canvas)) {
				evt.preventDefault();
				evt.stopPropagation();
			}
			return;
		}
		// On a selected node: Enter opens it (or the selected arrow's label) for writing,
		// Shift+Tab / Shift+Enter add a node, as while typing.
		if (evt.ctrlKey || evt.metaKey || evt.altKey) return;
		const action: Action | "edit" | null = evt.key === "Enter" && !evt.shiftKey ? "edit" : this.newNodeAction(evt);
		if (!action || !this.keyIsForCanvas(evt, canvas)) return;

		const edge = action === "edit" ? this.selectedEdge(canvas) : null;
		if (edge?.editLabel) {
			evt.preventDefault();
			evt.stopPropagation();
			edge.editLabel();
			return;
		}
		const zone = this.selectedZone(canvas);
		if (zone && action === "edit") {
			evt.preventDefault();
			evt.stopPropagation();
			zone.focusLabel?.();
			return;
		}
		if (zone && action !== "edit") {
			// Canvas Pensum makes the zone maps of its own canvas.
			if (this.pensumOwns(canvas)) return;
			evt.preventDefault();
			evt.stopPropagation();
			this.addZone(zone, action);
			return;
		}
		const node = this.singleSelected(canvas);
		if (!node || this.isTyping(node)) return;
		evt.preventDefault();
		evt.stopPropagation();
		if (action === "edit") this.edit(node);
		else this.add(node, action);
	}

	/**
	 * Whether the cursor is in the node's text. After Esc a node still counts as being edited for
	 * Canvas, with its editor open but without focus: keys pressed then are for the canvas.
	 */
	private isTyping(node: CanvasNode): boolean {
		return node.isEditing && (node.child?.editor?.cm?.hasFocus ?? false);
	}

	/** A key pressed on the canvas itself: not in a text field, a menu or a dialog. */
	private keyIsForCanvas(evt: KeyboardEvent, canvas: Canvas): boolean {
		const target = evt.target as HTMLElement | null;
		const doc = canvas.wrapperEl.ownerDocument;
		const onCanvas = !target || target === doc.body || canvas.wrapperEl.contains(target);
		if (!onCanvas || target?.closest("input, textarea, [contenteditable='true']")) return false;
		return !doc.querySelector(".modal-container, .suggestion-container, .menu");
	}

	/**
	 * Shift+arrow on the selected node of a map moves to a neighbour, Alt+arrow trades places with a
	 * sibling. False when the key is not ours (a card outside any map, a text field…), so Canvas keeps it.
	 */
	private onArrow(evt: KeyboardEvent, canvas: Canvas): boolean {
		// Shift moves between nodes, Alt reorders; plain arrows stay with Canvas, which nudges the card.
		if (!this.settings.arrowKeys || !ARROWS.has(evt.key) || evt.ctrlKey || evt.metaKey || evt.shiftKey === evt.altKey) return false;
		if (evt.isComposing || !this.keyIsForCanvas(evt, canvas)) return false;
		// Alt+Up / Alt+Down on a zone of a zone map: one step beside its siblings, round the root at
		// the ends. On the Pensatorium, Canvas Pensum does it.
		const zone = this.selectedZone(canvas);
		if (zone) {
			if (!evt.altKey || this.pensumOwns(canvas)) return false;
			if (evt.key !== "ArrowUp" && evt.key !== "ArrowDown") return true;
			if (zones.moveZoneInMap(canvas, zone, evt.key === "ArrowUp" ? "up" : "down", this.settings.balanceFrom)) {
				this.zonesChanged(canvas);
			}
			return true;
		}
		const edge = this.selectedEdge(canvas);
		if (edge) {
			if (evt.altKey || !this.settings.arrowEdges) return false;
			const target = neighbourOfEdge(edge, evt.key as ArrowKey);
			if (target) this.select(target);
			return true;
		}
		const node = this.singleSelected(canvas);
		if (!node || this.isTyping(node)) return false;
		if (!parentOf(node) && !outgoing(node).length) return false;
		if (node.isEditing) node.blur();
		if (evt.altKey) this.reorderByKey(node, evt.key as ArrowKey);
		else this.go(node, evt.key as ArrowKey);
		return true;
	}

	/**
	 * Start editing a node with the cursor at the end of its text. The canvas only focuses an editor
	 * once it is on screen, so bring the node into view first, then wait for the editor to take focus.
	 */
	private edit(node: CanvasNode) {
		node.canvas.panIntoView(node.getBBox());
		window.setTimeout(() => {
			node.startEditing();
			const deadline = Date.now() + 1000;
			const settle = () => {
				const cm = node.child?.editor?.cm;
				if (cm?.hasFocus) {
					cm.dispatch({ selection: { anchor: cm.state.doc.length } });
					return;
				}
				if (!node.isEditing || Date.now() >= deadline) return;
				node.child?.editMode?.focus();
				window.setTimeout(settle, 50);
			};
			window.setTimeout(settle, 50);
		}, 0);
	}

	/**
	 * Shift+Tab adds a child (to the right, like Tab indents), Shift+Enter a sibling (below, like
	 * Enter starts a new line); the setting swaps them. Null for any other key.
	 */
	private newNodeAction(evt: KeyboardEvent): Action | null {
		if (!evt.shiftKey || evt.ctrlKey || evt.metaKey || evt.altKey) return null;
		const swap = this.settings.shiftEnterAddsChild;
		if (evt.key === "Tab") return swap ? "sibling" : "child";
		if (evt.key === "Enter") return swap ? "child" : "sibling";
		return null;
	}

	private onEditorKeydown(evt: KeyboardEvent, view: EditorView): boolean {
		if (evt.isComposing || evt.key === "Process" || view.composing) return false;
		if (isFindKey(evt)) {
			const node = this.nodeForEditor(view);
			const canvasView = node && this.viewOf(node.canvas);
			if (!node || !canvasView) return false;
			evt.preventDefault();
			node.blur();
			this.openSearch(canvasView);
			return true;
		}
		// Enter and Tab keep their usual job (line break, list indent); with Shift they add a node.
		const action = this.newNodeAction(evt);
		if (!action) return false;

		const node = this.nodeForEditor(view);
		if (!node || node.canvas.readonly) return false;
		// Let an open autocomplete (links, tags…) take the key.
		if (activeDocument.querySelector(".suggestion-container") || view.dom.ownerDocument.querySelector(".suggestion-container")) return false;

		evt.preventDefault();
		this.add(node, action);
		return true;
	}

	private editorNodes = new WeakMap<EditorView, CanvasNode>();

	/** The canvas node an editor belongs to. Runs on every keystroke in every editor, so it must be cheap for ordinary notes. */
	private nodeForEditor(view: EditorView): CanvasNode | null {
		const known = this.editorNodes.get(view);
		if (known && known.isEditing && known.child?.editor?.cm === view && known.canvas.nodes.get(known.id) === known) return known;
		// A note's editor sits in a workspace document, outside any canvas: nothing to scan.
		// A node's editor is inside the canvas, or in an iframe of its own.
		const framed = !!view.dom.ownerDocument.defaultView?.frameElement;
		if (!framed && !view.dom.closest(".canvas-wrapper, .canvas-node")) return null;
		for (const { canvas } of this.canvasViews()) {
			if (!canvas) continue;
			for (const node of canvas.nodes.values()) {
				if (node.isEditing && node.child?.editor?.cm === view) {
					this.editorNodes.set(view, node);
					return node;
				}
			}
		}
		return null;
	}

	private select(item: CanvasNode | CanvasEdge) {
		const canvas = "from" in item ? item.from.node.canvas : item.canvas;
		canvas.selectOnly(item);
		const box = item.getBBox?.();
		if (box) canvas.panIntoView(box);
		canvas.wrapperEl.focus();
	}

	/** Leave the node (stop editing if needed) and select its parent, ready for Shift+Tab / Shift+Enter. */
	selectParent(node: CanvasNode) {
		const parent = parentOf(node);
		if (!parent) return;
		const canvas = node.canvas;
		const typed = this.typedText(node);
		if (node.isEditing) node.blur();
		if (this.settings.autoSize && this.fit(node, typed)) {
			if (this.settings.autoLayout) this.layout(rootOf(parent));
			canvas.requestSave();
		}
		this.fitLater(node);
		// After the current key event, or the closing editor takes the selection back.
		window.setTimeout(() => this.select(parent), 0);
	}

	// ---------- Moving around and reordering ----------

	private go(node: CanvasNode, key: ArrowKey) {
		const target = this.settings.arrowEdges ? neighbourVia(node, key) : neighbour(node, key);
		if (target) this.select(target);
	}

	/** The siblings a node can trade places with: on its side of the map, in reading order. */
	private siblings(node: CanvasNode): { root: CanvasNode; kids: CanvasNode[]; down: boolean } | null {
		const parent = parentOf(node);
		if (!parent) return null;
		const root = rootOf(node);
		const tree = buildTree(root);
		const structure = readingOrder(root, tree);
		let kids = tree.get(parent) ?? [];
		if (parent === root && structure === "both") {
			const left = center(node) < center(root);
			kids = kids.filter((k) => center(k) < center(root) === left);
		}
		return { root, kids, down: structure === "down" };
	}

	private canIndent(node: CanvasNode): boolean {
		const sibs = this.siblings(node);
		return !!sibs && sibs.kids.indexOf(node) > 0;
	}

	private canOutdent(node: CanvasNode): boolean {
		const parent = parentOf(node);
		return !!parent && !!parentOf(parent);
	}

	private siblingAt(node: CanvasNode, delta: -1 | 1): CanvasNode | null {
		const ring = this.ringOf(node);
		if (ring) return ring.kids.find((k) => k !== node) ?? null; // round the root, there is always a way
		const sibs = this.siblings(node);
		return (sibs && sibs.kids[sibs.kids.indexOf(node) + delta]) ?? null;
	}

	/** A branch of the central node of a two-sided map: it moves round the root, not just up and down. */
	private ringOf(node: CanvasNode): { root: CanvasNode; tree: Tree; kids: CanvasNode[] } | null {
		const parent = parentOf(node);
		if (!parent || parentOf(parent)) return null;
		const tree = buildTree(parent);
		if (readingOrder(parent, tree) !== "both") return null;
		return { root: parent, tree, kids: tree.get(parent) ?? [] };
	}

	/**
	 * One step up or down for a branch of the central node, clockwise round it like zone maps: past
	 * the top or the bottom of its side it goes to the same end of the other side. In a balanced map
	 * the sides are shared out again, so there it trades places with the next branch round the ring.
	 */
	private stepRound(node: CanvasNode, ring: { root: CanvasNode; tree: Tree; kids: CanvasNode[] }, delta: -1 | 1) {
		const { root, tree, kids } = ring;
		if (kids.length < 2) return;
		const onLeft = (k: CanvasNode) => center(k) < center(root);
		if (this.balances(root, tree)) {
			const order = clockwise(root, kids);
			const i = order.indexOf(node);
			// Down the right side and up the left one is clockwise.
			const step = onLeft(node) ? -delta : delta;
			const j = (i + step + order.length) % order.length;
			[order[i], order[j]] = [order[j], order[i]];
			this.balance(root, tree, true, order);
		} else {
			const right = kids.filter((k) => !onLeft(k)).sort((a, b) => a.y - b.y);
			const left = kids.filter(onLeft).sort((a, b) => a.y - b.y);
			const column = onLeft(node) ? left : right;
			const i = column.indexOf(node);
			const j = i + delta;
			if (j >= 0 && j < column.length) {
				[column[i], column[j]] = [column[j], column[i]];
			} else {
				column.splice(i, 1);
				const other = column === left ? right : left;
				if (delta < 0) other.unshift(node);
				else other.push(node);
			}
			this.layout(root, {
				tree,
				groups: [
					{ dir: "right", kids: right },
					{ dir: "left", kids: left },
				],
			});
		}
		node.canvas.requestSave();
		node.canvas.panIntoView(node.getBBox());
	}

	/**
	 * Alt+arrow across the siblings' axis (up / down, or left / right in a downward map) trades
	 * places with a sibling; along it, the node goes one level deeper (under the sibling before it)
	 * or one level up (next to its parent).
	 */
	private reorderByKey(node: CanvasNode, key: ArrowKey) {
		const sibs = this.siblings(node);
		if (!sibs) return;
		if (key === (sibs.down ? "ArrowLeft" : "ArrowUp")) this.reorder(node, -1);
		else if (key === (sibs.down ? "ArrowRight" : "ArrowDown")) this.reorder(node, 1);
		else {
			const dir: Dir = sibs.down ? "down" : sideOf(node, sibs.root);
			if (key === AWAY[dir]) this.indent(node);
			else if (key === BACK[dir]) this.outdent(node);
		}
	}

	/**
	 * Trade places with the previous or next sibling. The order of siblings is read from where they
	 * sit, so the two swap positions and the map is laid out again (whatever "Auto layout" says).
	 */
	reorder(node: CanvasNode, delta: -1 | 1) {
		const ring = this.ringOf(node);
		if (ring) {
			this.stepRound(node, ring, delta);
			return;
		}
		const sibs = this.siblings(node);
		const other = sibs?.kids[sibs.kids.indexOf(node) + delta];
		if (!sibs || !other) return;
		const a = { x: node.x, y: node.y };
		const b = { x: other.x, y: other.y };
		if (sibs.down) {
			node.moveAndResize({ x: b.x === a.x ? b.x + delta : b.x, y: a.y, width: node.width, height: node.height });
			other.moveAndResize({ x: a.x, y: b.y, width: other.width, height: other.height });
		} else {
			node.moveAndResize({ x: a.x, y: b.y === a.y ? b.y + delta : b.y, width: node.width, height: node.height });
			other.moveAndResize({ x: b.x, y: a.y, width: other.width, height: other.height });
		}
		this.layout(sibs.root);
		node.canvas.requestSave();
		node.canvas.panIntoView(node.getBBox());
	}

	// ---------- Moving a branch to another parent ----------
	// By dragging a node over another and waiting there (DROP_DELAY) until it lights up, by Alt+arrow
	// along the branch, or with "Move under…". Any node can go under any other, a loose one or a
	// whole map included. Only drags by hand count: layouts, zone tidying and Canvas Pensum move
	// nodes too, but never through the pointer.

	/**
	 * The pointer pressed on a canvas: where (to tell a drag from a click), what it drags once
	 * Canvas has started moving it, the node under the pointer, and whether that one has lit up.
	 */
	private drop: {
		canvas: Canvas;
		x: number;
		y: number;
		started: boolean;
		moving: { nodes: CanvasNode[]; zones: boolean } | null;
		target: CanvasNode | null;
		ready: boolean;
		timer: number;
		/** Each node by its element, for finding the one under the pointer; made once per drag. */
		byEl?: Map<Element, CanvasNode>;
	} | null = null;

	/** The latest pointer move, handled once per frame. */
	private pendingMove: PointerEvent | null = null;

	private onPointerMove(evt: PointerEvent) {
		// Nothing pressed: a plain hover, by far the most frequent move. Nothing to do.
		if (!evt.buttons && !this.drop) return;
		const first = !this.pendingMove;
		this.pendingMove = evt;
		if (!first) return;
		// The frame clock of the window the event happened in: the global one may never tick.
		(evt.view ?? appWin).requestAnimationFrame(() => {
			const last = this.pendingMove;
			this.pendingMove = null;
			if (last) this.onDragMove(last);
		});
	}

	private onDragMove(evt: PointerEvent) {
		// Normally armed on pointerdown; if that was missed, a canvas Canvas is dragging on arms it now.
		if (!this.drop) {
			const canvas = this.canvasViews().find((v) => v.canvas?.isDragging && !v.canvas.readonly)?.canvas;
			if (canvas) this.drop = { canvas, x: evt.clientX, y: evt.clientY, started: true, moving: null, target: null, ready: false, timer: 0 };
			debug("armed while moving", !!canvas);
		}
		const d = this.drop;
		if (!d) return;
		if (!d.started) {
			if (Math.hypot(evt.clientX - d.x, evt.clientY - d.y) < 5) return; // Canvas's own threshold
			d.started = true;
		}
		// What moves: the selected nodes Canvas is dragging (it marks them once it has started).
		d.moving ??= this.dragged(d.canvas);
		const target = d.moving && this.dropTargetAt(d.canvas, d.moving, evt);
		debug("move", { moving: d.moving?.nodes.length ?? 0, target: target?.id ?? null });
		if (target === d.target) return;
		this.unlight(d);
		d.target = target;
		if (!target) return;
		d.timer = appWin.setTimeout(() => {
			if (this.drop !== d || d.target !== target) return;
			d.ready = true;
			target.nodeEl.addClass("arbor-drop-target");
			debug("lit", target.id);
		}, DROP_DELAY);
	}

	private unlight(d: NonNullable<typeof this.drop>) {
		appWin.clearTimeout(d.timer);
		d.target?.nodeEl.removeClass("arbor-drop-target");
		d.ready = false;
	}

	/** The pointer went up (`apply`) or the drag was called off. */
	private dropEnd(apply: boolean) {
		this.pendingMove = null;
		const d = this.drop;
		if (!d) return;
		this.drop = null;
		const target = d.ready ? d.target : null;
		this.unlight(d);
		const moving = target && d.moving;
		debug("end", { apply, target: target?.id ?? null, moving: moving ? moving.nodes.length : 0 });
		if (!apply || !target || !moving) return;
		// After Canvas has finished its own drag.
		window.setTimeout(() => {
			const canvas = d.canvas;
			motion.batch(canvas, () => {
				if (moving.zones) {
					const arrange = !this.pensumOwns(canvas);
					let changed = false;
					for (const z of moving.nodes) changed = zones.reparentZone(canvas, z, target, this.settings.balanceFrom, arrange) || changed;
					if (changed) this.zonesChanged(canvas);
				} else {
					this.moveUnder(moving.nodes, target);
				}
			});
		}, 0);
	}

	/** What is being dragged: the selected nodes Canvas marks as dragging; nodes or zones, never both. */
	private dragged(canvas: Canvas): { nodes: CanvasNode[]; zones: boolean } | null {
		const items = [...canvas.selection].filter((i) => isNode(i) && i.nodeEl?.hasClass("is-dragging"));
		const groups = items.filter(isGroup);
		if (!items.length || (groups.length && groups.length !== items.length)) return null;
		return { nodes: items, zones: groups.length > 0 };
	}

	/**
	 * The node under the pointer that the dragged ones can move under (the smallest, when several).
	 * Found both on screen and from the canvas position, so it doesn't hang on either alone.
	 */
	private dropTargetAt(canvas: Canvas, moving: { nodes: CanvasNode[]; zones: boolean }, evt: PointerEvent): CanvasNode | null {
		const d = this.drop;
		let byEl = d?.byEl;
		if (!byEl) {
			byEl = new Map();
			for (const n of canvas.nodes.values()) if (n.nodeEl) byEl.set(n.nodeEl, n);
			if (d) d.byEl = byEl;
		}
		const fits = (n: CanvasNode) => isGroup(n) === moving.zones && !moving.nodes.includes(n) && !n.nodeEl.hasClass("is-dragging") && !hooks.hidden(n);
		const under = new Set<CanvasNode>();
		for (const el of canvas.wrapperEl.ownerDocument.elementsFromPoint(evt.clientX, evt.clientY)) {
			const n = byEl.get(el.closest(".canvas-node") as Element);
			if (n && fits(n)) under.add(n);
		}
		// Not found on screen (zones let the pointer through, for one): from the canvas position.
		const p = !under.size && canvas.posFromEvt?.(evt);
		if (p) for (const n of canvas.nodes.values()) if (fits(n) && p.x >= n.x && p.x <= n.x + n.width && p.y >= n.y && p.y <= n.y + n.height) under.add(n);
		const candidates = [...under].sort((a, b) => a.width * a.height - b.width * b.height);
		for (const n of candidates) {
			if (n === d?.target) return n; // checked already
			if (moving.zones ? zones.canJoinZone(canvas, moving.nodes, n) : this.branchesFor(moving.nodes, n).length) return n;
		}
		return null;
	}

	/**
	 * Which of `nodes` can become children of `target`: any but the target itself, its children
	 * already, and the nodes above it (a branch can't go under itself); a node whose ancestor
	 * moves too just goes along with it.
	 */
	private branchesFor(nodes: CanvasNode[], target: CanvasNode): CanvasNode[] {
		return nodes.filter((n) => {
			if (n === target || parentOf(n) === target || isAbove(n, target)) return false;
			return !nodes.some((m) => m !== n && isAbove(m, n));
		});
	}

	/**
	 * Makes the nodes (with their branches) children of `target`: last of its children, or right
	 * after `after`. Both maps are laid out again. Returns whether anything moved.
	 */
	moveUnder(nodes: CanvasNode[], target: CanvasNode, after: CanvasNode | null = null): boolean {
		const canvas = target.canvas;
		const movers = this.branchesFor(nodes, target);
		if (!movers.length || !canvas.removeEdge || canvas.readonly) return false;
		if (hooks.collapsed(target)) this.expand(target);
		const oldRoots = new Set(movers.map(rootOf));
		const dir = after ? dirFrom(target, after) : this.growDir(target);
		// As for a new node: the arrow into `target` gives the branch its colour, else it keeps its own.
		const above = this.settings.inheritColor ? parentOf(target) : null;
		const inherited = (above && branchEdgeBetween(above, target)?.getData().color) || undefined;
		const { hGap } = this.settings;
		for (const n of movers) {
			const parent = parentOf(n);
			const old = parent ? branchEdgeBetween(parent, n) : undefined;
			const color = inherited ?? old?.getData().color;
			// Every arrow into it goes: its parent and any other node pointing at it stay where they are,
			// without the arrow. Its own arrows out (its children) stay. One arrow in: the new parent's.
			const gone = canvas.getEdgesForNode(n).filter((e) => e.to.node === n);
			for (const e of gone) canvas.removeEdge(e);
			forgetBranches(canvas);
			debug("moved under", { node: n.id, target: target.id, removed: gone.length });
			this.linkChild(target, n, dir, color);
			// On the side it now grows to, with its branch; the layout then puts it in its place.
			const x = dir === "down" ? target.x : dir === "left" ? target.x - hGap - n.width : target.x + target.width + hGap;
			const y = dir === "down" ? target.y + target.height + hGap : target.y;
			const dx = x - n.x;
			const dy = y - n.y;
			for (const k of buildTree(n, true).keys()) moveBy(k, dx, dy);
		}
		const root = rootOf(target);
		if (this.settings.autoLayout) {
			for (const n of movers) {
				if (target === root) this.addBranch(root, n, after);
				else this.layout(root, { insert: { node: n, after } });
			}
			for (const r of oldRoots) {
				if (rootOf(r) === root) continue; // a whole map that moved in

				const tree = buildTree(r);
				if (this.balances(r, tree)) this.balance(r, tree);
				else this.layout(r, { tree });
			}
		} else {
			for (const n of movers) {
				const before = { x: n.x, y: n.y };
				this.placeFreely(n, target, "child", dir);
				for (const k of buildTree(n, true).keys()) if (k !== n) moveBy(k, n.x - before.x, n.y - before.y);
			}
		}
		this.syncFolds(canvas);
		canvas.requestSave();
		return true;
	}

	/** One level deeper: the last child of the sibling before it. */
	indent(node: CanvasNode) {
		const sibs = this.siblings(node);
		const before = sibs?.kids[sibs.kids.indexOf(node) - 1];
		if (!before || !this.moveUnder([node], before)) return;
		node.canvas.panIntoView(node.getBBox());
	}

	/** One level up: a sibling of its parent, right after it. */
	outdent(node: CanvasNode) {
		if (!this.canOutdent(node)) return;
		const parent = parentOf(node) as CanvasNode;
		if (!this.moveUnder([node], parentOf(parent) as CanvasNode, parent)) return;
		node.canvas.panIntoView(node.getBBox());
	}

	/** Pick the node the selected ones go under. */
	private pickParent(canvas: Canvas, nodes: CanvasNode[]) {
		const choices = [...canvas.nodes.values()].filter((n) => !isGroup(n) && !hooks.hidden(n) && this.branchesFor(nodes, n).length);
		new NodePicker(this.app, choices, (n) => this.nodeName(n), (target) =>
			motion.batch(canvas, () => {
				if (this.moveUnder(nodes, target)) canvas.panIntoView(target.getBBox());
			}),
		).open();
	}

	/** A node as one line of text, for lists. */
	private nodeName(n: CanvasNode): string {
		if (n.file) return n.file.basename;
		const data = n.getData();
		const text = (data.text ?? data.label ?? data.url ?? "").trim();
		const line = (plainText(text) ?? text).split("\n").find((l) => l.trim()) ?? "";
		return line.replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[.\]\s+)?/, "").trim() || t().untitledNode;
	}

	// ---------- Collapsing branches ----------
	// A collapsed branch stays in the canvas file, so nothing is lost if the plugin is turned off:
	// its nodes and arrows are only hidden, and layout leaves them out. Which branches are collapsed
	// is kept in the plugin's data.

	private hiddenIds = new WeakMap<Canvas, Set<string>>();
	private saveFolds = debounce(() => void this.saveData(this.settings), 500, true);

	private foldsFor(canvas: Canvas, create = false): Record<string, Fold> | null {
		const path = this.viewOf(canvas)?.file?.path;
		if (!path) return null;
		if (!this.settings.folds[path] && create) this.settings.folds[path] = {};
		return this.settings.folds[path] ?? null;
	}

	toggleFold(node: CanvasNode) {
		if (hooks.collapsed(node)) this.expand(node);
		else this.collapse(node);
	}

	collapse(node: CanvasNode) {
		const canvas = node.canvas;
		const folds = this.foldsFor(canvas, true);
		const tree = buildTree(node);
		const anchor = tree.get(node)?.[0];
		if (!folds || !anchor) return;
		// Everything below the node, with what the branches collapsed inside it already hide.
		const ids = new Set<string>();
		for (const n of tree.keys()) {
			if (n === node) continue;
			ids.add(n.id);
			for (const id of folds[n.id]?.ids ?? []) ids.add(id);
		}
		folds[node.id] = { ids: [...ids], anchor: anchor.id, dx: anchor.x - node.x, dy: anchor.y - node.y };
		this.afterFold(node);
	}

	expand(node: CanvasNode) {
		const folds = this.foldsFor(node.canvas);
		if (!folds?.[node.id]) return;
		this.syncFolds(node.canvas); // bring the hidden nodes next to the node before they show again
		delete folds[node.id];
		this.afterFold(node);
	}

	private expandAll(canvas: Canvas) {
		const folds = this.foldsFor(canvas);
		if (!folds) return;
		this.syncFolds(canvas);
		for (const id of Object.keys(folds)) delete folds[id];
		this.refreshFolds(canvas);
		forgetBranches(canvas);
		if (this.settings.autoLayout) for (const root of this.roots(canvas)) this.layout(root);
		canvas.requestSave();
		this.saveFolds();
	}

	/** Show the node if a collapsed branch hides it (a search result, for instance). */
	reveal(node: CanvasNode) {
		const canvas = node.canvas;
		for (let i = 0; i < 100 && hooks.hidden(node); i++) {
			const folds = this.foldsFor(canvas) ?? {};
			const id = Object.keys(folds).find((k) => folds[k].ids.includes(node.id));
			const holder = id ? canvas.nodes.get(id) : undefined;
			if (!holder) break;
			this.expand(holder);
		}
	}

	private afterFold(node: CanvasNode) {
		const canvas = node.canvas;
		this.refreshFolds(canvas);
		forgetBranches(canvas);
		if (this.settings.autoLayout) this.layout(rootOf(node));
		canvas.requestSave();
		this.saveFolds();
		canvas.menu.render(true); // the collapse button changes
	}

	private refreshAllFolds(again = false) {
		for (const view of this.canvasViews()) if (view.canvas) this.refreshFolds(view.canvas);
		// A canvas that is still loading has no nodes yet.
		if (again) window.setTimeout(() => this.refreshAllFolds(), 400);
	}

	/**
	 * Bring the canvas in line with its collapsed branches: forget those whose node is gone, move
	 * hidden nodes along with their branch, and hide or show nodes, arrows and the count badges.
	 */
	refreshFolds(canvas: Canvas) {
		if (!canvas.nodes?.size) return;
		const folds = this.foldsFor(canvas);
		if (!folds && !this.hiddenIds.get(canvas)?.size) return;
		const hidden = new Set<string>();
		let changed = false;
		for (const [id, fold] of Object.entries(folds ?? {})) {
			const node = canvas.nodes.get(id);
			const ids = fold.ids.filter((i) => canvas.nodes.has(i));
			if (!node || !ids.length) {
				delete (folds as Record<string, Fold>)[id];
				changed = true;
				continue;
			}
			if (ids.length !== fold.ids.length) {
				fold.ids = ids;
				changed = true;
			}
			if (!canvas.nodes.has(fold.anchor)) {
				const anchor = canvas.nodes.get(ids[0]) as CanvasNode;
				Object.assign(fold, { anchor: anchor.id, dx: anchor.x - node.x, dy: anchor.y - node.y });
				changed = true;
			}
			for (const i of ids) hidden.add(i);
		}
		if (folds && !Object.keys(folds).length) {
			const path = this.viewOf(canvas)?.file?.path;
			if (path) delete this.settings.folds[path];
		}
		this.hiddenIds.set(canvas, hidden);
		if (changed) {
			this.saveFolds();
			forgetBranches(canvas);
		}
		if (this.syncFolds(canvas) && !canvas.readonly) canvas.requestSave();

		for (const n of canvas.nodes.values()) {
			const fold = folds?.[n.id];
			n.nodeEl.toggleClass("arbor-hidden", hidden.has(n.id));
			n.nodeEl.toggleClass("arbor-collapsed", !!fold);
			let badge = n.nodeEl.querySelector<HTMLElement>(":scope > .arbor-fold-badge");
			if (!fold) {
				badge?.remove();
				continue;
			}
			if (!badge) {
				badge = n.nodeEl.createDiv({ cls: "arbor-fold-badge", attr: { role: "button" } });
				setTooltip(badge, t().expandTip, { placement: "top" });
				for (const type of ["pointerdown", "mousedown", "dblclick"]) badge.addEventListener(type, (evt) => evt.stopPropagation());
				badge.addEventListener("click", (evt) => {
					evt.stopPropagation();
					if (!canvas.readonly) this.expand(n);
				});
			}
			badge.setText(String(fold.ids.length));
		}
		for (const e of canvas.edges.values()) {
			const hide = hidden.has(e.from.node?.id) || hidden.has(e.to.node?.id);
			for (const el of [e.lineGroupEl, e.lineEndGroupEl, e.labelElement?.wrapperEl]) el?.classList.toggle("arbor-hidden", hide);
		}
		// Nothing hidden stays selected, or the next key would act on something you can't see.
		if ([...canvas.selection].some((n) => hidden.has(n.id))) canvas.deselectAll?.();
	}

	/** Hidden nodes follow their collapsed node, wherever layout or a drag took it. Returns true if any moved. */
	private syncFolds(canvas: Canvas): boolean {
		const folds = this.foldsFor(canvas);
		if (!folds) return false;
		let moved = false;
		for (const [id, fold] of Object.entries(folds)) {
			const node = canvas.nodes.get(id);
			const anchor = canvas.nodes.get(fold.anchor);
			if (!node || !anchor) continue;
			const dx = node.x + fold.dx - anchor.x;
			const dy = node.y + fold.dy - anchor.y;
			if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;
			// Branches collapsed inside this one are among its ids, so they move with it and stay in step.
			for (const hid of fold.ids) {
				const n = canvas.nodes.get(hid);
				if (n) moveBy(n, dx, dy);
			}
			moved = true;
		}
		if (moved) forgetBranches(canvas);
		return moved;
	}

	// ---------- Fitting nodes to their text ----------

	private fitTimers = new Map<CanvasNode, number>();

	private growFrames = new Map<CanvasNode, number>();
	/** Nodes grown while typing whose map has not been laid out since. */
	private grown = new Set<CanvasNode>();

	/**
	 * Typing in a mind map node. The node only grows while you type, before the next frame is painted
	 * and with a word of room to spare, so the last word never jumps between lines and the node never
	 * shrinks back and forth. A watch (watchTyping) lays the map out once typing pauses and fits the
	 * node exactly once its editor has closed.
	 */
	private onEditorChanged(view: EditorView) {
		if (!this.settings.autoSize) return;
		const node = this.nodeForEditor(view);
		if (!node || node.canvas.readonly || !node.canvas.getEdgesForNode(node).length) return;
		this.watchTyping(node, 300);
		if (this.growFrames.has(node)) return; // one measure per frame, however many keys
		const win = view.dom.ownerDocument.defaultView ?? window;
		this.growFrames.set(
			node,
			win.requestAnimationFrame(() => {
				this.growFrames.delete(node);
				if (node.isEditing && this.grow(node, view.state.doc.toString())) this.grown.add(node);
			}),
		);
	}

	/**
	 * While a node is being edited: after a pause, grow it if a frame was missed and lay its map out if
	 * it grew. Once the editor has closed: fit the node exactly to its text. Only a timer per edited node.
	 */
	private watchTyping(node: CanvasNode, delay: number) {
		window.clearTimeout(this.fitTimers.get(node));
		this.fitTimers.set(
			node,
			window.setTimeout(() => {
				this.fitTimers.delete(node);
				if (!node.canvas.nodes.has(node.id)) return void this.grown.delete(node);
				if (!node.isEditing) {
					const grew = this.grown.delete(node);
					if (!this.fit(node) && !grew) return;
					if (this.settings.autoLayout && (parentOf(node) || outgoing(node).length)) this.layout(rootOf(node));
					node.canvas.requestSave();
					return;
				}
				const typed = this.typedText(node);
				if (typed !== undefined && this.grow(node, typed)) this.grown.add(node);
				if (this.grown.delete(node)) {
					if (this.settings.autoLayout && (parentOf(node) || outgoing(node).length)) this.layout(rootOf(node));
					node.canvas.requestSave();
				}
				this.watchTyping(node, 500);
			}, delay),
		);
	}

	/** Room left after the text when a node grows while typing, so the next letters fit without a resize. */
	private static readonly typingRoom = 48;
	/** A node grows this close to its edge, before the text reaches it: its glide ends before the letters arrive. */
	private static readonly typingReserve = 24;

	/** Grow a node for text being typed: never narrower or shorter than it is. True if it grew. */
	private grow(node: CanvasNode, text: string): boolean {
		if (node.getData().type !== "text") return false;
		const size = this.measure(node.canvas, text);
		if (!size) return false;
		// Already growing: measure against where it is going, not where the glide has got to.
		const now = motion.target(node) ?? { x: node.x, y: node.y, width: node.width, height: node.height };
		let width = now.width;
		if (size.width + CanvasArbor.typingReserve > width + 0.5)
			width = Math.max(width, size.width, Math.min(size.width + CanvasArbor.typingReserve + CanvasArbor.typingRoom, this.settings.maxWidth));
		const height = Math.max(now.height, size.height);
		if (width - now.width < 1 && height - now.height < 1) return false;
		const y = now.y + (now.height - height) / 2;
		// The width glides; the height changes at once, or a new line would scroll the node for a moment.
		motion.glide(node, { x: node.x, y: node.y, width: node.width, height: node.height }, { x: now.x, y, width, height }, true);
		return true;
	}

	/** Fit a node and, when its size changed, lay its map out again. */
	private refit(node: CanvasNode, text = node.text) {
		if (!node.canvas.nodes.has(node.id) || !this.fit(node, text)) return;
		if (this.settings.autoLayout && (parentOf(node) || outgoing(node).length)) this.layout(rootOf(node));
		node.canvas.requestSave();
	}

	/** What has been typed in a node so far: Canvas writes it to the node only after a pause or when the editor closes. */
	private typedText(node: CanvasNode): string | undefined {
		return node.child?.editor?.cm?.state.doc.toString() ?? node.text;
	}

	/**
	 * Fit a node again once the editor it was just typed in has closed and its text is rendered: a
	 * safety net for a size that could not be read at the moment the key was pressed.
	 */
	private fitLater(node: CanvasNode) {
		if (!this.settings.autoSize) return;
		window.clearTimeout(this.fitTimers.get(node));
		this.fitTimers.set(
			node,
			window.setTimeout(() => {
				this.fitTimers.delete(node);
				if (!node.isEditing) this.refit(node);
			}, 250),
		);
	}

	/** Resize a plain-text node to its text. Returns true if its size changed. */
	fit(node: CanvasNode, text = node.text): boolean {
		if (typeof text !== "string" || node.getData().type !== "text") return false;
		const size = this.measure(node.canvas, text);
		if (!size || (Math.abs(size.width - node.width) < 1 && Math.abs(size.height - node.height) < 1)) return false;
		// Keep the vertical centre, so edges and siblings move as little as possible.
		const y = node.y + (node.height - size.height) / 2;
		node.moveAndResize({ x: node.x, y, width: size.width, height: size.height });
		return true;
	}

	/** Sizes already measured, by maximum width and text: measuring forces the browser to lay the page out. */
	private sizeCache = new Map<string, Size>();

	/**
	 * Size of a text node showing `text`, measured with a hidden copy of the node's own DOM inside the
	 * canvas so the theme's fonts and paddings apply. Null for text this can't measure faithfully.
	 */
	measure(canvas: Canvas, text: string): Size | null {
		const plain = plainText(text);
		if (plain === null) return null;
		// A hidden canvas (background tab, another workspace, a window being restored) has no layout:
		// every width reads 0 and the node would be shrunk to the 80x60 minimum. Measure nothing then.
		if (!canvas.canvasEl.isShown()) return null;
		const key = `${this.settings.maxWidth}\n${plain}`;
		const known = this.sizeCache.get(key);
		if (known) return { ...known };
		const live = this.liveParagraph(canvas);
		const size = live ? this.measureBeside(live, plain) : this.measureDetached(canvas, plain);
		if (size) {
			if (this.sizeCache.size > 5000) this.sizeCache.clear();
			this.sizeCache.set(key, { ...size });
		}
		return size;
	}

	/** measure() with a stand-in node, for a canvas showing no text node to measure beside. */
	private measureDetached(canvas: Canvas, plain: string): Size | null {
		const host = canvas.canvasEl.createDiv({ cls: "canvas-node arbor-measure" });
		try {
			const container = host.createDiv({ cls: "canvas-node-container" });
			// The container is absolutely positioned (so the host itself is always 0x0) and 4000px wide
			// by our CSS: zero here means there is no layout at all.
			if (!container.offsetWidth) return null;
			const preview = container
				.createDiv({ cls: "canvas-node-content markdown-embed" })
				.createDiv({ cls: "markdown-embed-content" })
				.createDiv({ cls: "markdown-preview-view markdown-rendered" });
			const p = preview.createDiv({ cls: "markdown-preview-sizer markdown-preview-section" }).createEl("p", { text: plain || " " });

			const cs = getComputedStyle(preview);
			const padX = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight);
			const border = container.offsetWidth - container.clientWidth || 2;
			const padY = 32; // a one-line node is the native 60px tall

			p.addClass("arbor-measure-natural");
			const natural = p.offsetWidth + 2; // a little slack so the line never wraps from rounding
			p.removeClass("arbor-measure-natural");
			p.addClass("arbor-measure-word");
			const word = p.offsetWidth + 2;
			p.removeClass("arbor-measure-word");
			const contentWidth = this.contentWidth(natural, word, padX + border);
			p.addClass("arbor-measure-wrap");
			p.setCssStyles({ width: `${contentWidth}px` });
			const height = p.offsetHeight;

			return {
				// An empty node stays wide enough to read as a box to type into.
				width: Math.max(plain ? 80 : 120, Math.ceil(contentWidth + padX + border)),
				height: Math.max(60, Math.ceil(height + padY)),
			};
		} finally {
			host.remove();
		}
	}

	/** Words are never split: below the longest word the node grows instead, even past the max width. */
	private contentWidth(natural: number, word: number, chromeX: number): number {
		return Math.max(word, Math.min(natural, Math.max(40, this.settings.maxWidth - chromeX)));
	}

	/**
	 * A paragraph of a text node that is on screen, not being edited and not scrolling. Measuring next to
	 * it gives exactly the font and paddings real nodes use, whatever the theme or Obsidian version.
	 */
	private liveParagraph(canvas: Canvas): { node: CanvasNode; p: HTMLElement } | null {
		for (const node of canvas.nodes.values()) {
			if (node.isEditing || node.getData().type !== "text" || hooks.hidden(node)) continue;
			const p = node.nodeEl.querySelector<HTMLElement>(".markdown-preview-sizer > .el-p > p");
			const view = p?.closest<HTMLElement>(".markdown-preview-view");
			if (!p || !view || !p.offsetWidth || !node.nodeEl.offsetWidth) continue;
			if (view.scrollHeight > view.clientHeight + 1) continue; // a scrollbar would count as padding
			return { node, p };
		}
		return null;
	}

	/** measure() using a hidden paragraph placed beside a real one, so it inherits the real styles. */
	private measureBeside(live: { node: CanvasNode; p: HTMLElement }, plain: string): Size {
		// Everything around the text: node border, content and preview paddings, as rendered right now.
		const chromeX = live.node.nodeEl.offsetWidth - live.p.offsetWidth;
		const probe = (live.p.parentElement as HTMLElement).createEl("p", { text: plain || " " });
		probe.addClass("arbor-probe");
		try {
			probe.addClass("arbor-probe-natural");
			const natural = probe.offsetWidth + 2; // a little slack so the line never wraps from rounding
			probe.removeClass("arbor-probe-natural");
			probe.addClass("arbor-probe-word");
			const word = probe.offsetWidth + 2;
			probe.removeClass("arbor-probe-word");
			const contentWidth = this.contentWidth(natural, word, chromeX);
			probe.addClass("arbor-probe-wrap");
			probe.setCssProps({ "--arbor-probe-width": `${contentWidth}px` });
			const height = probe.offsetHeight;
			return {
				width: Math.max(plain ? 80 : 120, Math.ceil(contentWidth + chromeX)),
				height: Math.max(60, Math.ceil(height + 32)), // a one-line node is the native 60px tall
			};
		} finally {
			probe.remove();
		}
	}

	// ---------- Adding nodes ----------

	private paint(node: CanvasNode, color: string | undefined) {
		if (!color) return;
		if (node.setColor) node.setColor(color);
		else node.setData?.({ ...node.getData(), color });
	}

	add(from: CanvasNode, action: Action) {
		const canvas = from.canvas;
		const typed = this.typedText(from);
		if (from.isEditing) from.blur();
		// A new child of a collapsed branch would be born hidden.
		if (action === "child" && hooks.collapsed(from)) this.expand(from);
		const parent = action === "child" ? from : parentOf(from);
		if (this.settings.autoSize) this.fit(from, typed);
		this.fitLater(from);

		const size = (this.settings.autoSize && this.measure(canvas, "")) || { ...canvas.config.defaultTextNodeDimensions };
		// Which way the new node goes from its parent: a sibling follows `from`, a child its parent's branch.
		const dir: Dir = !parent ? "right" : action === "child" ? this.growDir(from) : dirFrom(parent, from);
		// Start on the right side of the parent, so the arrow never reads as one pointing back.
		const { hGap, vGap } = this.settings;
		let pos: { x: number; y: number };
		if (action === "child") {
			pos = dir === "down" ? { x: from.x, y: from.y + from.height + hGap } : dir === "left" ? { x: from.x - hGap - size.width, y: from.y } : { x: from.x + from.width + hGap, y: from.y };
		} else {
			pos = dir === "down" ? { x: from.x + from.width + vGap, y: from.y } : { x: from.x, y: from.y + from.height + vGap };
		}
		const node = canvas.createTextNode({ pos, size, text: "", focus: false, save: false });
		const inherit = this.settings.inheritColor;
		if (inherit) this.paint(node, from.color);

		if (parent) {
			// The arrow into `from` gives the branch its colour.
			const above = inherit ? parentOf(from) : null;
			const color = (above && branchEdgeBetween(above, from)?.getData().color) || undefined;
			this.linkChild(parent, node, dir, color);
		}

		if (parent && this.settings.autoLayout) {
			const root = rootOf(parent);
			const after = action === "sibling" ? from : null;
			if (parent === root) this.addBranch(root, node, after);
			else this.layout(root, { insert: { node, after } });
		} else {
			this.placeFreely(node, from, action, dir);
		}

		canvas.requestSave();
		// Focus after the current key event has finished, or the old editor keeps it.
		window.setTimeout(() => {
			// Same steps as the native createTextNode({ focus: true }): the editor only exists once rendered.
			node.attach();
			node.render();
			canvas.selectOnly(node);
			node.startEditing();
			canvas.panIntoView(node.getBBox());
		}, 0);
	}

	/** A branch arrow from `parent` to `child`, on the sides for `dir`. */
	private linkChild(parent: CanvasNode, child: CanvasNode, dir: Dir, color: string | undefined) {
		const [fromSide, toSide] = SIDE_PAIR[dir];
		parent.canvas.importData({ nodes: [], edges: [{ id: randomId(), fromNode: parent.id, fromSide, toNode: child.id, toSide, ...(color ? { color } : {}) }] });
		forgetBranches(parent.canvas);
	}

	/** Without auto layout: put the node next to its relatives, then step down past anything in the way. */
	private placeFreely(node: CanvasNode, from: CanvasNode, action: Action, dir: Dir = "right") {
		const { hGap, vGap } = this.settings;
		const inTheWay = (x: number, y: number) =>
			node.canvas.getIntersectingNodes(bboxOf({ x, y, width: node.width, height: node.height })).filter((n) => n !== node && !isGroup(n) && !hooks.hidden(n));
		let x: number;
		let y: number;
		if (dir === "down") {
			// Downward map: children in a row under the parent, siblings to the right; step right past anything in the way.
			x = action === "child" ? from.x : from.x + from.width + vGap;
			y = action === "child" ? from.y + from.height + hGap : from.y;
			for (let i = 0; i < 200; i++) {
				const hits = inTheWay(x, y);
				if (!hits.length) break;
				x = Math.max(...hits.map((n) => n.x + n.width)) + vGap;
			}
			node.moveAndResize({ x, y, width: node.width, height: node.height });
			return;
		}
		const tree = buildTree(from);
		if (action === "child") {
			const siblings = (tree.get(from) ?? []).filter((c) => c !== node);
			x = dir === "left" ? from.x - hGap - node.width : from.x + from.width + hGap;
			y = siblings.length ? subtreeBottom(siblings[siblings.length - 1], tree) + vGap : from.y + (from.height - node.height) / 2;
		} else {
			x = from.x;
			y = subtreeBottom(from, tree) + vGap;
		}
		for (let i = 0; i < 200; i++) {
			const hits = inTheWay(x, y);
			if (!hits.length) break;
			y = Math.max(...hits.map((n) => n.y + n.height)) + vGap;
		}
		node.moveAndResize({ x, y, width: node.width, height: node.height });
	}

	// ---------- Layout ----------

	/** A node's size in the layout frame (see layout.ts): across the page for a downward map. */
	private sizer(down: boolean): (n: CanvasNode) => NodeSize {
		// Extra distance from a parent to its children, so the widest label on their arrows fits in between.
		const rooms = new Map<CanvasNode, number>();
		const room = (n: CanvasNode): number => {
			const parent = parentOf(n);
			if (!parent) return 0;
			let r = rooms.get(parent);
			if (r === undefined) {
				r = 0;
				for (const k of outgoing(parent, true)) r = Math.max(r, this.labelRoom(branchEdgeBetween(parent, k), down));
				rooms.set(parent, r);
			}
			return r;
		};
		return down
			? (n) => ({ su: n.height, sv: n.width, pre: 0, lead: labelSpace(n) + room(n) })
			: (n) => ({ su: n.width, sv: n.height, pre: labelSpace(n), lead: room(n) });
	}

	/** How much longer than the normal gap an arrow has to be for its label to fit, with some air on both sides. */
	private labelRoom(edge: CanvasEdge | undefined, down: boolean): number {
		const el = edge?.labelElement?.textareaEl ?? edge?.labelElement?.wrapperEl;
		if (!el) return 0;
		const size = down ? el.offsetHeight : el.offsetWidth;
		if (!size) return 0;
		// Canvas scales labels up as it zooms out, to keep them readable: go back to their size at 100%.
		const zoom = parseFloat(getComputedStyle(el).getPropertyValue("--zoom-multiplier")) || 1;
		return Math.max(0, Math.ceil(size / zoom + LABEL_AIR * 2 - this.settings.hGap));
	}

	private shapeOptions(down: boolean) {
		const { hGap, vGap, compact } = this.settings;
		return { hGap, sibGap: down ? Math.max(20, vGap * 2) : vGap, compact };
	}

	/**
	 * Lay out a whole map around its root, which never moves. The structure is read from the map unless
	 * `groups` says explicitly which root branches go which way (balancing, switching structure).
	 * Returns the map's tree, siblings in the order they were laid out.
	 */
	layout(
		root: CanvasNode,
		opts: { insert?: { node: CanvasNode; after: CanvasNode | null }; groups?: { dir: Dir; kids: CanvasNode[] }[]; route?: boolean; tree?: Tree } = {},
	): Tree {
		const canvas = root.canvas;
		const tree = opts.tree ?? buildTree(root);
		let groups = opts.groups;
		// Siblings in reading order: left to right in a downward map, top to bottom otherwise.
		const structure = groups ? (groups.some((g) => g.dir === "down") ? "down" : "both") : opts.tree ? structureOf(root, tree) : readingOrder(root, tree);

		const insert = opts.insert;
		if (insert) {
			for (const kids of tree.values()) {
				const i = kids.indexOf(insert.node);
				if (i < 0) continue;
				kids.splice(i, 1);
				const at = insert.after ? kids.indexOf(insert.after) : -1;
				if (at >= 0) kids.splice(at + 1, 0, insert.node);
				else kids.push(insert.node);
			}
		}

		const rootKids = tree.get(root) ?? [];
		if (!groups) {
			if (structure === "down") groups = [{ dir: "down", kids: rootKids }];
			else if (structure === "right") groups = [{ dir: "right", kids: rootKids }];
			else {
				groups = [
					{ dir: "right", kids: rootKids.filter((k) => center(k) >= center(root)) },
					{ dir: "left", kids: rootKids.filter((k) => center(k) < center(root)) },
				];
			}
		}

		const kidsOf = (n: CanvasNode) => tree.get(n) ?? [];
		const dirs = new Map<CanvasNode, Dir>();
		for (const g of groups) {
			if (!g.kids.length) continue;
			const down = g.dir === "down";
			const rel = new Map<CanvasNode, Offset>();
			shapeOf(root, g.kids, kidsOf, this.sizer(down), this.shapeOptions(down), rel);
			for (const [n, p] of positions(g.kids, kidsOf, rel)) {
				let x: number;
				let y: number;
				if (down) {
					x = root.x + p.v;
					y = root.y + p.u;
				} else if (g.dir === "left") {
					x = root.x + root.width - p.u - n.width;
					y = root.y + p.v;
				} else {
					x = root.x + p.u;
					y = root.y + p.v;
				}
				if (Math.abs(n.x - x) > 0.5 || Math.abs(n.y - y) > 0.5) n.moveAndResize({ x, y, width: n.width, height: n.height });
				dirs.set(n, g.dir);
			}
		}
		this.straightenEdges(canvas, tree, dirs);
		this.syncFolds(canvas);
		if (opts.route !== false && this.settings.linkArrows && this.settings.routeLinks) this.routeLinks(canvas, new Set(tree.keys()));
		this.zonesSoon(canvas);
		return tree;
	}

	/** Height (or width, downward) a root branch takes, with everything below it. */
	private branchSpan(k: CanvasNode, tree: Tree, down: boolean): number {
		const kidsOf = (n: CanvasNode) => tree.get(n) ?? [];
		return span(shapeOf(k, kidsOf(k), kidsOf, this.sizer(down), this.shapeOptions(down), new Map()));
	}

	/**
	 * Lay a map out with a new branch of its central node. Branches run clockwise: down the right
	 * side, then up the left side. The new one comes right after the sibling it was added from, or
	 * last; on the left that is above, so the newest branch of a balanced map sits top left.
	 */
	private addBranch(root: CanvasNode, node: CanvasNode, after: CanvasNode | null) {
		const tree = buildTree(root);
		if (structureOf(root, tree) === "down") {
			this.layout(root, { insert: { node, after } });
			return;
		}
		const onLeft = (k: CanvasNode) => center(k) < center(root);
		const balanced = this.balances(root, tree);
		const order = clockwise(root, (tree.get(root) ?? []).filter((k) => k !== node));
		const at = after ? order.indexOf(after) : -1;
		if (at >= 0) order.splice(at + 1, 0, node);
		else if (balanced || onLeft(node)) order.push(node);
		else order.splice(order.filter((k) => !onLeft(k)).length, 0, node); // last on the right side
		if (balanced) {
			this.balance(root, tree, true, order);
			return;
		}
		// Below the threshold every branch keeps its side.
		this.layout(root, {
			tree,
			groups: [
				{ dir: "right", kids: order.filter((k) => !onLeft(k)) },
				{ dir: "left", kids: order.filter(onLeft).reverse() },
			],
		});
	}

	/** Whether a map is one this plugin keeps balanced: enough central branches, and not a downward map. */
	private balances(root: CanvasNode, tree: Tree): boolean {
		const n = this.settings.balanceFrom;
		return n > 0 && (tree.get(root) ?? []).length >= n && structureOf(root, tree) !== "down";
	}

	/**
	 * Spread the root branches over both sides, keeping their clockwise order (down the right side,
	 * then up the left one, so the last branch is top left) and evening out the two heights. When two
	 * splits are as even, the right side gets the extra branch.
	 */
	balance(root: CanvasNode, tree = buildTree(root), route = true, order = clockwise(root, tree.get(root) ?? [])) {
		if (order.length < 2) {
			this.layout(root, { tree, route });
			return;
		}
		const spans = order.map((k) => this.branchSpan(k, tree, false));
		const total = spans.reduce((a, b) => a + b, 0);
		let best = 1;
		let bestDiff = Infinity;
		let acc = 0;
		for (let k = 1; k < order.length; k++) {
			acc += spans[k - 1];
			const diff = Math.abs(acc - (total - acc));
			if (diff <= bestDiff + 0.5) {
				bestDiff = Math.min(diff, bestDiff);
				best = k;
			}
		}
		this.layout(root, {
			tree,
			route,
			groups: [
				{ dir: "right", kids: order.slice(0, best) },
				{ dir: "left", kids: order.slice(best).reverse() },
			],
		});
	}

	/** Switch a map to one structure, keeping the branches' clockwise order. */
	restructure(root: CanvasNode, to: "right" | "down") {
		const tree = buildTree(root);
		const kids = tree.get(root) ?? [];
		const order = structureOf(root, tree) === "down" ? [...kids].sort((a, b) => a.x - b.x) : clockwise(root, kids);
		this.layout(root, { groups: [{ dir: to, kids: order }] });
	}

	/** Which way new children of `node` grow: its branch's side, or the shorter side for a new root branch. */
	private growDir(node: CanvasNode): Dir {
		const root = rootOf(node);
		const tree = buildTree(root);
		const structure = structureOf(root, tree);
		if (structure === "down") return "down";
		if (structure === "right") return "right";
		if (node === root) {
			const kids = tree.get(root) ?? [];
			const reach = (side: CanvasNode[]) => side.reduce((a, k) => a + this.branchSpan(k, tree, false) + this.settings.vGap, 0);
			const right = kids.filter((k) => center(k) >= center(root));
			const left = kids.filter((k) => center(k) < center(root));
			return reach(left) < reach(right) ? "left" : "right";
		}
		return sideOf(node, root);
	}

	/**
	 * Reattach links (arrows that aren't branches) to the pair of sides whose curve crosses the fewest
	 * other nodes, then is shortest. The side pairs branches use stay reserved for them, so a link never turns into one.
	 * With `only`, just the links touching those nodes.
	 */
	routeLinks(canvas: Canvas, only?: Set<CanvasNode>) {
		const branchSet = new Set(branchEdges(canvas).values());
		let boxes: { node: CanvasNode; box: BBox }[] | null = null;
		const changed: unknown[] = [];
		for (const e of canvas.edges.values()) {
			const a = e.from.node;
			const b = e.to.node;
			if (branchSet.has(e) || !a || !b || a === b || isGroup(a) || isGroup(b) || hooks.hidden(a) || hooks.hidden(b)) continue;
			if (only && !only.has(a) && !only.has(b)) continue;
			// Most canvases have no links at all: only then is nothing gathered.
			boxes ??= [...canvas.nodes.values()].filter((n) => !isGroup(n) && !hooks.hidden(n)).map((node) => ({ node, box: bboxOf(node) }));
			const reach = linkReach(a, b);
			const boxA = bboxOf(a);
			const boxB = bboxOf(b);
			const near = boxes.filter((o) => o.node !== a && o.node !== b && overlaps(o.box, reach, 0));
			const score = (fs: Side, ts: Side) => {
				const pts = edgeCurve(a, fs, b, ts);
				let hits = 0;
				for (const o of near) if (pts.some((p) => inBox(p, o.box, 6))) hits++;
				// Curling back through its own ends is as bad as crossing a node.
				const inner = pts.slice(3, -3);
				if (inner.some((p) => inBox(p, boxA, -2))) hits++;
				if (inner.some((p) => inBox(p, boxB, -2))) hits++;
				let len = 0;
				for (let i = 1; i < pts.length; i++) len += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
				return hits * 1e6 + len;
			};
			const current = SIDES.includes(e.from.side as Side) && SIDES.includes(e.to.side as Side) && !isBranchLook(e.from.side, e.to.side)
				? score(e.from.side as Side, e.to.side as Side)
				: Infinity;
			let best: [Side, Side] | null = null;
			let bestScore = Infinity;
			for (const fs of SIDES) {
				for (const ts of SIDES) {
					if (isBranchLook(fs, ts)) continue;
					const sc = score(fs, ts);
					if (sc < bestScore) {
						bestScore = sc;
						best = [fs, ts];
					}
				}
			}
			// Keep the current sides unless the new ones are clearly better, so links don't flicker.
			if (!best || bestScore >= current - 20) continue;
			changed.push({ ...e.getData(), fromSide: best[0], toSide: best[1] });
		}
		if (changed.length) {
			canvas.importData({ nodes: [], edges: changed });
			forgetBranches(canvas);
		}
	}

	/**
	 * Tidy the whole canvas: every tree is laid out again with its edges running right → left,
	 * trees are pushed apart so they don't overlap, and loose nodes sitting on top of a tree are moved below it.
	 */
	tidy(canvas: Canvas) {
		if (canvas.readonly) return;
		// With nodes selected, only their mind maps; with nothing (or only zones), the whole canvas.
		const picked = new Set<CanvasNode>();
		for (const id of this.selectedIds(canvas)) {
			const node = canvas.nodes.get(id);
			const root = node && rootOf(node);
			if (root && (outgoing(root).length || hooks.collapsed(root))) picked.add(root);
		}
		if (picked.size) return this.tidyMaps(canvas, [...picked]);
		const { vGap } = this.settings;
		const gap = vGap * 3;

		// Trees and loose nodes only make way for what shares their zone (group), so tidying never
		// pushes a node out of the zone it is in.
		const zoneOf = zones.zoneIds(canvas);
		const trees: CanvasNode[][] = [];
		const treeZones: (string | undefined)[] = [];
		for (const root of this.roots(canvas)) {
			const tree = buildTree(root);
			if (this.settings.autoSize) for (const n of tree.keys()) this.fit(n);
			// Links are routed once, below, when every tree is in its final place.
			if (this.balances(root, tree)) this.balance(root, tree, false);
			else this.layout(root, { route: false });
			trees.push([...tree.keys()]);
			treeZones.push(zoneOf.get(root.id));
		}

		// Trees, top to bottom: push each one down until it clears the ones already placed.
		const placed: BBox[] = [];
		const placedZones: (string | undefined)[] = [];
		for (const [i, members] of trees.entries()) {
			let box = unionBox(members);
			for (;;) {
				const hit = placed.find((p, j) => placedZones[j] === treeZones[i] && overlaps(p, box, gap));
				if (!hit) break;
				const dy = hit.maxY + gap - box.minY;
				members.forEach((n) => moveBy(n, 0, dy));
				box = unionBox(members);
			}
			placed.push(box);
			placedZones.push(treeZones[i]);
		}
		this.syncFolds(canvas);
		if (this.settings.linkArrows && this.settings.routeLinks) this.routeLinks(canvas);

		// Loose nodes (no edges at all) that ended up under a tree go below everything.
		const inTree = new Set(trees.flat());
		const bottoms = new Map<string | undefined, number>();
		placed.forEach((b, j) => bottoms.set(placedZones[j], Math.max(bottoms.get(placedZones[j]) ?? -Infinity, b.maxY)));
		for (const n of canvas.nodes.values()) {
			if (inTree.has(n) || isGroup(n) || hooks.hidden(n) || canvas.getEdgesForNode(n).length) continue;
			const zone = zoneOf.get(n.id);
			const box = bboxOf(n);
			const under = placed.filter((p, j) => placedZones[j] === zone && overlaps(p, box, 0));
			if (!under.length) continue;
			n.moveAndResize({ x: Math.min(...under.map((p) => p.minX)), y: (bottoms.get(zone) ?? 0) + gap, width: n.width, height: n.height });
			bottoms.set(zone, n.y + n.height);
		}
		// Zone maps are balanced like mind maps (Canvas Pensum looks after its own canvas).
		if (!this.pensumOwns(canvas) && zones.balanceMaps(canvas, this.settings.balanceFrom)) this.afterZones(canvas);
		this.zonesSoon(canvas);
		canvas.requestSave();
	}

	/** Tidy for the selected maps only: each is laid out again (balanced if it should be); nothing else moves. */
	private tidyMaps(canvas: Canvas, roots: CanvasNode[]) {
		for (const root of roots) {
			const tree = buildTree(root);
			if (this.settings.autoSize) for (const n of tree.keys()) this.fit(n);
			if (this.balances(root, tree)) this.balance(root, tree, false);
			else this.layout(root, { route: false });
		}
		this.syncFolds(canvas);
		if (this.settings.linkArrows && this.settings.routeLinks) this.routeLinks(canvas);
		this.zonesSoon(canvas);
		canvas.requestSave();
	}

	/** Branch arrows follow their direction: right to left, left to right on the left half, bottom to top downward. */
	private straightenEdges(canvas: Canvas, tree: Tree, dirs: Map<CanvasNode, Dir>) {
		const branches = hooks.linkArrows() ? branchEdges(canvas) : null;
		const changed: unknown[] = [];
		for (const [parent, kids] of tree) {
			if (!kids.length) continue;
			const mine = new Set(kids);
			for (const e of canvas.getEdgesForNode(parent)) {
				if (e.from.node !== parent || !mine.has(e.to.node)) continue;
				if (branches && branches.get(e.to.node) !== e) continue; // links keep their sides
				const [fromSide, toSide] = SIDE_PAIR[dirs.get(e.to.node) ?? "right"];
				if (e.from.side === fromSide && e.to.side === toSide) continue;
				changed.push({ ...e.getData(), fromSide, toSide });
			}
		}
		if (changed.length) {
			canvas.importData({ nodes: [], edges: changed });
			forgetBranches(canvas);
		}
	}

	// ---------- Markdown lists ----------

	/** What "Copy map as Markdown list" starts from: the selected node, or every map on the canvas. */
	private outlineTops(canvas: Canvas): CanvasNode[] {
		const node = this.selectedNode(canvas);
		return node ? [node] : this.roots(canvas);
	}

	private outlineText(node: CanvasNode, canvasPath: string): string {
		const d = node.getData();
		if (d.type === "text") return (node.text ?? d.text ?? "").trim();
		if (node.file) return `[[${this.app.metadataCache.fileToLinktext(node.file, canvasPath)}]]`;
		return (d.url ?? d.file ?? d.label ?? "").trim();
	}

	private async copyOutline(canvas: Canvas) {
		const s = t();
		const path = this.viewOf(canvas)?.file?.path ?? "";
		this.syncFolds(canvas);
		// Collapsed branches are part of the map: everything is listed.
		const items = this.outlineTops(canvas).map((top) => {
			const tree = buildTree(top, true);
			const root = rootOf(top);
			if (structureOf(root, root === top ? tree : buildTree(root)) === "down") for (const kids of tree.values()) kids.sort((a, b) => a.x - b.x || a.y - b.y);
			const item = (n: CanvasNode): OutlineItem => ({ text: this.outlineText(n, path), children: (tree.get(n) ?? []).map(item) });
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
	private async pasteOutline(canvas: Canvas) {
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
		const parent = this.singleSelected(canvas);
		if (parent?.isEditing) parent.blur();
		if (parent && hooks.collapsed(parent)) this.expand(parent);

		const { hGap, vGap, autoSize, inheritColor } = this.settings;
		const edges: unknown[] = [];
		const made: CanvasNode[] = [];
		// Siblings are ordered by where they sit, so every new node starts a little further along than the one before.
		let seq = 0;
		const make = (item: OutlineItem, from: CanvasNode | null, dir: Dir, start: { x: number; y: number }): CanvasNode => {
			const size = (autoSize && this.measure(canvas, item.text)) || { ...canvas.config.defaultTextNodeDimensions };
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
				if (inheritColor) this.paint(node, from.color);
			}
			for (const child of item.children) make(child, node, dir, pos);
			return node;
		};

		let tops: CanvasNode[];
		if (parent) {
			const dir = this.growDir(parent);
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
			this.layout(rootOf(parent));
		} else {
			// One map per top-level item, stacked from the middle of the view down.
			let top = tops[0].y;
			for (const root of tops) {
				const members = [...this.layout(root).keys()];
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

	// ---------- Canvas keys (claimKeys) and the Tidy button in the canvas controls ----------

	private claimedKeys = new Map<CanvasView, KeymapEventHandler[]>();

	/**
	 * Keys Obsidian hands out before any plugin listener sees them, claimed in the canvas view's own
	 * scope, which is asked first. Mod+F belongs to "Search current file". Shift+arrow is Canvas's
	 * own (a bigger nudge of the selection): a scope gives a key to its first handler only, so ours
	 * go in front and pass the key on to the native one when it is not for a mind map node.
	 */
	private claimKeys(view: CanvasView): KeymapEventHandler[] {
		const scope = view.scope;
		if (!scope) return [];
		const handlers = [
			scope.register(["Mod"], "f", () => {
				this.openSearch(view);
				return false;
			}),
		];
		// Move to zone. A scope runs only the first handler registered for a key, and Canvas Pensum
		// registers this one too (for its own canvas): whichever gets it hands over to the other.
		if (this.settings.zoneKey) {
			handlers.push(scope.register(["Mod", "Shift"], "m", () => (this.zoneKey() || this.pensum()?.zoneKey?.() ? false : undefined)));
		}
		const keys = (scope as unknown as { keys?: ScopeKey[] }).keys;
		if (!Array.isArray(keys)) return handlers;
		for (const key of ARROWS) {
			const native = keys.find((k) => k.key === key && k.modifiers === "Shift");
			const handler = scope.register(["Shift"], key, (evt, ctx) => {
				if (view.canvas && this.onArrow(evt, view.canvas)) return false;
				return native?.func(evt, ctx);
			});
			const i = keys.indexOf(handler as unknown as ScopeKey);
			if (i > 0) keys.unshift(...keys.splice(i, 1));
			handlers.push(handler);
		}
		return handlers;
	}

	private addTidyButtons() {
		// Forget canvases that have been closed, so their views (and everything they hold) can be freed.
		const views = this.canvasViews();
		const open = new Set(views);
		for (const [view, handlers] of this.claimedKeys) {
			if (open.has(view)) continue;
			for (const handler of handlers) view.scope?.unregister(handler);
			this.claimedKeys.delete(view);
		}
		for (const [view, search] of this.searches) if (!open.has(view)) search.close(false);
		for (const view of views) {
			if (view.scope && !this.claimedKeys.has(view)) this.claimedKeys.set(view, this.claimKeys(view));
			const controls = view.containerEl.querySelector(".canvas-controls");
			if (!view.canvas || !controls || controls.querySelector(".arbor-tidy")) continue;
			const group = createDiv({ cls: "canvas-control-group mod-raised arbor-tidy" });
			const searchItem = group.createDiv({ cls: "canvas-control-item" });
			setIcon(searchItem, "search");
			setTooltip(searchItem, `${t().searchTip} (${usesCmd() ? "⌘" : "Ctrl+"}F)`, { placement: "left" });
			searchItem.addEventListener("click", () => this.openSearch(view));
			const item = group.createDiv({ cls: "canvas-control-item" });
			setIcon(item, tidyIcon());
			setTooltip(item, t().tidyTip, { placement: "left" });
			item.addEventListener("click", () => this.tidy(view.canvas));
			// After the zoom group, before undo / redo.
			const anchor = controls.children[2] ?? null;
			controls.insertBefore(group, anchor);
		}
	}

	// ---------- Search ----------

	searches = new Map<CanvasView, CanvasSearch>();

	openSearch(view: CanvasView) {
		let search = this.searches.get(view);
		if (!search) {
			search = new CanvasSearch(
				this.app,
				view,
				() => this.searches.delete(view),
				(node) => {
					if (!view.canvas.readonly) this.reveal(node);
				},
			);
			this.searches.set(view, search);
		}
		search.open();
	}

	// ---------- Renaming attachments pasted into a canvas ----------
	// Paste Image Rename only looks at Markdown views, so in a canvas it gives up ("No active file found").

	private onFileCreated(file: TAbstractFile) {
		if (!this.settings.renamePasted || !(file instanceof TFile)) return;
		if (file.extension === "md" || file.extension === "canvas") return;
		if (Date.now() - file.stat.ctime > 1000) return;
		const view = this.activeCanvasView();
		if (!view?.file) return;
		void this.renameIfUsedBy(file, view.canvas, view.file);
	}

	private async renameIfUsedBy(file: TFile, canvas: Canvas, canvasFile: TFile) {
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
		if (file.path !== originalPath || this.app.vault.getAbstractFileByPath(originalPath) !== file) return; // someone else moved it

		const target = this.uniquePath(file, canvasFile.basename);
		const s = t();
		try {
			await this.app.fileManager.renameFile(file, target);
		} catch (e) {
			console.error("[canvas-arbor]", e);
			new Notice(`${s.renameFailed}: ${file.name}`);
			return;
		}
		deadline = Date.now() + 5000;
		while (this.app.vault.getAbstractFileByPath(target) !== file) {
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
	private uniquePath(file: TFile, stem: string): string {
		const folder = file.parent && !file.parent.isRoot() ? file.parent.path + "/" : "";
		for (let i = 0; ; i++) {
			const name = `${stem}${i ? `-${i}` : ""}.${file.extension}`;
			const path = normalizePath(folder + name);
			const sameName = this.app.metadataCache.getFirstLinkpathDest(name, "");
			if ((!sameName || sameName === file) && !this.app.vault.getAbstractFileByPath(path)) return path;
		}
	}

	// ---------- Copying an image node (desktop only) ----------

	/**
	 * Puts the image on the clipboard as PNG — the one image type the clipboard API takes — so a paste
	 * anywhere gets the full-size picture. PNGs go as they are; other formats are decoded and re-encoded.
	 */
	private async copyImage(file: TFile) {
		const s = t();
		try {
			const png = await this.toPng(file);
			await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
			new Notice(s.copied);
		} catch (e) {
			console.error("[canvas-arbor] copy failed", e);
			new Notice(s.copyFailed);
		}
	}

	/** Decoded from the file's bytes, not the <img> on the page: that one taints a canvas and refuses to export. */
	private async toPng(file: TFile): Promise<Blob> {
		const ext = file.extension.toLowerCase();
		const bytes = await this.app.vault.readBinary(file);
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

	// ---------- Buttons on the selected node ----------

	private patchMenuFromOpenCanvas() {
		if (this.restoreMenu) return;
		for (const view of this.canvasViews()) {
			if (view.canvas?.menu) {
				this.patchMenu(view.canvas.menu);
				return;
			}
		}
	}

	/** Wraps the selection menu's render, shared by every canvas. Other plugins may wrap it too, in any order. */
	private patchMenu(menu: CanvasMenu) {
		const decorate = (m: CanvasMenu) => this.decorateMenu(m);
		const unpatch = around(Object.getPrototypeOf(menu) as CanvasMenu, {
			render(next) {
				return function (this: CanvasMenu, ...args: unknown[]): unknown {
					const result: unknown = next.call(this, ...args);
					try {
						decorate(this);
					} catch (e) {
						console.error("[canvas-arbor]", e);
					}
					return result;
				};
			},
		});
		this.restoreMenu = () => {
			unpatch();
			for (const view of this.canvasViews()) view.canvas?.wrapperEl.querySelectorAll(".arbor-node-button").forEach((el) => el.remove());
		};
		menu.render(true);
	}

	/** Runs whenever the canvas redraws its selection menu, i.e. whenever the selection changes. */
	private decorateMenu(menu: CanvasMenu) {
		const canvas = menu.canvas;
		const node = canvas.isDragging ? null : this.singleSelected(canvas);
		const folded = !!node && hooks.collapsed(node);
		const canFold = folded || (!!node && outgoing(node).length > 0);
		canvas.wrapperEl.querySelectorAll(".arbor-node-button").forEach((el) => {
			// The collapse button is drawn again when the branch opens or closes.
			if (!node || el.parentElement !== node.nodeEl || (el.hasClass("arbor-fold") && (el.hasClass("is-folded") !== folded || !canFold))) el.remove();
		});
		if (!node) return;
		const s = t();
		const make = (cls: string, icon: string, tip: string, placement: "right" | "bottom" | "top", run: () => void) => {
			if (node.nodeEl.querySelector(`:scope > .${cls.split(" ").pop()}`)) return;
			const btn = node.nodeEl.createDiv({ cls: `arbor-node-button ${cls}`, attr: { role: "button" } });
			setIcon(btn, icon);
			setTooltip(btn, tip, { placement });
			// Keep the canvas from treating these as a drag, a selection change or a double-click on the node.
			for (const type of ["pointerdown", "mousedown", "dblclick"]) btn.addEventListener(type, (evt) => evt.stopPropagation());
			btn.addEventListener("click", (evt) => {
				evt.stopPropagation();
				run();
			});
		};
		make("arbor-add arbor-add-child", "plus", s.childTip, "right", () => this.add(node, "child"));
		make("arbor-add arbor-add-sibling", "plus", s.siblingTip, "bottom", () => this.add(node, "sibling"));
		if (folded) make("arbor-add is-folded arbor-fold", "chevrons-up-down", s.expandTip, "top", () => this.expand(node));
		else if (canFold) make("arbor-add arbor-fold", "chevrons-down-up", s.collapseTip, "top", () => this.collapse(node));
		const file = node.file;
		if (file && IMAGE_EXTENSIONS.has(file.extension.toLowerCase())) {
			make("arbor-copy", "copy", s.copyTip, "top", () => void this.copyImage(file));
		}
	}
}

/** The canvas an operation works on, from its arguments: a canvas, or a node of it. */
function canvasIn(args: unknown[]): Canvas | null {
	for (const a of args) {
		if (!a || typeof a !== "object") continue;
		if ((a as Canvas).nodes instanceof Map) return a as Canvas;
		const canvas = (a as Partial<CanvasNode>).canvas;
		if (canvas?.nodes instanceof Map) return canvas;
	}
	return null;
}
