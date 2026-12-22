// Dragging a node (or a zone) over another and holding it there, to make it a child of that one.
// Only the pointer's side of it: what moves where is `moveUnder` in main.ts.

import type { Canvas, CanvasNode } from "./canvas";
import type CanvasArbor from "./main";
import * as motion from "./motion";
import { hooks, isGroup, isNode } from "./tree";
import * as zones from "./zones";

/** The app's real window (see CLAUDE.md: the global `window` may be another object). Set on load. */
let appWin: Window = window;
export const setAppWin = (win: Window) => {
	appWin = win;
};

/** Steps of a drag, in the console, when `window.arborDebug = true` is typed there. */
export const debug = (...args: unknown[]) => {
	if ((appWin as unknown as { arborDebug?: boolean }).arborDebug) console.debug("Canvas Arbor", ...args);
};

/** How long a dragged node must stay over another before letting go makes it a child of that one. */
const DROP_DELAY = 500;

export class DragToParent {
	constructor(private plugin: CanvasArbor) {}

	/**
	 * The pointer pressed on a canvas: where (to tell a drag from a click), what it drags once
	 * Canvas has started moving it, the node under the pointer, and whether that one has lit up.
	 */
	drop: {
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

	move(evt: PointerEvent) {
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
			const canvas = this.plugin.canvasViews().find((v) => v.canvas?.isDragging && !v.canvas.readonly)?.canvas;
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
	end(apply: boolean) {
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
					const arrange = !this.plugin.pensumOwns(canvas);
					let changed = false;
					for (const z of moving.nodes) changed = zones.reparentZone(canvas, z, target, this.plugin.settings.balanceFrom, arrange) || changed;
					if (changed) this.plugin.zonesChanged(canvas);
				} else {
					this.plugin.moveUnder(moving.nodes, target);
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
			if (moving.zones ? zones.canJoinZone(canvas, moving.nodes, n) : this.plugin.branchesFor(moving.nodes, n).length) return n;
		}
		return null;
	}

	/** The pointer went down on the canvas: what moves from here on is a drag. */
	start(canvas: Canvas, evt: PointerEvent) {
		this.drop = { canvas, x: evt.clientX, y: evt.clientY, started: false, moving: null, target: null, ready: false, timer: 0 };
	}
}
