# Changelog

## 0.15.11

- The code is split into smaller files. Nothing changes in use.

## 0.15.10

- Fixed: a drag let go outside the canvas (over the sidebar, another tab, outside the window) wasn't noticed, so the node under it could stay lit and a zone change could be lost. The nodes now stay where the drag left them, under no other node.
- The zone code shared with Canvas Pensum places many cards faster.

## 0.15.9

- **A node moved under another loses every arrow in.** The nodes that pointed at it (its parent, and any other) stay where they are, without the arrow; the node keeps its children and comes with them. Its one arrow in is the new parent's.
- Fixed, along the lines of 0.15.5–0.15.7: Arbor's rows in the canvas help (the **?**), the wait for fonts before measuring nodes, and *reduced motion* relied on parts of the app's window the plugin may not see. They now use the canvas's own page.

## 0.15.8

- Fixed: a node moved under another (by dragging, Alt+arrow or *Move under…*) could keep an arrow from its old parent, ending up with two (seen moving a grandchild to its grandparent). Every arrow from the old parent now goes, and so does an arrow the new parent already had to it: the node always ends up with one arrow in.

## 0.15.7

- Dragging and holding a node over another: Arbor now listens for the mouse on each canvas itself instead of on the app's window, where its listeners turned out never to arrive. Also brings back zone changes by hand.

## 0.15.6

- Fixed: dragging and holding a node over another still did nothing, because the check during a drag waited for a frame clock that never ticks (the same hidden window as in 0.15.5). It now uses the app's own window, and so does `window.arborDebug = true`, which printed nothing before.

## 0.15.5

- **Fixed for real: dragging a node over another and holding it now works.** Arbor listened for the mouse on a window object that, in Obsidian 1.15, gets the keyboard but never the mouse, so it never saw a drag. It now listens on the app's own window. This also brings back what depended on it: a node dragged into or out of a zone by hand changes zone (it could stay in its old one before).

## 0.15.4

- Lighter drags: moving the pointer with no button pressed costs nothing, and during a drag the node under the pointer is looked for at most once per frame, from what is on screen first.

## 0.15.3

- Fixed, again: dragging a node and holding it over another still never lit it up, because Arbor didn't notice the drag start. It now also notices it while the node moves.
- To see what happens during a drag, type `window.arborDebug = true` in the developer console (with the *Verbose* level shown).

## 0.15.2

- Fixed: holding a dragged node over another never lit it up, so nothing moved. The drag and the node under the pointer are now found from the page itself as well as from Canvas.
- **Any node can go under any other** by dragging and holding, not only nodes that already have a parent: a loose node joins the map, a whole map becomes a branch of the node it is dropped on. The same for zones: a zone in no map, held over another zone, starts a zone map with it. *Move node under another node…* works on any selected node too.
- The lit node is drawn with a thick accent border.

## 0.15.1

- Internal cleanup: repeated code gathered into helpers, the zone tests share their fixtures and now also cover the cases only Canvas Pensum used to test. A drag still waiting to light a node is called off when the plugin is turned off. Nothing changes in use.

## 0.15.0

- **Move a branch to another parent by dragging.** Drag a node over another one and hold it there for half a second: the other node lights up, and when you let go the dragged node, with its whole branch, becomes its child (the last one). Both maps are laid out again. Passing over nodes without stopping is still a plain move, and **Esc** while one is lit calls it off. Only nodes that have a parent move this way, so loose cards never get arrows by accident, and nothing can go under its own branch. With several nodes selected, they all move. Only your own drags count: layouts, tidying, zones and Canvas Pensum never reattach anything.
- **Zones too.** Hold a zone of a zone map over another zone of the map and it becomes its child, with its cards. On Canvas Pensum's Pensatorium the arrow changes and Pensum lays its map out.
- **Alt+Right / Alt+Left** on a selected node (the arrows along its branch: the other way round on the left side, Alt+Down / Alt+Up in a downward map) move it one level deeper, under the node before it, or one level up, right after its parent. Also as commands, *Move node one level deeper* and *Move node one level up*.
- **Move node under another node…**, a command: pick the new parent by name.

## 0.14.1

- Fixed: while you wrote on an arrow, the cursor could jump back to the start of the label whenever the map moved its nodes to make room for it. Canvas rewrites a label's text each time it redraws the arrow; Arbor now stops that while the label is being written.

## 0.14.0

- **Moves glide.** When a map is laid out, tidied, balanced, folded or rearranged, and when zones make room, nodes and zones glide to their new place in about 0.2 s instead of jumping, with their arrows attached. Dragging is never animated. A new setting, *Animate moves* (on), turns it off; it is also off when your system asks for reduced motion, and on Canvas Pensum's Pensatorium.
- **Typing grows the node smoothly.** The node you type in now widens a little before the text reaches its edge, gliding, so the last word never jumps to the next line. Its height still changes at once.

## 0.13.3

- Fix for 0.13.2: a node you typed in could stay at its starting size, both while typing and after leaving it. It now grows while you type and fits its text exactly once you leave it, however you leave it (Esc, a click elsewhere, a new node).

## 0.13.2

- **Smoother typing.** While you type, a node only grows, right away and with a little room to spare, so the last word no longer jumps between the first and second line and the node no longer flickers. When you leave the node it fits its text exactly again; the map around it is laid out once typing pauses.

## 0.13.1

- The Tidy button (and command) has a broom for an icon.

## 0.13.0

- **Tidy on one map.** With a node selected, the Tidy button (and the *Tidy mind map layout* command) lays out only that node's mind map, from its central node; nothing else on the canvas moves. With nothing selected, or only zones, it tidies the whole canvas as before.

## 0.12.2

- Fixed: renaming a pasted image could also rewrite text that only looked like its name (the alt text of another image, `[1.png]` in brackets, a link's display text). Only real link targets are rewritten now.

## 0.12.1

- Fixed: a node dragged into a zone left its branches outside, and the zone pushed them away. Its children and grandchildren now go with it, into the zone and out again (a branch living in another zone stays there).

## 0.12.0

- **Zones no longer take nodes that aren't theirs.** A node changes zone only when you drag it in or out, or use *Move to zone…*. Tidy, a zone that grows and a new zone (Shift+Tab / Shift+Enter) leave every node where it belongs: nodes in no zone are pushed out of the way, nodes in a zone stay in it even when a layout moves them over another one, and a new node belongs to its parent's zone.
- Nodes already taken by a zone before this version stay there: drag them out once.

## 0.11.0

- **New zones are placed and balanced exactly as new nodes.** A new zone round the first zone goes on the side that takes less room (counting the zones below each one); Shift+Enter adds the next one clockwise. From *Balance on both sides from this many branches* on, the two sides are evened out whenever a zone is added and when you press Tidy, and Alt+Up / Alt+Down trade places with the next zone round, as with nodes.

## 0.10.0

- **Zone maps are laid out exactly like mind maps**: the first zone's children go clockwise round it (on the right from top to bottom, on the left from bottom to top), deeper zones top to bottom. New zones follow it: Shift+Tab on the first zone adds a zone at the end of the lighter side; Shift+Enter adds the next one (clockwise round the first zone, so above it on the left; below it deeper down).
- **Alt+Up / Alt+Down** move a node or a zone one step. A branch of the central node, or a child of the first zone, goes round it: past the top or the bottom of its side it moves to the same end of the other side (in a balanced map it trades places with the next branch round). Alt+Left / Alt+Right no longer do anything to zones.
- **After updating:** zones on the left read from the bottom up, so the ones already there are shown in reverse once. Put them back in order with Alt+Up / Alt+Down if needed.

## 0.9.0

- **Zone maps keep their order.** The order and side of each zone are kept in its arrow, so a zone dragged out of place goes back instead of overlapping another one. To reorder, select the zone and press **Alt+Up / Alt+Down** (before or after its sibling) or **Alt+Left / Alt+Right** (to the other side of the first zone).
- Nodes stay in their zone while another zone is dropped over it; before, the smaller zone took them.
- Fixed: the name of a zone added with Shift+Tab / Shift+Enter didn't open for typing.

## 0.8.0

- **Zone maps.** Zones joined by arrows form a map, laid out like a mind map around the first zone: children beside their parent, siblings below each other, evenly spaced. When a zone grows, shrinks or is dragged, the map is laid out again; dragging a zone above or below a sibling reorders it. Zones not joined by arrows are left where they are.
- With a zone selected, **Shift+Tab** adds a zone beside it and **Shift+Enter** one below it, joined by an arrow, with the name open for typing. **Enter** renames the selected zone.
- Works with or without *Responsive zones*. On the Pensatorium, Canvas Pensum does the same with the Inbox at the centre.

## 0.7.0

- **New keys for adding nodes.** Enter and Tab now do what they do everywhere else: a line break, a list indent. **Shift+Tab** adds a child (to the right) and **Shift+Enter** a sibling (below), both while typing and on a selected node. **Enter** on a selected node or arrow opens it for writing (it was Shift+Enter).
- **After updating:** Enter no longer adds a node, and Shift+Tab no longer selects the parent: use Esc, then Shift+arrow.
- Settings: *Enter adds a node while typing* and *Keyboard shortcuts on mobile* are gone (Shift+Enter never clashes with a line break, and works with any hardware keyboard). *Tab adds a child, Enter a sibling* is now *Shift+Enter adds a child, Shift+Tab a sibling*, off by default.

## 0.6.0

- **Cmd/Ctrl+Shift+M is now a canvas key**, like Cmd/Ctrl+F and Shift+arrow, instead of a default global hotkey (which Obsidian asks plugins not to set). It works on every canvas as before and no longer exists outside one. Setting: *Cmd/Ctrl+Shift+M moves to a zone* (on by default).

## 0.5.1

- The settings are grouped: Keys, Layout, Nodes, Arrows, Zones, Files.
- One word throughout: "node" (the interface and the README sometimes said "card").

## 0.5.0

- **Keys in the canvas help.** The canvas help (the ? among the canvas controls) now lists Canvas Arbor's keys below Canvas's own, following your settings and any hotkey you changed.
- The settings start with a short "How it works".
- The Chinese interface is gone: it came with the plugin this one was forked from and could no longer be kept up to date. Everything is in English.

## 0.4.1

- Fixed: with Canvas Pensum also enabled, Cmd/Ctrl+Shift+M worked in only one of the two plugins. Each now hands the key over to the other on the canvas it does not look after.

## 0.4.0

- **Zones.** A zone is a named group. New commands: *New zone* (name and colour) and *Move selected nodes to zone* (Cmd/Ctrl+Shift+M, also *Move to zone…* in the node's menu). The selected nodes go to the zone with their branches, keeping the map's shape; typing a name that doesn't exist creates the zone.
- **Responsive zones** (setting, off by default): every group wraps its nodes and their branches, growing and shrinking with them; overlapping nodes and groups are pushed apart, to the right or down. It is off by default because it reshapes the groups of every canvas you edit.
- **Tidy respects zones.** Trees and loose nodes only make way for what shares their group, so tidying no longer moves a node out of the group it is in.
- With [Canvas Pensum](https://github.com/Akatrielaiic/canvas-pensum) enabled, its own canvas is left to it.

## 0.3.2

- **Arrows make room for their labels.** While you write on a branch arrow, the map moves the children away from their parent until the label fits between them (all the siblings together, so they stay aligned), and closes the gap again when the label is removed. Needs *Auto layout*; Tidy does the same.
- Fixed: a node could keep its old size after Tab or Enter moved on to a new one, until the next tidy. The node is now fitted from what was typed in its editor, and checked once more when the editor has closed.

## 0.3.1

- **Shift+Enter opens the selection for writing**, a node or an arrow's label. Plain Enter on a selected node or arrow no longer does (while typing it still adds a node).

## 0.3.0

New:

- **Shift+arrow moves between nodes.** With a node selected: toward the root for the parent, away from it for the nearest child, across for the previous or next node on the same level (a sibling, or the neighbouring branch's node). Follows the map's structure, so in a downward map Down is the child. Plain arrows still nudge the card. Setting *Shift+arrow moves between nodes* (on by default) gives the keys back to Canvas.
- **Shift+arrow stops on arrows.** Between a node and its parent or child, Shift+arrow first selects the arrow that joins them; across, it goes from one arrow to the next. With an arrow selected, Enter opens its label and Esc leaves it with the arrow still selected. Setting *Shift+arrow stops on arrows* (on by default) goes back to node-to-node.
- **Alt+arrow reorders siblings.** Alt+Up / Alt+Down (Alt+Left / Alt+Right in a downward map) trade the node's place with its neighbour and lay the map out again. Also as commands: *Move node before its previous sibling*, *Move node after its next sibling*.
- **Collapse and expand branches.** A button on the selected node (or the *Collapse or expand branch* command) hides everything below it; a badge shows how many nodes are hidden, and a click on it opens the branch again. Layout closes the gap. The nodes stay in the `.canvas` file, only hidden, so nothing is lost without the plugin; which branches are collapsed is kept in the plugin's data. Searching opens the branch a result is in. Command: *Expand all branches*.
- **New nodes take the branch's colour** (setting, on by default): the node's colour comes from the node it was added from, the arrow's from that node's arrow.
- **Markdown lists.** *Copy map as Markdown list* puts the selected branch (or every map) on the clipboard as a nested list; *Paste Markdown list as map* turns a nested list, with or without headings, into branches of the selected node or into new maps.
- **Maps stay balanced.** From *Balance on both sides from this many branches* on (5 by default), the central node's branches are evened out over both sides every time one is added and on every tidy, not just once when the threshold is reached. Tidy now balances existing one-sided maps too. With an odd count the right side gets the extra branch. Branches always run clockwise (down the right side, up the left one): a new branch comes right after the one it was added from, which on the left means above it, so the newest branch sits top left.

Faster:

- **Layout on outlines.** Each subtree keeps the outline of its top and bottom edge instead of the list of all its rectangles, so placing a sibling is one sweep rather than a comparison of every pair. Same positions as before (checked against the old algorithm on random trees); the layout pass for a 5,000-node map takes under 10 ms.
- **Measured sizes are remembered** by text and maximum width, until the theme, the fonts or the settings change. Tidying a canvas no longer measures every unchanged node again.
- Typing in an ordinary note no longer scans the open canvases for the node being edited.
- Tidy routes links once, not once per tree and again for the whole canvas.

Fixed:

- Tidy (command and toolbar button) no longer changes a read-only canvas.
- The selection menu is patched with `monkey-around`, so turning the plugin off removes its patch even when another plugin patched the same menu later.
- Search: Enter pressed right after typing walks the new results, not the previous ones.
- Timers still waiting to resize a node are cancelled when the plugin unloads.

Under the hood: the source is split into modules, with unit tests (`npm test`) for layout, tree reading, link renaming and Markdown lists; ESLint with `eslint-plugin-obsidianmd` (`npm run lint`); TypeScript `strict`; CI on every push and pull request. `main.js` is no longer committed: releases build it. CSS classes are now prefixed `arbor-` (was `cqm-`), in case a snippet of yours targets them.

## 0.2.0: Canvas Arbor

First release under the new name and plugin id `canvas-arbor`, based on Canvas Quick Mindmap 0.1.1 by RainaJIA716.

- **Three map structures: right, both sides, downward.** Read from the map (branches left of the root, or root arrows leaving from below), nothing stored. Left-half branches grow leftward with left-to-right arrows; downward maps use bottom-to-top arrows and lay siblings out in rows.
- **Automatic balancing.** When the root reaches *Two sides from this many branches* (5 by default) the map spreads over both sides once, clockwise; new root branches go to the shorter side; sides are sticky. Commands: *Balance map on both sides*, *Map grows to the right*, *Map grows downward*.
- **Compact layout** (setting, on by default): each sibling subtree goes as close as its outline allows instead of reserving a full band; parents are centred on their children.
- Branch arrows recognised in all three looks (right-left, left-right, bottom-top); an arrow of one of these looks pointing back toward its source's parent is a link. Links never take a branch look when routed.
- **Shift+Tab selects the parent node**, while typing or with a node selected, ready for Tab / Enter. Also available as the "Select parent node" command.
- **New setting: Tab adds a child, Enter a sibling.** Swaps the two keys while typing, for people used to other mind map apps. Off by default, so nothing changes for existing users.
- **New setting: Keyboard shortcuts on mobile.** With a hardware keyboard on a phone or tablet, Enter adds nodes while typing, as on desktop. Off by default.
- Cmd+F opens canvas search on iPad / iPhone with a hardware keyboard (it expected Ctrl+F there).
- **Nodes are no longer shrunk while the canvas is hidden.** Measuring text in a hidden canvas (background tab, switching workspaces or desktops) read every width as 0, so fitted nodes collapsed to 80x60. Measuring now waits until the canvas is visible.
- **Auto-size never splits a word.** A node is at least as wide as its longest word ("Macro" no longer shows as "Mac / ro"), growing past the max width if a single word needs it. Text is now measured beside a paragraph of a real node on screen, so custom themes and fonts no longer make nodes a few pixels too narrow.
- **Hand-drawn extra arrows no longer reshape the map.** New setting *Extra arrows are links* (on by default): each node has one branch arrow (right-to-left first, then from a node on its left, then the oldest); other arrows, arrows pointing back to the left and arrows that would close a loop are links. Layout and tidy ignore links: nodes are not moved under a second parent, two maps joined by an arrow stay separate, and Enter no longer adds a sibling under the wrong parent.
- **New setting: Route links around nodes** (on by default). After layout and tidy, each link is reattached to the pair of sides whose curve crosses the fewest other nodes, then is shortest. Right-to-left is kept for branches, so a link never turns into one.
- New child nodes start to the right of their parent instead of on top of it.
- **Renaming a pasted attachment only rewrites whole links.** Renaming `1.png` no longer touches `image-1.png` in text nodes.
- Typing in ordinary notes no longer scans canvas nodes when no canvas is open.
- Disabling the plugin removes its toolbar buttons from popout windows too.
- Closed canvases are no longer kept in memory by the find key and search bar.

## 0.1.1

Addresses the automated community review of 0.1.0. No change in what the plugin does.

- **No longer lists every file in the vault.** Renaming a pasted image needs a name no other file has. 0.1.0 checked that by listing all vault files; 0.1.1 asks Obsidian's link resolution whether the name is taken, which gives the same guarantee. The review's "Vault Enumeration" note goes away.
- Removed a redundant type assertion flagged by the review's lint.

## 0.1.0

First release: Enter / Tab to add child and sibling nodes while typing, Enter to edit a selected node, + buttons on the selected node, automatic layout, Tidy button, nodes that fit their text, canvas search (Cmd/Ctrl+F), copy image nodes, rename images pasted into a canvas.
