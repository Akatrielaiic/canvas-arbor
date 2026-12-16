// What the zone tests share: a layout, lookups and checks on where nodes sit.
import { expect } from "vitest";
import { type CanvasData, type CanvasNode, type Layout, tidyZones } from "../src/zone-engine";

export const layout: Layout = { cardWidth: 400, cardHeight: 400, gap: 40, columns: 2 };
export const at = (data: CanvasData, id: string) => data.nodes.find((n) => n.id === id)!;
export const box = (data: CanvasData, id: string) => [at(data, id).x, at(data, id).y, at(data, id).width, at(data, id).height];
export const overlap = (a: CanvasNode, b: CanvasNode) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
export const contains = (zone: CanvasNode, n: CanvasNode) =>
	n.x >= zone.x && n.y >= zone.y && n.x + n.width <= zone.x + zone.width && n.y + n.height <= zone.y + zone.height;

/** Running `again` (by default a tidy) changes nothing: the engine has settled. */
export const unchanged = (data: CanvasData, again: (data: CanvasData) => unknown = (d) => tidyZones(d, layout)) => {
	const before = JSON.stringify(data);
	again(data);
	expect(JSON.stringify(data)).toBe(before);
};
