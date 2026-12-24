import { basename } from "node:path";
import { getPromptCacheTtlMs } from "@earendil-works/pi-ai";
import { CustomEditor, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

/**
 * Single-line footer, replacing Pi's built-in one:
 *
 * Extension statuses (ctx.ui.setStatus) go on a second row, as in the built-in footer.
 *
 * As in the built-in footer, cost counts every entry in the session file, including usage entries
 * that extensions record with pi.appendUsage() (e.g. subagent runs), while cache hit covers only
 * the latest response with prompt tokens, so a cache miss is visible right away. Speed covers the
 * latest prompt's responses, including the wait for their first token.
 */

const ICON = {
	model: "\u{F06A9}",
	cost: "\u{F155}",
	cache: "\u{F01BC}",
	expiry: "\u{F051B}",
	speed: "\u{F04C5}",
	folder: "\u{F07B}",
	branch: "\u{E725}",
};

/** Context gauge, empty to full: checkbox-blank-circle-outline, then circle-slice-1 to circle-slice-8. */
const GAUGE = ["\u{F0130}", ...Array.from({ length: 8 }, (_, i) => String.fromCodePoint(0xf0a9e + i))];

const GAP = "  ";

type Usage = ReturnType<typeof sumUsage> & { context: ReturnType<ExtensionContext["getContextUsage"]> };

export default function (pi: ExtensionAPI) {
	// Totals and context usage both scan the whole session, and the footer renders every frame.
	// Every append moves the leaf, so they only change with the session, leaf, or model. Tree
	// navigation can return to a previously cached leaf after appends, so it clears the cache.
	let cache: { key: unknown[]; usage: Usage } | undefined;

	const getUsage = (ctx: ExtensionContext): Usage => {
		const key = [ctx.sessionManager.getSessionId(), ctx.sessionManager.getLeafId(), ctx.model];
		if (!cache || key.some((part, i) => part !== cache?.key[i])) {
			cache = { key, usage: { ...sumUsage(ctx), context: ctx.getContextUsage() } };
		}
		return cache.usage;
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
	getUsage: (ctx: ExtensionContext) => Usage,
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
		const unsubscribe = footerData.onBranchChange(() => tui.requestRender());
		let shownExpiry = "";
		const timer = setInterval(() => {
			if (expiryLabel(ctx, getUsage(ctx)) !== shownExpiry) tui.requestRender();
		}, 1000);
		return {
			dispose() {
				unsubscribe();
				clearInterval(timer);
			},
			invalidate() {},
			render(width: number): string[] {
				const accent = (text: string) => theme.fg("accent", text);
				const fit = (line: string) => truncateToWidth(accent(line), width, accent("…"));

				const usage = getUsage(ctx);
				const model = modelLabel(ctx);
				const dials = usageLabel(usage);
				shownExpiry = expiryLabel(ctx, usage);

				// Leave out the speed, then the cache expiry, when there is no room for them.
				let left = [model, shownExpiry].filter(Boolean).join(GAP);
				let right = [speedLabel(usage), dials].filter(Boolean).join(GAP);
				const free = () => width - visibleWidth(left) - visibleWidth(right);
				if (free() < GAP.length) right = dials;
				if (free() < GAP.length) left = model;
				const padding = " ".repeat(Math.max(GAP.length, free()));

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

function usageLabel({ context, cost, cacheHit }: Usage): string {
	const size = context ? formatCount(context.contextWindow) : "?";

	return [
		`${ICON.cost} ${formatDial(cost)}`,
		`${ICON.cache} ${formatPercent(cacheHit)}`,
		`${gauge(context?.percent ?? 0)} ${formatPercent(context?.percent)}/${size}`,
	].join(GAP);
}

function speedLabel({ speed }: Usage): string {
	return speed === undefined ? "" : `${ICON.speed} ${Math.round(speed)}/s`;
}

/** Time until the provider drops the cached prompt, or "" if nothing is cached or its lifetime is unknown. */
function expiryLabel(ctx: ExtensionContext, { cached }: Usage): string {
	const lifetime = ctx.model && getPromptCacheTtlMs(ctx.model, undefined);
	if (!cached || !lifetime) return "";
	const sameModel = cached.provider === ctx.model?.provider && cached.model === ctx.model.id;
	const seconds = sameModel ? Math.ceil((cached.at + lifetime - Date.now()) / 1000) : 0;
	if (seconds <= 0) return `${ICON.expiry} cold`;
	return `${ICON.expiry} ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function gauge(percent: number): string {
	const last = GAUGE.length - 1;
	return GAUGE[Math.min(last, Math.max(0, Math.round((percent / 100) * last)))]!;
}

/** Based on the built-in footer's totals (modes/interactive/components/footer.js), which Pi doesn't export. */
function sumUsage(ctx: ExtensionContext) {
	let cost = 0;
	let cacheHit: number | undefined;
	let cached: { provider: string; model: string; at: number } | undefined;
	let output = 0;
	let outputMs = 0;
	let newPrompt = false;
	for (const entry of ctx.sessionManager.getEntries()) {
		if (entry.type === "message" && entry.message.role === "user") newPrompt = true;
		// Pi's cache warming renews the cached prompt without a response.
		if (entry.type === "usage" && entry.kind === "cache_warm" && cached) {
			cached = { ...cached, at: Date.parse(entry.timestamp) };
		}
		const source = entry.type === "message" ? entry.message : entry;
		if (!("usage" in source) || !source.usage) continue;
		const { usage } = source;
		cost += usage.cost.total;
		if ("role" in source && source.role === "assistant") {
			// Failed or aborted requests may report no tokens; keep the last real rate.
			const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
			if (promptTokens > 0) cacheHit = (usage.cacheRead / promptTokens) * 100;
			if (usage.cacheRead + usage.cacheWrite > 0) {
				cached = { provider: source.provider, model: source.model, at: source.timestamp };
			}
			if (source.durationMs && usage.output > 0) {
				// Keep showing the previous prompt's speed until the new one has a response.
				if (newPrompt) output = outputMs = 0;
				newPrompt = false;
				output += usage.output;
				outputMs += source.durationMs;
			}
		}
	}
	return { cost, cacheHit, cached, speed: outputMs > 0 ? output / (outputMs / 1000) : undefined };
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
