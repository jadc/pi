import { basename } from "node:path";
import type { ContextUsage, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

/**
 * Single-line footer, replacing Pi's built-in one:
 *
 *   <model> (<thinking>)      <context %>/<context window> <cost> <cache hit %>      <cwd> <branch>
 *
 * Extension statuses (ctx.ui.setStatus) go on a second row, as in the built-in footer.
 *
 * As in the built-in footer, cost counts every entry in the session file, including usage entries
 * that extensions record with pi.appendUsage() (e.g. subagent runs), while cache hit covers only
 * the latest response, so a cache miss is visible right away.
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

/** cacheHit is undefined until a response reports prompt tokens. */
type Totals = { cost: number; cacheHit: number | undefined };
type Stats = { totals: Totals; context: ContextUsage | undefined };

export default function (pi: ExtensionAPI) {
	// Totals and context usage both scan the whole session, and the footer renders every frame.
	// Every append moves the leaf, so they only change with the session, leaf, or model. Tree
	// navigation can return to a previously cached leaf after appends, so it clears the cache.
	let cacheKey: unknown[] = [];
	let stats: Stats | undefined;

	const getStats = (ctx: ExtensionContext): Stats => {
		const key = [ctx.sessionManager.getSessionId(), ctx.sessionManager.getLeafId(), ctx.model];
		if (!stats || key.some((part, i) => part !== cacheKey[i])) {
			cacheKey = key;
			stats = { totals: sumUsage(ctx), context: ctx.getContextUsage() };
		}
		return stats;
	};

	pi.on("session_start", (_event, ctx) => install(ctx, getStats));
	pi.on("session_tree", () => {
		stats = undefined;
	});
}

function install(ctx: ExtensionContext, getStats: (ctx: ExtensionContext) => Stats): void {
	ctx.ui.setFooter((tui, theme, footerData) => ({
		dispose: footerData.onBranchChange(() => tui.requestRender()),
		invalidate() {},
		render(width: number): string[] {
			const accent = (text: string) => theme.fg("accent", text);
			const fit = (line: string) => truncateToWidth(accent(line), width, accent("…"));

			const left = modelLabel(ctx);
			const center = usageSegments(getStats(ctx)).join(GAP);
			const branch = footerData.getGitBranch();
			const right = (room: number) => locationLabel(basename(ctx.cwd) || ctx.cwd, branch, room);

			const lines = [fit(threeColumns(left, center, right, width))];

			const statuses = [...footerData.getExtensionStatuses()]
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([, text]) => stripTerminalSequences(text).replace(/\s+/g, " ").trim())
				.filter(Boolean);
			if (statuses.length > 0) {
				lines.push(fit(statuses.join(" ")));
			}
			return lines;
		},
	}));
}

function threeColumns(left: string, center: string, right: (room: number) => string, width: number): string {
	const l = visibleWidth(left);
	const gap = Math.max(GAP.length, Math.floor((width - visibleWidth(center)) / 2) - l);
	const start = left + " ".repeat(gap) + center + GAP;
	const room = width - visibleWidth(start);
	const end = right(room);
	return start + " ".repeat(Math.max(0, room - visibleWidth(end))) + end;
}

function locationLabel(folder: string, branch: string | null, room: number): string {
	if (!branch) return `${ICON.folder} ${shorten(folder, room - 2)}`;
	const names = room - 5;
	const shortFolder = shorten(folder, Math.max(names - visibleWidth(branch), Math.floor(names / 2)));
	return `${ICON.folder} ${shortFolder} ${ICON.branch} ${shorten(branch, names - visibleWidth(shortFolder))}`;
}

function shorten(name: string, width: number): string {
	return stripTerminalSequences(truncateToWidth(name, Math.max(1, width), "…"));
}

function modelLabel(ctx: ExtensionContext): string {
	const thinking = ctx.model?.reasoning ? ` (${ctx.thinkingLevel ?? "off"})` : "";
	return `${ICON.model} ${ctx.model?.id ?? "no-model"}${thinking}`;
}

function usageSegments({ totals, context }: Stats): string[] {
	const size = context ? formatCount(context.contextWindow) : "?";

	return [
		`${gauge(context?.percent ?? 0)} ${formatPercent(context?.percent)}/${size}`,
		`${ICON.cost} ${formatDial(totals.cost)}`,
		`${ICON.cache} ${formatPercent(totals.cacheHit)}`,
	];
}

function gauge(percent: number): string {
	const last = GAUGE.length - 1;
	return GAUGE[Math.min(last, Math.max(0, Math.round((percent / 100) * last)))]!;
}

/** Based on the built-in footer's totals (modes/interactive/components/footer.js), which Pi doesn't export. */
function sumUsage(ctx: ExtensionContext): Totals {
	const totals: Totals = { cost: 0, cacheHit: undefined };
	for (const entry of ctx.sessionManager.getEntries()) {
		const source = entry.type === "message" ? entry.message : entry;
		if (!("usage" in source) || !source.usage) continue;
		const { usage } = source;
		totals.cost += usage.cost.total;
		if ("role" in source && source.role === "assistant") {
			// Failed or aborted requests may report no tokens; keep the last real rate.
			const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
			if (promptTokens > 0) totals.cacheHit = (usage.cacheRead / promptTokens) * 100;
		}
	}
	return totals;
}

function formatDial(value: number): string {
	const text = value.toFixed(2);
	return text.length <= 4 ? text : value.toFixed(1);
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
