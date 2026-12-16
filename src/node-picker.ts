// Pick a node of the canvas by its text: where "Move node under another node…" sends the selection.
import { type App, FuzzySuggestModal } from "obsidian";
import type { CanvasNode } from "./canvas";
import { t } from "./i18n";

export class NodePicker extends FuzzySuggestModal<CanvasNode> {
	constructor(
		app: App,
		private nodes: CanvasNode[],
		private name: (node: CanvasNode) => string,
		private onPick: (node: CanvasNode) => void,
	) {
		super(app);
		const s = t();
		this.setPlaceholder(s.moveUnderPlaceholder);
		this.emptyStateText = s.moveUnderEmpty;
	}

	getItems(): CanvasNode[] {
		return this.nodes;
	}

	getItemText(node: CanvasNode): string {
		return this.name(node);
	}

	onChooseItem(node: CanvasNode): void {
		this.onPick(node);
	}
}
