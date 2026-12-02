/**
 * Eat Picker Extension
 *
 * Registers /eat, which opens fun/eat-picker.html (the "what to eat" wheel)
 * in the default browser. The page itself holds the restaurant lists and the
 * two-layer flow: pick a distance, then spin that distance's wheel.
 */

import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function eatPickerExtension(pi: ExtensionAPI) {
	pi.registerCommand("eat", {
		description: "打开「今天吃什么」转盘",
		handler: async (_args, ctx) => {
			const html = fileURLToPath(new URL("../../fun/eat-picker.html", import.meta.url));
			await pi.exec("open", [html]);
			ctx.ui.notify("转盘已在浏览器打开", "info");
		},
	});
}
