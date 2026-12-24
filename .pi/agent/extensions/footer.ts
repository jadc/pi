import { basename } from "node:path";
import type { ContextUsage, ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

/**
 * Single-line footer, replacing Pi's built-in one:
 *
 *   <model> <context window> <thinking> <context %> <cost> <cache hit %>      <cwd> <branch>
 *
 * Extension statuses (ctx.ui.setStatus) go on a dim second row, as in the built-in footer.
 *
 * As in the built-in footer, cost counts every entry in the session file, including usage entries
 * that extensions record with pi.appendUsage() (e.g. subagent runs), while cache hit covers only
 * the latest response, so a cache miss is visible right away.
 */

const ICON = {
	model: "\u{F06A9}",
	cost: "\u{F140B}",
	cache: "\u{F04CE}",
	folder: "\u{F07B}",
	branch: "\u{E725}",
};

/** Context gauge, empty to full: checkbox-blank-circle-outline, then circle-slice-1 to circle-slice-8. */
const GAUGE = ["\u{F0130}", ...Array.from({ length: 8 }, (_, i) => String.fromCodePoint(0xf0a9e + i))];

/** cacheHit is undefined until a response reports prompt tokens. */
type Totals = { cost: number; cacheHit: number | undefined };
type Usage = { input: number; cacheRead: number; cacheWrite: number; cost: { total: number } };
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
	pi.on("session_shutdown", (_event, ctx) => ctx.ui.setFooter(undefined));
}

function install(ctx: ExtensionContext, getStats: (ctx: ExtensionContext) => Stats): void {
	// hasUI is also true in RPC mode, where setFooter() is a no-op.
	if (ctx.mode !== "tui") return;

	ctx.ui.setFooter((tui, theme, footerData) => {
		const unsubscribe = footerData.onBranchChange(() => tui.requestRender());
		return {
			dispose: unsubscribe,
			invalidate() {},
			render(width: number): string[] {
				const left = leftSegments(ctx, theme, getStats(ctx)).filter(Boolean).join(" ");
				const branch = footerData.getGitBranch();
				const right = [
					theme.fg("dim", `${ICON.folder} ${basename(ctx.cwd) || ctx.cwd}`),
					branch ? theme.fg("dim", `${ICON.branch} ${branch}`) : "",
				]
					.filter(Boolean)
					.join(" ");

				const gap = " ".repeat(Math.max(1, width - visibleWidth(left) - visibleWidth(right)));
				const lines = [truncateToWidth(left + gap + right, width, "…")];

				const statuses = [...footerData.getExtensionStatuses()]
					.sort(([a], [b]) => a.localeCompare(b))
					.map(([, text]) => text.replace(/\s+/g, " ").trim())
					.filter(Boolean);
				if (statuses.length > 0) {
					lines.push(truncateToWidth(theme.fg("dim", statuses.join(" ")), width, "…"));
				}
				return lines;
			},
		};
	});
}

function leftSegments(ctx: ExtensionContext, theme: Theme, { totals, context }: Stats): string[] {
	const strong = (text: string) => theme.bold(theme.fg("accent", text));
	const accent = (text: string) => theme.fg("accent", text);

	const contextWindow = context?.contextWindow ?? ctx.model?.contextWindow;
	const percent = context?.percent ?? undefined;

	return [
		strong(`${ICON.model} ${ctx.model?.id ?? "no-model"}`),
		strong(contextWindow ? formatCount(contextWindow) : "?"),
		ctx.model?.reasoning ? strong(ctx.thinkingLevel ?? "off") : "",
		accent(`${gauge(percent ?? 0)} ${percent === undefined ? "?" : `${trimFixed(percent, 1)}%`}`),
		accent(`${ICON.cost} $${totals.cost.toFixed(totals.cost < 1 ? 4 : 2)}`),
		accent(`${ICON.cache} ${totals.cacheHit === undefined ? "?" : `${totals.cacheHit.toFixed(1)}%`}`),
	];
}

function gauge(percent: number): string {
	const last = GAUGE.length - 1;
	return GAUGE[Math.min(last, Math.max(0, Math.round((percent / 100) * last)))]!;
}

/** Mirrors the built-in footer's totals (core/usage-totals.js, which Pi doesn't export). */
function sumUsage(ctx: ExtensionContext): Totals {
	const totals: Totals = { cost: 0, cacheHit: undefined };
	const add = (usage: Usage | undefined) => {
		if (usage) totals.cost += usage.cost.total;
	};
	for (const entry of ctx.sessionManager.getEntries()) {
		if (entry.type === "usage") add(entry.usage);
		else if (entry.type === "message" && entry.message.role === "assistant") {
			const { usage } = entry.message;
			add(usage);
			// Failed or aborted requests may report no tokens; keep the last real rate.
			const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
			if (promptTokens > 0) totals.cacheHit = (usage.cacheRead / promptTokens) * 100;
		} else if (entry.type === "message" && entry.message.role === "toolResult") add(entry.message.usage);
		else if (entry.type === "branch_summary" || entry.type === "compaction") add(entry.usage);
	}
	return totals;
}

function formatCount(value: number): string {
	if (value < 1000) return `${value}`;
	if (value < 1_000_000) return `${trimFixed(value / 1000, 1)}k`;
	return `${trimFixed(value / 1_000_000, 1)}m`;
}

function trimFixed(value: number, digits: number): string {
	return value.toFixed(digits).replace(/\.0$/, "");
}
