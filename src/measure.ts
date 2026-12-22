// How big a text node has to be for its text, read from the page with the theme's own fonts.

import type { Canvas, CanvasNode } from "./canvas";
import { plainText } from "./text";
import { hooks } from "./tree";

export interface Size { width: number; height: number }

export class Measurer {
	constructor(private maxWidth: () => number) {}

	/** Forget every size: the fonts, the theme or the maximum width changed. */
	clear() {
		this.cache.clear();
	}

	/** Sizes already measured, by maximum width and text: measuring forces the browser to lay the page out. */
	private cache = new Map<string, Size>();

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
		const key = `${this.maxWidth()}\n${plain}`;
		const known = this.cache.get(key);
		if (known) return { ...known };
		const live = this.liveParagraph(canvas);
		const size = live ? this.measureBeside(live, plain) : this.measureDetached(canvas, plain);
		if (size) {
			if (this.cache.size > 5000) this.cache.clear();
			this.cache.set(key, { ...size });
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
		return Math.max(word, Math.min(natural, Math.max(40, this.maxWidth() - chromeX)));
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
}
