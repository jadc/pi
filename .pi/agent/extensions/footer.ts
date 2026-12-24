import { basename } from "node:path";
import { CustomEditor, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

/**
 * Single-line footer, replacing Pi's built-in one:
 *
 * Extension statuses (ctx.ui.setStatus) go on a second row, as in the built-in footer.
 *
 * As in the built-in footer, cost counts every entry in the session file, including usage entries
 * that extensions record with pi.appendUsage() (e.g. subagent runs), while cache hit covers only
 * the latest response with prompt tokens, so a cache miss is visible right away.
 */

const ICON = {
	model: "\u{F06A9}",
	cost: "\u{F155}",
	cache: "\u{F01BC}",
	folder: "\u{F07B}",
	branch: "\u{E725}",
};

/** Context gauge, empty to full: checkbox-blank-circle-outline, then circle-slice-1 to circle-slice-8. */
const GAUGE = ["\u{F0130}", ...Array.from({ length: 8 }, (_, i) => String.fromCodePoint(0xf0a9e + i))];

const GAP = "  ";

export default function (pi: ExtensionAPI) {
	// Totals and context usage both scan the whole session, and the footer renders every frame.
	// Every append moves the leaf, so they only change with the session, leaf, or model. Tree
	// navigation can return to a previously cached leaf after appends, so it clears the cache.
	let cache: { key: unknown[]; text: string } | undefined;

	const getUsage = (ctx: ExtensionContext): string => {
		const key = [ctx.sessionManager.getSessionId(), ctx.sessionManager.getLeafId(), ctx.model];
		if (!cache || key.some((part, i) => part !== cache?.key[i])) {
			cache = { key, text: usageLabel(ctx) };
		}
		return cache.text;
	};

	let run: { start: number; cost: number; timer: NodeJS.Timeout } | undefined;
	let lastRun = "";

	pi.on("session_start", (_event, ctx) => install(ctx, getUsage, () => lastRun));
	pi.on("session_tree", () => {
		cache = undefined;
	});
	pi.on("agent_start", (_event, ctx) => {
		// Retries and queued follow-ups start the agent again before it settles.
		if (run) return;
		const start = Date.now();
		const tick = () => ctx.ui.setWorkingMessage(`Working ${formatDuration(Date.now() - start)}`);
		run = { start, cost: sumUsage(ctx).cost, timer: setInterval(tick, 1000) };
		lastRun = "";
		tick();
	});
	pi.on("agent_settled", (_event, ctx) => {
		if (!run) return;
		clearInterval(run.timer);
		const cost = sumUsage(ctx).cost - run.cost;
		lastRun = `worked for ${formatDuration(Date.now() - run.start)} · $${formatDial(cost)}`;
		run = undefined;
		ctx.ui.setWorkingMessage();
	});
	pi.on("session_shutdown", () => clearInterval(run?.timer));
}

class FooterEditor extends CustomEditor {
	getLocation = (_room: number): string => "";
	getPlaceholder = (_room: number): string => "";

	override render(width: number): string[] {
		const lines = super.render(width);
		if (this.getText()) return lines;
		const input = `${lines[1]!.trimEnd()} `;
		const room = width - visibleWidth(input);
		const placeholder = room > 0 ? this.getPlaceholder(room) : "";
		if (placeholder) lines[1] = input + placeholder + " ".repeat(room - visibleWidth(placeholder));
		return lines;
	}

	protected override renderTopBorder(width: number, hiddenLineCount: number): string {
		const location = this.getLocation(Math.floor(width / 2));
		if (!location) return super.renderTopBorder(width, hiddenLineCount);
		const right = ` ${location} ${this.borderColor("──")}`;
		return super.renderTopBorder(width - visibleWidth(right), hiddenLineCount) + right;
	}
}

function install(
	ctx: ExtensionContext,
	getUsage: (ctx: ExtensionContext) => string,
	getPlaceholder: () => string,
): void {
	let getBranch = (): string | null => null;

	ctx.ui.setEditorComponent((tui, theme, keybindings) => {
		const editor = new FooterEditor(tui, theme, keybindings, { embedWorkingStatus: true });
		editor.getLocation = (room) => {
			const location = locationLabel(basename(ctx.cwd) || ctx.cwd, getBranch(), room);
			return location && ctx.ui.theme.fg("accent", location);
		};
		editor.getPlaceholder = (room) => {
			const placeholder = shorten(getPlaceholder(), room);
			return placeholder && ctx.ui.theme.fg("dim", placeholder);
		};
		return editor;
	});

	ctx.ui.setFooter((tui, theme, footerData) => {
		getBranch = () => footerData.getGitBranch();
		return {
			dispose: footerData.onBranchChange(() => tui.requestRender()),
			invalidate() {},
			render(width: number): string[] {
				const accent = (text: string) => theme.fg("accent", text);
				const fit = (line: string) => truncateToWidth(accent(line), width, accent("…"));

				const left = modelLabel(ctx);
				const right = getUsage(ctx);
				const padding = " ".repeat(Math.max(GAP.length, width - visibleWidth(left) - visibleWidth(right)));

				const lines = [fit(left + padding + right)];

				const status = [...footerData.getExtensionStatuses()]
					.sort(([a], [b]) => a.localeCompare(b))
					.map(([, text]) => stripTerminalSequences(text))
					.join(" ")
					.replace(/\s+/g, " ")
					.trim();
				if (status) lines.push(fit(status));
				return lines;
			},
		};
	});
}

function locationLabel(folder: string, branch: string | null, room: number): string {
	if (room < 10) return "";
	if (!branch) return `${ICON.folder} ${shorten(folder, room - 2)}`;
	const names = room - 4 - GAP.length;
	const shortFolder = shorten(folder, Math.max(names - visibleWidth(branch), Math.floor(names / 2)));
	return `${ICON.folder} ${shortFolder}${GAP}${ICON.branch} ${shorten(branch, names - visibleWidth(shortFolder))}`;
}

function shorten(name: string, width: number): string {
	return stripTerminalSequences(truncateToWidth(name, width, "…"));
}

function modelLabel(ctx: ExtensionContext): string {
	const thinking = ctx.model?.reasoning ? ` @ ${ctx.thinkingLevel ?? "off"}` : "";
	return `${ICON.model} ${ctx.model?.id ?? "no-model"}${thinking}`;
}

function usageLabel(ctx: ExtensionContext): string {
	const context = ctx.getContextUsage();
	const { cost, cacheHit } = sumUsage(ctx);
	const size = context ? formatCount(context.contextWindow) : "?";

	return [
		`${ICON.cost} ${formatDial(cost)}`,
		`${ICON.cache} ${formatPercent(cacheHit)}`,
		`${gauge(context?.percent ?? 0)} ${formatPercent(context?.percent)}/${size}`,
	].join(GAP);
}

function gauge(percent: number): string {
	const last = GAUGE.length - 1;
	return GAUGE[Math.min(last, Math.max(0, Math.round((percent / 100) * last)))]!;
}

/** Based on the built-in footer's totals (modes/interactive/components/footer.js), which Pi doesn't export. */
function sumUsage(ctx: ExtensionContext) {
	let cost = 0;
	let cacheHit: number | undefined;
	for (const entry of ctx.sessionManager.getEntries()) {
		const source = entry.type === "message" ? entry.message : entry;
		if (!("usage" in source) || !source.usage) continue;
		const { usage } = source;
		cost += usage.cost.total;
		if ("role" in source && source.role === "assistant") {
			// Failed or aborted requests may report no tokens; keep the last real rate.
			const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
			if (promptTokens > 0) cacheHit = (usage.cacheRead / promptTokens) * 100;
		}
	}
	return { cost, cacheHit };
}

function formatDuration(ms: number): string {
	const seconds = Math.floor(ms / 1000);
	const minutes = Math.floor(seconds / 60);
	const pad = (value: number) => String(value).padStart(2, "0");
	if (minutes < 1) return `${seconds}s`;
	if (minutes < 60) return `${minutes}m ${pad(seconds % 60)}s`;
	return `${Math.floor(minutes / 60)}h ${pad(minutes % 60)}m`;
}

function formatDial(value: number): string {
	const text = value.toFixed(2);
	return Number(text) < 10 ? text : value.toFixed(1);
}

function formatPercent(value: number | null | undefined): string {
	return value == null ? "?" : `${formatDial(value)}%`;
}

function formatCount(value: number): string {
	if (value < 1000) return `${value}`;
	if (value < 1_000_000) return `${oneDecimal(value / 1000)}k`;
	return `${oneDecimal(value / 1_000_000)}m`;
}

function oneDecimal(value: number): number {
	return Number(value.toFixed(1));
}
