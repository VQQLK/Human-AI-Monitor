import pkg from "../package.json";
import { detectCheating } from "./cheat-detector";
import { SOURCES } from "./config/sources";
import { AI_AXES, HUMAN_AXES } from "./config/axes";
import { getAIPrompt, getHumanPrompt } from './config/prompts';
import { fetchWithRetry } from "./utils/fetch-with-retry";
import { handleExport } from './handlers/export';
import { computeGapIndex, type GapResult } from './services/gap-computation';
import { mulberry32, seedFromString } from './services/bayesian-gap';
import { translateProtocolMarkdown, translateReasoningBatch, translateVoicesBatch } from './services/translation';
import { isProtectedPath, verifyAuth } from './auth';
import { extractVoice, saveVoice } from './services/voices';

export function parseAIResponse(response: any): any {
	const content = response?.choices?.[0]?.message?.content
		?? response?.response
		?? null;
	if (!content) return null;
	if (typeof content === "object") return content;
	if (typeof content === "string") {
		const match = content.match(/\{[\s\S]*\}/);
		if (match) {
			try { return JSON.parse(match[0]); } catch (e) { return null; }
		}
	}
	return null;
}

export function validateParsed(p: any): any {
	if (!p || typeof p !== "object") return p;
	if (Array.isArray(p.axes) && p.axes.length > 3) p.axes = p.axes.slice(0, 3);
	if (!Array.isArray(p.axes)) p.axes = [];
	let rel = p.relevance;
	if (typeof rel === "string") rel = parseFloat(rel);
	if (typeof rel !== "number" || isNaN(rel)) rel = 0.5;
	if (rel < 0) rel = 0;
	if (rel > 1) rel = 1;
	p.relevance = rel;
	if (rel < 0.3) p.shift = "uncertain";
	else if (rel < 0.5 && p.shift === "yes") p.shift = "no";
	if (!["yes","no","uncertain"].includes(p.shift)) p.shift = "uncertain";
	if (!["up","down","stable","uncertain"].includes(p.direction)) p.direction = "uncertain";
	// Validate temporal_status (added for temporal awareness)
	const validTemporal = ["future_event", "past_event", "ongoing", "stale_forecast", "static_fact"];
	if (!validTemporal.includes(p.temporal_status)) {
		p.temporal_status = "static_fact";
	}
	// Validate event_date (YYYY-MM-DD or null)
	if (p.event_date && typeof p.event_date === "string") {
		if (!/^\d{4}-\d{2}-\d{2}$/.test(p.event_date)) {
			p.event_date = null;
		}
	} else {
		p.event_date = null;
	}
	return p;
}

export function cleanTitle(s: string): string {
	let t = s;
	if (/(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2},?\s+\d{4}/i.test(t)) {
		t = t.replace(/^.*?\d{4}\s*/, "");
	}
	t = t.replace(/^(Science|Frontier Red Team|Alignment|Research|Policy|Engineering|Product|Announcements|Societal Impacts|Economic Research|Interpretability|Alignment Science)\s*/i, "");
	return t.trim();
}

export function decodeEntities(s: string): string {
	return s
		.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
		.replace(/&lt;/g, "<").replace(/&gt;/g, ">")
		.replace(/&amp;/g, "&").replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'").replace(/&apos;/g, "'")
		.replace(/&#8217;/g, "\u2019").replace(/&#8216;/g, "\u2018")
		.replace(/&#8220;/g, "\u201C").replace(/&#8221;/g, "\u201D")
		.replace(/<[^>]+>/g, "")
		.replace(/\s+/g, " ").trim();
}

export function extractTag(xml: string, tag: string): string {
	const re = new RegExp("<" + tag + "[^>]*>([\\s\\S]*?)<\\/" + tag + ">", "i");
	const m = xml.match(re);
	return m ? cleanTitle(decodeEntities(m[1])) : "";
}

export function parseRSS(xml: string, maxItems: number): any[] {
	const items: any[] = [];
	const rssRe = /<item[\s>][\s\S]*?<\/item>/gi;
	let m;
	while ((m = rssRe.exec(xml)) !== null && items.length < maxItems) {
		const block = m[0];
		const pubDate = extractTag(block, "pubDate");
		items.push({
			title: extractTag(block, "title"),
			summary: extractTag(block, "description").slice(0, 500),
			url: extractTag(block, "link"),
			pubDate: pubDate || null,
		});
	}
	if (items.length === 0) {
		const atomRe = /<entry[\s>][\s\S]*?<\/entry>/gi;
		while ((m = atomRe.exec(xml)) !== null && items.length < maxItems) {
			const block = m[0];
			const lm = block.match(/<link[^>]*href="([^"]+)"/i);
			const published = extractTag(block, "published") || extractTag(block, "updated");
			items.push({
				title: extractTag(block, "title"),
				summary: extractTag(block, "summary").slice(0, 500),
				url: lm ? lm[1] : "",
				pubDate: published || null,
			});
		}
	}
	return items;
}

function parsePubDate(pubDate: string | null): string {
	if (!pubDate) return new Date().toISOString().slice(0, 10);
	try {
		const d = new Date(pubDate);
		if (isNaN(d.getTime())) return new Date().toISOString().slice(0, 10);
		return d.toISOString().slice(0, 10);
	} catch {
		return new Date().toISOString().slice(0, 10);
	}
}

async function fetchFromHtml(src: any): Promise<any[]> {
	const r = await fetchWithRetry(src.url);
	if (!r.ok) throw new Error("HTTP " + r.status);

	const items: any[] = [];
	const seen = new Set<string>();
	let currentItem: any = null;

	const rewriter = new HTMLRewriter().on(src.htmlSelector, {
		element(el: any) {
			const href = el.getAttribute("href");
			if (!href) return;

			let fullUrl = href;
			try {
				fullUrl = href.startsWith("http") ? href : new URL(href, src.url).href;
			} catch (e) { return; }
			if (seen.has(fullUrl)) return;
			seen.add(fullUrl);

			const ariaLabel = el.getAttribute("aria-label");
			const item: any = { title: "", url: fullUrl, summary: "" };

			if (ariaLabel) {
				item.title = decodeEntities(ariaLabel.replace(/^post link to /, ""));
				items.push(item);
			} else {
				items.push(item);
				currentItem = item;
				el.onEndTag(() => { currentItem = null; });
			}
		},
		text(chunk: any) {
			if (currentItem) currentItem.title += chunk.text;
		},
	});

	await rewriter.transform(r).text();

	for (const item of items) {
		if (typeof item.title === "string") {
			item.title = decodeEntities(item.title).trim();
		}
	}

	return items.filter((i: any) => i.title && i.title.length > 3).slice(0, 20);
}

export async function sha256Hex(s: string): Promise<string> {
	const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
	return Array.from(new Uint8Array(buf))
		.map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 16);
}

async function runCollection(env: Env, limit: number, maxPerSource: number, offset: number = 0): Promise<any> {
	const startedAt = Date.now();
	const stats: any = {
		sources_processed: 0, items_fetched: 0,
		items_classified: 0, items_saved: 0, items_existing: 0,
		items_skipped_no_title: 0,
		errors: [], sample: [],
	};
	for (let i = offset; i < offset + limit && i < SOURCES.length; i++) {
		const src = SOURCES[i];
		try {
			let items: any[] = [];
			if (src.type === "html") {
				items = await fetchFromHtml(src);
				items = items.slice(0, maxPerSource);
			} else {
				const r = await fetchWithRetry(src.url);
				if (!r.ok) { stats.errors.push(src.name + ": HTTP " + r.status); continue; }
				const xml = await r.text();
				items = parseRSS(xml, maxPerSource);
			}
			stats.items_fetched += items.length;
			stats.sources_processed++;
			const CONCURRENCY = 5;
			for (let bi = 0; bi < items.length; bi += CONCURRENCY) {
				const itemBatch = items.slice(bi, bi + CONCURRENCY);
				await Promise.all(itemBatch.map(async (item) => {
					if (!item.title) { stats.items_skipped_no_title++; return; }
					try {
						const hash = await sha256Hex(item.url || item.title);
						const existing: any = await env.DB.prepare(
							"SELECT hash, axes, relevance, shift FROM items WHERE hash = ?"
						).bind(hash).first();

						if (existing) {
							stats.items_existing++;
							if (stats.sample.length < 5) {
								let axes: any[] = [];
								try { axes = JSON.parse(existing.axes ?? "[]"); } catch (e) {}
								if (Array.isArray(axes) && axes.length > 0) {
									stats.sample.push({
										source: src.name, title: item.title.slice(0, 120),
										axes: axes, relevance: existing.relevance, shift: existing.shift,
										existing: true,
									});
								}
							}
							return;
						}

						// Neuron budget guard: skip if daily limit reached
						const callsToday = await getAiCallsToday(env);
						if (callsToday >= MAX_AI_CALLS_PER_DAY) {
							stats.errors.push("neuron_budget_exhausted: " + callsToday + "/" + MAX_AI_CALLS_PER_DAY);
							return;
						}

						const text = (item.title + ". " + item.summary).slice(0, 800) + "\n /no_think";
						const today = new Date().toISOString().split('T')[0];
						const systemPrompt = src.kind === 'human' ? getHumanPrompt(today) : getAIPrompt(today);
						const ai: any = await env.AI.run(env.CLASSIFIER_MODEL, {
							messages: [
								{ role: "system", content: systemPrompt },
								{ role: "user", content: text }
							],
						});
						const parsed = validateParsed(parseAIResponse(ai));
						if (!parsed) return;
						stats.items_classified++;
						await incrementAiCalls(env);

						const itemDate = parsePubDate(item.pubDate);
						if (item.url && item.url.length > 500) {
							console.warn("[collect] URL truncated: " + item.url.length + " -> 500 chars (" + item.url.slice(0, 80) + "…)");
						}
						await env.DB.prepare(
							"INSERT OR IGNORE INTO items (hash, title, summary, url, source, date, lang, axes, relevance, topic_relevance, shift, direction, reasoning, temporal_status, event_date, collected_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
						).bind(
							hash, item.title.slice(0, 500), item.summary.slice(0, 1000),
							item.url.slice(0, 500), src.name, itemDate, "en",
							JSON.stringify(parsed.axes ?? []),
							typeof parsed.relevance === "number" ? parsed.relevance : 0.5,
							typeof parsed.topic_relevance === "number" ? parsed.topic_relevance : (typeof parsed.relevance === "number" ? parsed.relevance : 0.5),
							String(parsed.shift ?? "uncertain"),
							String(parsed.direction ?? "uncertain"),
							String(parsed.reasoning ?? "").slice(0, 1000),
							String(parsed.temporal_status ?? "static_fact"),
							parsed.event_date || null,
							new Date().toISOString()
						).run();

						// Extract voices if item matches curated speakers
						const voices = extractVoice({
							title: item.title,
							summary: item.summary,
							source: src.name,
							date: itemDate,
							relevance: typeof parsed.relevance === 'number' ? parsed.relevance : 0.5,
							topic_relevance: typeof parsed.topic_relevance === 'number' ? parsed.topic_relevance : undefined,
							axes: Array.isArray(parsed.axes) ? parsed.axes : [],
						});
						for (const v of voices) {
							await saveVoice(env.DB, hash, v);
							console.log(`[collect] Voice extracted: ${v.speaker} from ${src.name}`);
						}

						stats.items_saved++;
						if (stats.sample.length < 5 && Array.isArray(parsed.axes) && parsed.axes.length > 0) {
							stats.sample.push({
								source: src.name, title: item.title.slice(0, 120),
								axes: parsed.axes, relevance: parsed.relevance, shift: parsed.shift,
							});
						}
					} catch (e: any) {
						stats.errors.push("classify " + src.name + ": " + (e?.message ?? e));
					}
				}));
			}
		} catch (e: any) {
			stats.errors.push("fetch " + src.name + ": " + (e?.message ?? e));
		}
	}
	return { duration_ms: Date.now() - startedAt, ...stats };
}


// ═══════════════════════════════════════════════════════════
// HTML view helpers for /protocols/*/view routes
// ═══════════════════════════════════════════════════════════
// Minimal markdown → HTML conversion (no deps) for human-readable
// in-browser viewing. Existing /protocols/* endpoints continue to
// serve text/markdown for API clients.

function escapeHtml(s: string): string {
	return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/**
 * Strip markdown-link structure characters from an arbitrary label
 * (e.g. an RSS title) before embedding it into a markdown link.
 * Prevents titles like "Foo](javascript:...)" from injecting hrefs.
 */
function sanitizeLinkLabel(s: string): string {
	return String(s ?? "").replace(/[\[\]()]/g, "");
}

function renderInline(text: string): string {
	let s = escapeHtml(text);
	s = s.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, txt, href) => {
		try {
			const u = new URL(href);
			if (u.protocol !== 'http:' && u.protocol !== 'https:') return txt;
		} catch {
			return txt;
		}
		return '<a href="' + href + '" target="_blank" rel="noopener noreferrer">' + txt + '</a>';
	});
	s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
	s = s.replace(/`([^`]+)`/g, '<code>$1</code>');
	return s;
}

function renderMarkdownToHtml(md: string): string {
	const lines = md.split('\n');
	const out: string[] = [];
	let inList = false, inCode = false;
	let codeBuf: string[] = [];
	for (const line of lines) {
		if (line.startsWith('```')) {
			if (inCode) { out.push('<pre><code>' + escapeHtml(codeBuf.join('\n')) + '</code></pre>'); codeBuf = []; inCode = false; }
			else { inCode = true; }
			continue;
		}
		if (inCode) { codeBuf.push(line); continue; }
		const h = line.match(/^(#{1,6})\s+(.*)$/);
		if (h) {
			if (inList) { out.push('</ul>'); inList = false; }
			const lvl = h[1].length;
			out.push('<h' + lvl + '>' + renderInline(h[2]) + '</h' + lvl + '>');
			continue;
		}
		if (/^\s*[-*]\s+/.test(line)) {
			if (!inList) { out.push('<ul>'); inList = true; }
			out.push('<li>' + renderInline(line.replace(/^\s*[-*]\s+/, '')) + '</li>');
			continue;
		}
		if (inList) { out.push('</ul>'); inList = false; }
		if (line.trim() === '') { out.push(''); continue; }
		if (line.trim() === '---') { out.push('<hr>'); continue; }
		out.push('<p>' + renderInline(line) + '</p>');
	}
	if (inList) out.push('</ul>');
	if (inCode) out.push('<pre><code>' + escapeHtml(codeBuf.join('\n')) + '</code></pre>');
	return out.join('\n');
}

function htmlPage(title: string, bodyHtml: string, lang: string = 'en'): string {
	return '<!DOCTYPE html>\n<html lang="' + lang + '">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>' + escapeHtml(title) + '</title>\n<style>\n:root{color-scheme:light dark}\nbody{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;max-width:860px;margin:0 auto;padding:24px;line-height:1.6;color:#1a1a1a;background:#fafafa}\n@media(prefers-color-scheme:dark){body{color:#e8e8e8;background:#121212}a{color:#6cb6ff}}\nh1,h2,h3,h4{border-bottom:1px solid rgba(127,127,127,.2);padding-bottom:.3em}\na{color:#0066cc;text-decoration:none}\na:hover{text-decoration:underline}\ncode{background:rgba(127,127,127,.15);padding:2px 5px;border-radius:3px;font-size:.9em}\npre{background:rgba(127,127,127,.1);padding:12px;border-radius:6px;overflow-x:auto}\npre code{background:none;padding:0}\nhr{border:0;border-top:1px solid rgba(127,127,127,.3);margin:24px 0}\nul{padding-left:1.4em}\n</style>\n</head>\n<body>\n' + bodyHtml + '\n<hr>\n<p style="font-size:.85em;color:#888"><a href="https://github.com/VQQLK/Human-AI-Monitor">Human-AI Monitor</a></p>\n</body>\n</html>';
}

export function getWeekRange(offsetWeeks: number): any {
	const now = new Date();
	const day = now.getUTCDay();
	const diff = (day + 6) % 7;
	const monday = new Date(now);
	monday.setUTCDate(now.getUTCDate() - diff - 7 * offsetWeeks);
	const sunday = new Date(monday);
	sunday.setUTCDate(monday.getUTCDate() + 6);
	return {
		// Week range: Monday (start) through Sunday (end)
		start: monday.toISOString().slice(0, 10),
		end: sunday.toISOString().slice(0, 10),
		// For SQL filtering: Monday through Sunday
		filterStart: monday.toISOString().slice(0, 10),
		filterEnd: sunday.toISOString().slice(0, 10),
	};
}

// DRAFT protocol for current (still-open) week — read-only, not saved to DB
// Used by /protocols/current endpoint for monitoring and debugging
async function buildDraftProtocolMarkdown(env: Env, range: any, isInterim: boolean = false): Promise<string> {
	const res = await env.DB.prepare(
		"SELECT title, url, source, date, axes, relevance, shift, direction, reasoning, temporal_status, event_date FROM items WHERE date >= ? AND date <= ? AND (temporal_status IS NULL OR temporal_status != 'stale_forecast') ORDER BY relevance DESC LIMIT 500"
	).bind(range.filterStart, range.filterEnd).all();
	const items: any[] = res.results ?? [];
	
	// Post-process: auto-detect stale_forecast based on event_date
	const today = new Date().toISOString().split('T')[0]; // YYYY-MM-DD
	for (const item of items) {
		if (item.temporal_status === 'future_event' && item.event_date) {
			// If event_date is in the past, it's actually a stale forecast
			if (item.event_date < today) {
				item.temporal_status = 'stale_forecast';
			}
		}
	}
	
	// Filter out stale_forecast items
	const filteredItems = items.filter(item => item.temporal_status !== 'stale_forecast');
	
	const byAxis: any = {};
	for (const it of filteredItems) {
		try {
			const axes = JSON.parse(it.axes ?? "[]");
			for (const a of axes) {
				if (!byAxis[a]) byAxis[a] = [];
				byAxis[a].push(it);
			}
		} catch (e) {}
	}
	// Read Gap from gap_history (read-only; do NOT recompute — Monte Carlo is expensive).
	// Same source as /gap endpoint. Draft is a view, not a compute step.
	const gapRow: any = await env.DB.prepare(
		"SELECT ai_score, human_score, gap, interpretation FROM gap_history WHERE week_start = ? LIMIT 1"
	).bind(range.start).first();
	const gapResult = gapRow
		? {
			aiScore: gapRow.ai_score,
			humanScore: gapRow.human_score,
			gap: gapRow.gap,
			interpretation: gapRow.interpretation ?? "no data",
		}
		: null;
	const shifts = filteredItems.filter((it) => it.shift === "yes").length;
	const lines: string[] = [];
	lines.push(isInterim
		? "# Humanity-AI Monitor Protocol (INTERIM)"
		: "# Humanity-AI Monitor Protocol (DRAFT)");
	lines.push("## Week: " + range.filterStart + " — " + range.filterEnd + " (Protocol ID: " + range.filterEnd + ")");
	lines.push("");
	if (isInterim) {
		lines.push("**ℹ️ INTERIM: Interim protocol for the current week. Final version will be generated on Monday at 13:45 UTC.**");
		lines.push("**This protocol IS saved to database (is_interim = 1).**");
	} else {
		lines.push("**⚠️ DRAFT: This week is still open. This protocol is NOT saved to database.**");
		lines.push("**Final version will be automatically generated on Monday at 13:45 UTC.**");
	}
	lines.push("");
	lines.push("**Items collected:** " + filteredItems.length);
	lines.push("**Shifts detected:** " + shifts);
	lines.push("");
	if (gapResult) {
		lines.push("### Gap Index");
		lines.push("- AI score: " + Number(gapResult.aiScore).toFixed(3));
		lines.push("- Human score: " + Number(gapResult.humanScore).toFixed(3));
		lines.push("- **Gap: " + Number(gapResult.gap).toFixed(3) + "** (" + gapResult.interpretation + ")");
		lines.push("");
	}
	lines.push("---");
	lines.push("");
	lines.push("## AI Axes (RSI)");
	lines.push("");
	for (const axis of AI_AXES) {
		lines.push("### " + axis);
		lines.push("");
		const list = byAxis[axis] ?? [];
		if (list.length === 0) { lines.push("_No signals this week._"); lines.push(""); continue; }
		for (const it of list.slice(0, 5)) {
			const marker = it.shift === "yes" ? "🔴" : it.shift === "no" ? "🟢" : "🟡";
			lines.push("- " + marker + " [" + sanitizeLinkLabel(it.title) + "](" + it.url + ") — " + sanitizeLinkLabel(it.source));
			if (it.reasoning) lines.push("  - " + it.reasoning);
		}
		lines.push("");
	}
	lines.push("## Human Axes (HHI)");
	lines.push("");
	for (const axis of HUMAN_AXES) {
		lines.push("### " + axis);
		lines.push("");
		const list = byAxis[axis] ?? [];
		if (list.length === 0) { lines.push("_No signals this week._"); lines.push(""); continue; }
		for (const it of list.slice(0, 5)) {
			const marker = it.shift === "yes" ? "🔴" : it.shift === "no" ? "🟢" : "🟡";
			lines.push("- " + marker + " [" + sanitizeLinkLabel(it.title) + "](" + it.url + ") — " + sanitizeLinkLabel(it.source));
			if (it.reasoning) lines.push("  - " + it.reasoning);
		}
		lines.push("");
	}
	lines.push("---");
	lines.push("");
	return lines.join("\n");
}

async function buildProtocolMarkdown(env: Env, range: any): Promise<string> {
	const res = await env.DB.prepare(
		"SELECT title, url, source, date, axes, relevance, shift, direction, reasoning, temporal_status, event_date FROM items WHERE date >= ? AND date <= ? AND (temporal_status IS NULL OR temporal_status != 'stale_forecast') ORDER BY relevance DESC LIMIT 500"
	).bind(range.filterStart, range.filterEnd).all();
	const items: any[] = res.results ?? [];
	
	// Post-process: auto-detect stale_forecast based on event_date
	const today = new Date().toISOString().split('T')[0]; // YYYY-MM-DD
	for (const item of items) {
		if (item.temporal_status === 'future_event' && item.event_date) {
			// If event_date is in the past, it's actually a stale forecast
			if (item.event_date < today) {
				item.temporal_status = 'stale_forecast';
			}
		}
	}
	
	// Filter out stale_forecast items
	const filteredItems = items.filter(item => item.temporal_status !== 'stale_forecast');
	
	const byAxis: any = {};
	for (const it of filteredItems) {
		try {
			const axes = JSON.parse(it.axes ?? "[]");
			for (const a of axes) {
				if (!byAxis[a]) byAxis[a] = [];
				byAxis[a].push(it);
			}
		} catch (e) {}
	}
	const gap: any = await env.DB.prepare(
		"SELECT * FROM gap_history WHERE week_start = ? LIMIT 1"
	).bind(range.start).first();
	const shifts = filteredItems.filter((it) => it.shift === "yes").length;
	const lines: string[] = [];
	lines.push("# Humanity-AI Monitor Protocol");
	lines.push("## Week: " + range.filterStart + " — " + range.filterEnd + " (Protocol ID: " + range.filterEnd + ")");
	lines.push("");
	lines.push("**Items collected:** " + filteredItems.length);
	lines.push("**Shifts detected:** " + shifts);
	lines.push("");
	if (gap) {
		lines.push("### Gap Index");
		lines.push("- AI score: " + Number(gap.ai_score).toFixed(3));
		lines.push("- Human score: " + Number(gap.human_score).toFixed(3));
		lines.push("- **Gap: " + Number(gap.gap).toFixed(3) + "** (" + gap.interpretation + ")");
		lines.push("");
	}
	lines.push("---");
	lines.push("");
	lines.push("## AI Axes (RSI)");
	lines.push("");
	for (const axis of AI_AXES) {
		lines.push("### " + axis);
		lines.push("");
		const list = byAxis[axis] ?? [];
		if (list.length === 0) { lines.push("_No signals this week._"); lines.push(""); continue; }
		for (const it of list.slice(0, 5)) {
			const marker = it.shift === "yes" ? "🔴" : it.shift === "no" ? "🟢" : "🟡";
			lines.push("- " + marker + " [" + sanitizeLinkLabel(it.title) + "](" + it.url + ") — " + sanitizeLinkLabel(it.source));
			if (it.reasoning) lines.push("  - " + it.reasoning);
		}
		lines.push("");
	}
	lines.push("## Human Axes (HHI)");
	lines.push("");
	for (const axis of HUMAN_AXES) {
		lines.push("### " + axis);
		lines.push("");
		const list = byAxis[axis] ?? [];
		if (list.length === 0) { lines.push("_No signals this week._"); lines.push(""); continue; }
		for (const it of list.slice(0, 5)) {
			const marker = it.shift === "yes" ? "🔴" : it.shift === "no" ? "🟢" : "🟡";
			lines.push("- " + marker + " [" + sanitizeLinkLabel(it.title) + "](" + it.url + ") — " + sanitizeLinkLabel(it.source));
			if (it.reasoning) lines.push("  - " + it.reasoning);
		}
		lines.push("");
	}
	lines.push("---");
	lines.push("");
	return lines.join("\n");
}

async function countItemsUpTo(env: Env, filterStart: string, filterEnd: string): Promise<number> {
	// Cumulative item count from filterStart to filterEnd (inclusive).
	// Same filter as countProtocolItems(), but with explicit end date
	// instead of "today". Used by persistDailySnapshot() so each daily
	// snapshot stores the count that was actually available at that moment.
	const res = await env.DB.prepare(
		"SELECT temporal_status, event_date FROM items " +
		"WHERE date >= ? AND date <= ? " +
		"AND (temporal_status IS NULL OR temporal_status != 'stale_forecast')"
	).bind(filterStart, filterEnd).all();
	const rows: any[] = res.results ?? [];
	let items = 0;
	for (const r of rows) {
		if (r.temporal_status === 'future_event' && r.event_date && r.event_date < filterEnd) continue;
		items++;
	}
	return items;
}

async function countProtocolItems(env: Env, range: any): Promise<{ items: number; shifts: number }> {
	// Same filter + JS post-processing as build*ProtocolMarkdown, so that
	// protocols.items_count matches the "Items collected" line in the
	// generated markdown. Two-level filter:
	//   1. SQL: exclude temporal_status = 'stale_forecast'
	//   2. JS:  reclassify future_event with past event_date as stale
	const res = await env.DB.prepare(
		"SELECT temporal_status, event_date, shift FROM items " +
		"WHERE date >= ? AND date <= ? " +
		"AND (temporal_status IS NULL OR temporal_status != 'stale_forecast')"
	).bind(range.filterStart, range.filterEnd).all();
	const rows: any[] = res.results ?? [];
	const today = new Date().toISOString().split('T')[0];
	let items = 0;
	let shifts = 0;
	for (const r of rows) {
		if (r.temporal_status === 'future_event' && r.event_date && r.event_date < today) continue;
		items++;
		if (r.shift === 'yes') shifts++;
	}
	return { items, shifts };
}

// Persist a daily snapshot row (idempotent on snapshot_date).
// Written by both generateInterimProtocol (is_interim=1) and
// generateAndSaveProtocol (is_interim=0).
async function persistDailySnapshot(
	env: Env,
	gapResult: GapResult,
	range: { start: string; end: string },
	isInterim: boolean,
	itemsCount: number,
): Promise<void> {
	// FINAL is one per week. Regenerating a closed week must not leave
	// stale snapshots behind. Delete any prior FINAL snapshot for the same
	// week_start before inserting the new one. INTERIM snapshots accumulate
	// one per day and are intentionally not deleted.
	if (!isInterim) {
		await env.DB.prepare(
			"DELETE FROM daily_snapshots WHERE week_start = ? AND is_interim = 0"
		).bind(range.start).run();
	}
	const snapshotDate = new Date().toISOString().slice(0, 10);
	const recordedAt = new Date().toISOString();
	await env.DB.prepare(
		"INSERT OR REPLACE INTO daily_snapshots ("
		+ "snapshot_date, week_start, week_end, "
		+ "ai_score, human_score, gap, "
		+ "gap_ci95_low, gap_ci95_high, gap_std, "
		+ "sample_size, is_interim, method, recorded_at, "
		+ "items_count"
		+ ") VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?"
		+ ")"
	).bind(
		snapshotDate, range.start, range.end,
		gapResult.aiScore, gapResult.humanScore, gapResult.gap,
		gapResult.gapCi95[0], gapResult.gapCi95[1], gapResult.gapStd,
		gapResult.sampleSize, isInterim ? 1 : 0,
		gapResult.method, recordedAt,
		itemsCount,
	).run();
}

export async function generateAndSaveProtocol(env: Env, offsetWeeks: number): Promise<any> {
	// Guard: refuse to generate protocol for the current (still-open) week.
	// The cron uses offsetWeeks=1 (previous closed week). Direct calls with
	// offsetWeeks=0 would write partial data (e.g., h1_agency=0, hexad=0 from
	// incomplete item count). See /generate endpoint for user-facing message.
	if (offsetWeeks < 1) {
		throw new Error(
			"Refusing to generate protocol for still-open week (offset=" + offsetWeeks + "). " +
			"Use offset >= 1 (previous closed week). Cron uses offset=1."
		);
	}

	const range = getWeekRange(offsetWeeks);
	// Compute Gap BEFORE building markdown, so buildProtocolMarkdown reads fresh gap_history
	// Reproducible Monte Carlo: seed from week_start (bayesian_framework.md §3.9)
	const gapResult = await computeGapIndex(env, range, mulberry32(seedFromString(range.start)));
	
	// Persist to gap_history (read by buildProtocolMarkdown and /gap endpoint)
	// Bayesian v2: point estimate + 95% credible interval + significance + stability
	await env.DB.prepare(
		"INSERT OR REPLACE INTO gap_history ("
		+ "week_start, ai_score, human_score, gap, interpretation, recorded_at, "
		+ "gap_ci95_low, gap_ci95_high, gap_std, "
		+ "ai_score_ci95_low, ai_score_ci95_high, "
		+ "human_score_ci95_low, human_score_ci95_high, "
		+ "sample_size, statistically_significant, method, instrument"
		+ ") VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
	).bind(
		range.start,
		gapResult.aiScore, gapResult.humanScore, gapResult.gap,
		gapResult.interpretation, new Date().toISOString(),
		gapResult.gapCi95[0], gapResult.gapCi95[1], gapResult.gapStd,
		gapResult.aiScoreCi95[0], gapResult.aiScoreCi95[1],
		gapResult.humanScoreCi95[0], gapResult.humanScoreCi95[1],
		gapResult.sampleSize, gapResult.statisticallySignificant ? 1 : 0,
		gapResult.method,
		JSON.stringify(gapResult.instrument)
	).run();

	// Persist daily snapshot (is_interim = 0, FINAL)
	const today = new Date().toISOString().slice(0, 10);
	const endDate = today < range.filterEnd ? today : range.filterEnd;
	const itemsCountForSnapshot = await countItemsUpTo(env, range.filterStart, endDate);
	await persistDailySnapshot(env, gapResult, range, false, itemsCountForSnapshot);
	
	// Persist axis posteriors to index_history
	// (mean + CI95 + std + α + β + per-axis sample size).
	// See migration 0012. Legacy rows: these columns are NULL.
	for (const [axis, s] of Object.entries(gapResult.axisSummaries)) {
		await env.DB.prepare(
			"INSERT OR REPLACE INTO index_history " +
			"(axis, level, date, note, recorded_at, " +
			" level_ci95_low, level_ci95_high, level_std, alpha, beta, sample_size) " +
			"VALUES (?,?,?,?,?,?,?,?,?,?,?)"
		).bind(
			axis, s.mean, range.start,
			'Bayesian posterior (Beta)',
			new Date().toISOString(),
			s.ci95Low, s.ci95High, s.std,
			s.alpha, s.beta, s.sampleSize
		).run();
	}
	
	// Build markdown AFTER gap_history + index_history are written,
	// so the Gap section reads the fresh row for THIS week.
	const { items: itemsCount, shifts: shiftsCount } = await countProtocolItems(env, range);
	const markdown = await buildProtocolMarkdown(env, range);
	const path = "data/protocols/" + range.start + ".md";
	// UPSERT: preserve content_ru / content_zh across regenerations.
	// INSERT OR REPLACE would DELETE+INSERT, wiping translations (both columns unlisted).
	await env.DB.prepare(
		`INSERT INTO protocols (week_start, week_end, ai_score, human_score, gap_index, items_count, shifts_count, path, generated_at, content, is_interim)
		 VALUES (?,?,?,?,?,?,?,?,?,?,?)
		 ON CONFLICT(week_start) DO UPDATE SET
		   week_end      = excluded.week_end,
		   ai_score      = excluded.ai_score,
		   human_score   = excluded.human_score,
		   gap_index     = excluded.gap_index,
		   items_count   = excluded.items_count,
		   shifts_count  = excluded.shifts_count,
		   path          = excluded.path,
		   generated_at  = excluded.generated_at,
		   content       = excluded.content,
		   is_interim    = excluded.is_interim
		   -- content_ru and content_zh intentionally NOT touched: preserved across regenerations`
	).bind(
		range.start, range.end,
		gapResult.aiScore, gapResult.humanScore, gapResult.gap,
		itemsCount, shiftsCount, path, new Date().toISOString(), markdown, 0
	).run();
	return {
		week_start: range.start, week_end: range.end,
		items_count: itemsCount, shifts_count: shiftsCount,
		bytes: markdown.length,
	};
}
// Generate INTERIM protocol for current (still-open) week — used on Fridays
// This gives a "snapshot" of accumulated data mid-week (5 days: Mon-Fri)

// Phase 3: Translate existing protocol to Russian and Chinese
// Called via separate cron (5 minutes after generation) to stay under 50-subrequest limit
async function translateAndSaveProtocol(env: Env, weekStart: string): Promise<any> {
	const row: any = await env.DB.prepare(
		"SELECT content, week_end FROM protocols WHERE week_start = ?"
	).bind(weekStart).first();
	if (!row || !row.content) {
		return { error: "Protocol not found or no English content" };
	}
	const englishMarkdown = row.content;
	const weekEnd = row.week_end;

	console.log("[translate] Translating protocol " + weekStart + " to Russian...");
	const russianMarkdown = await translateProtocolMarkdown(env, englishMarkdown, 'ru');

	console.log("[translate] Translating protocol " + weekStart + " to Chinese...");
	const chineseMarkdown = await translateProtocolMarkdown(env, englishMarkdown, 'zh');

	await env.DB.prepare(
		"UPDATE protocols SET content_ru = ?, content_zh = ? WHERE week_start = ?"
	).bind(russianMarkdown, chineseMarkdown, weekStart).run();

	console.log("[translate] Protocol " + weekStart + " translated successfully");
	return {
		week_start: weekStart,
		week_end: weekEnd,
		ru_bytes: russianMarkdown.length,
		zh_bytes: chineseMarkdown.length,
	};
}

async function generateInterimProtocol(env: Env, offsetWeeks: number): Promise<any> {
	const range = getWeekRange(offsetWeeks);
	// Compute Gap BEFORE building markdown, so buildDraftProtocolMarkdown reads fresh gap_history
	// Reproducible Monte Carlo: seed from week_start (bayesian_framework.md §3.9)
	const gapResult = await computeGapIndex(env, range, mulberry32(seedFromString(range.start)));

	// Persist to gap_history (read by /gap and /protocols/current)
	// Bayesian v2: point estimate + 95% credible interval + significance + stability
	await env.DB.prepare(
		"INSERT OR REPLACE INTO gap_history ("
		+ "week_start, ai_score, human_score, gap, interpretation, recorded_at, "
		+ "gap_ci95_low, gap_ci95_high, gap_std, "
		+ "ai_score_ci95_low, ai_score_ci95_high, "
		+ "human_score_ci95_low, human_score_ci95_high, "
		+ "sample_size, statistically_significant, method, instrument"
		+ ") VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
	).bind(
		range.start,
		gapResult.aiScore, gapResult.humanScore, gapResult.gap,
		gapResult.interpretation, new Date().toISOString(),
		gapResult.gapCi95[0], gapResult.gapCi95[1], gapResult.gapStd,
		gapResult.aiScoreCi95[0], gapResult.aiScoreCi95[1],
		gapResult.humanScoreCi95[0], gapResult.humanScoreCi95[1],
		gapResult.sampleSize, gapResult.statisticallySignificant ? 1 : 0,
		gapResult.method,
		JSON.stringify(gapResult.instrument)
	).run();

	// Persist daily snapshot (is_interim = 1, INTERIM)
	const today = new Date().toISOString().slice(0, 10);
	const endDate = today < range.filterEnd ? today : range.filterEnd;
	const itemsCountForSnapshot = await countItemsUpTo(env, range.filterStart, endDate);
	await persistDailySnapshot(env, gapResult, range, true, itemsCountForSnapshot);

	// Persist axis posteriors to index_history
	// (mean + CI95 + std + α + β + per-axis sample size).
	// See migration 0012. Legacy rows: these columns are NULL.
	for (const [axis, s] of Object.entries(gapResult.axisSummaries)) {
		await env.DB.prepare(
			"INSERT OR REPLACE INTO index_history " +
			"(axis, level, date, note, recorded_at, " +
			" level_ci95_low, level_ci95_high, level_std, alpha, beta, sample_size) " +
			"VALUES (?,?,?,?,?,?,?,?,?,?,?)"
		).bind(
			axis, s.mean, range.start,
			'Bayesian posterior (Beta)',
			new Date().toISOString(),
			s.ci95Low, s.ci95High, s.std,
			s.alpha, s.beta, s.sampleSize
		).run();
	}

	// Build markdown AFTER gap_history + index_history are written,
	// so the Gap section reads the fresh row for THIS week.
	const { items: itemsCount, shifts: shiftsCount } = await countProtocolItems(env, range);
	const markdown = await buildDraftProtocolMarkdown(env, range, true);
	const path = "data/protocols/" + range.start + ".interim.md";
	
	// UPSERT: preserve content_ru / content_zh across regenerations.
	// is_interim flips back to 0 when the FINAL for the same week is generated.
	await env.DB.prepare(
		`INSERT INTO protocols (week_start, week_end, ai_score, human_score, gap_index, items_count, shifts_count, path, generated_at, content, is_interim)
		 VALUES (?,?,?,?,?,?,?,?,?,?,?)
		 ON CONFLICT(week_start) DO UPDATE SET
		   week_end      = excluded.week_end,
		   ai_score      = excluded.ai_score,
		   human_score   = excluded.human_score,
		   gap_index     = excluded.gap_index,
		   items_count   = excluded.items_count,
		   shifts_count  = excluded.shifts_count,
		   path          = excluded.path,
		   generated_at  = excluded.generated_at,
		   content       = excluded.content,
		   is_interim    = excluded.is_interim
		   -- content_ru and content_zh intentionally NOT touched: preserved across regenerations`
	).bind(
		range.start, range.end,
		gapResult.aiScore, gapResult.humanScore, gapResult.gap,
		itemsCount, shiftsCount, path, new Date().toISOString(), markdown, 1
	).run();
	return {
		week_start: range.start, week_end: range.end,
		items_count: itemsCount, shifts_count: shiftsCount,
		bytes: markdown.length,
		is_interim: true,
	};
}



// 5 cron triggers (Cloudflare Free plan limit). Offsets/limits are computed
// at runtime by computeBatches() from SOURCES.length — no manual re-check
// when sources change. Capacity (44) refuses loudly via cron_drift_events.
// Enforced by test/cron-batching.spec.ts (property tests) + repo_audit.py.
export const CRON_BATCH_META: Record<string, { batch: number; maxPerSource: number; generateProtocol: boolean }> = {
	"0 15 * * *":  { batch: 1, maxPerSource: 10, generateProtocol: false },
	"15 15 * * *":  { batch: 2, maxPerSource: 10, generateProtocol: false },
	"30 15 * * *":  { batch: 3, maxPerSource: 10, generateProtocol: false },
	"0 16 * * *":  { batch: 4, maxPerSource: 10, generateProtocol: true },
};
export const SUBREQUEST_LIMIT = 50;
export const EXTERNAL_LIMIT = 50;
export const INTERNAL_LIMIT = 1000;

// ── Neuron budget guard ──────────────────────────────────────
// Cloudflare Workers AI Free Tier: 10,000 Neurons/day.
// qwen3.8-27b: ~49.5 Neurons/call (500 input + 100 output tokens).
// Hard cap at 180 calls/day = 8,910 Neurons (leaves 10% headroom).
const MAX_AI_CALLS_PER_DAY = 180;
const NEURONS_PER_CALL_EST = 50;

async function getAiCallsToday(env: Env): Promise<number> {
	const today = new Date().toISOString().slice(0, 10);
	const row: any = await env.DB.prepare(
		"SELECT calls FROM daily_ai_usage WHERE date = ?"
	).bind(today).first();
	return row?.calls ?? 0;
}

async function incrementAiCalls(env: Env, count: number = 1): Promise<void> {
	const today = new Date().toISOString().slice(0, 10);
	await env.DB.prepare(
		"INSERT INTO daily_ai_usage (date, calls) VALUES (?, ?) " +
		"ON CONFLICT(date) DO UPDATE SET calls = calls + ?"
	).bind(today, count, count).run();
}

export const BATCH_MAX_SOURCES = Object.values(CRON_BATCH_META)
	.reduce((s, m) => {
		const externalCap = Math.floor(EXTERNAL_LIMIT / 1);
		const internalCap = Math.floor(INTERNAL_LIMIT / (m.maxPerSource * 3));
		return s + Math.min(externalCap, internalCap);
	}, 0);

export function computeBatches(n: number): Record<string, { offset: number; limit: number; batch: number; maxPerSource: number; generateProtocol: boolean }> {
	if (n > BATCH_MAX_SOURCES) {
		throw new Error("SOURCES.length=" + n + " exceeds batching capacity " + BATCH_MAX_SOURCES + " (external=" + EXTERNAL_LIMIT + " internal=" + INTERNAL_LIMIT + ")");
	}
	const metas = Object.entries(CRON_BATCH_META).sort((a, b) => a[1].batch - b[1].batch);
	const out: Record<string, { offset: number; limit: number; batch: number; maxPerSource: number; generateProtocol: boolean }> = {};
	let offset = 0;
	metas.forEach(([cron, m], idx) => {
		const externalCap = Math.floor(EXTERNAL_LIMIT / 1);
		const internalCap = Math.floor(INTERNAL_LIMIT / (m.maxPerSource * 3));
		const cap = Math.min(externalCap, internalCap);
		const remaining = metas.length - idx;
		const take = Math.min(cap, Math.ceil((n - offset) / remaining), n - offset);
		out[cron] = { offset, limit: take, batch: m.batch, maxPerSource: m.maxPerSource, generateProtocol: m.generateProtocol };
		offset += take;
	});
	return out;
}
async function tryAcquireLock(env: Env, owner: string): Promise<boolean> {
  // 1. Атомарная попытка взять/перехватить истёкший лок
  await env.DB.prepare(`
    INSERT INTO cycle_lock (lock_key, owner, acquired_at, expires_at)
    VALUES ('collect', ?, datetime('now'), datetime('now', '+1 hour'))
    ON CONFLICT(lock_key) DO UPDATE SET
      owner = excluded.owner,
      acquired_at = excluded.acquired_at,
      expires_at = excluded.expires_at
    WHERE cycle_lock.expires_at < datetime('now')
  `).bind(owner).run();

  // 2. Надёжная проверка: лок наш только если owner совпадает И не истёк
  const row: any = await env.DB.prepare(
    "SELECT owner FROM cycle_lock WHERE lock_key = 'collect' AND expires_at >= datetime('now')"
  ).first();
  return row?.owner === owner;
}

async function runCollectionCycle(
  env: Env,
  ctx: ExecutionContext,
  batch: number,
  generateProtocol: boolean,
  scheduledTime?: string
): Promise<{ processed: boolean; reason: string }> {
  const owner = `batch-${batch}-${Date.now()}-${Math.random().toString(36).slice(2,8)}`;
  const locked = await tryAcquireLock(env, owner);
  if (!locked) {
    return { processed: false, reason: 'locked' };
  }

  let batchConfig: Record<string, { offset: number; limit: number; batch: number; maxPerSource: number; generateProtocol: boolean }>;
  try {
    batchConfig = computeBatches(SOURCES.length);
  } catch (capErr) {
    console.error("[cycle] BATCH CAPACITY EXCEEDED: " + (capErr as Error).message);
    return { processed: false, reason: 'capacity_exceeded' };
  }

  const cronKey = Object.keys(batchConfig).find(k => batchConfig[k].batch === batch);
  if (!cronKey) {
    return { processed: false, reason: 'batch_not_found' };
  }
  const cfg = batchConfig[cronKey];

  try {
    const collectResult = await runCollection(env, cfg.limit, cfg.maxPerSource, cfg.offset);
    console.log("[cycle] collected: " + JSON.stringify(collectResult));

    if (generateProtocol) {
      const refTime = scheduledTime ? new Date(scheduledTime) : new Date();
      const isMonday = refTime.getUTCDay() === 1;
      if (isMonday) {
        const gen = await generateAndSaveProtocol(env, 1);
        console.log("[cycle] final protocol: " + JSON.stringify(gen));
      } else {
        const gen = await generateInterimProtocol(env, 0);
        console.log("[cycle] interim protocol: " + JSON.stringify(gen));
      }
    }

    return { processed: true, reason: 'collected' };
  } catch (e) {
    console.error("[cycle] error: " + (e as Error).message);
    return { processed: false, reason: 'error: ' + (e as Error).message };
  }
}

async function handleDedicatedDispatch(env: Env): Promise<void> {
	const now = new Date();
	const day = now.getUTCDay();
	const diff = now.getUTCDate() - day + (day === 0 ? -6 : 1);
	const monday = new Date(now);
	monday.setUTCDate(diff);
	// On Monday the OPEN week has no protocol row yet (first interim ~17:32 UTC),
	// so /translate/<open-week> returns {error: "Protocol not found"} and the
	// dispatched workflow fails fast (runs #37/#46/#56 — every Monday 16:05).
	// The just-CLOSED week's FINAL was regenerated minutes ago (16:00 cron,
	// offset=1) and its ru/zh must be re-translated from the FINAL content —
	// target that week instead.
	const target = new Date(monday);
	if (day === 1) target.setUTCDate(target.getUTCDate() - 7);
	const weekToTranslate = target.toISOString().split("T")[0];

	try {
		const existing = await env.DB.prepare(
			"SELECT content_ru FROM protocols WHERE week_start = ?"
		).bind(weekToTranslate).first<{ content_ru: string | null }>();

		const isMonday = day === 1;
		if (!isMonday && existing?.content_ru) {
			console.log("[dispatch] skip: " + weekToTranslate + " already translated (non-Monday)");
			// do not return — sync dispatch below must still run
		} else {
		const res = await fetch(
			"https://api.github.com/repos/VQQLK/Human-AI-Monitor/actions/workflows/translate-protocols.yml/dispatches",
			{
				method: "POST",
				headers: {
					"Accept": "application/vnd.github+json",
					"Authorization": "Bearer " + env.GITHUB_PAT,
					"User-Agent": "human-ai-monitor-worker",
					"X-GitHub-Api-Version": "2022-11-28",
				},
				body: JSON.stringify({ ref: "main", inputs: { week: weekToTranslate } }),
			}
		);
		console.log("[dispatch] translate-protocols HTTP " + res.status + " (week=" + weekToTranslate + ")");
		if (!res.ok) {
			const txt = await res.text();
			console.error("[dispatch] body: " + txt.slice(0, 300));
		}
		}
	} catch (e) {
		console.error("[dispatch] translate error: " + (e as Error).message);
	}

	// Dispatch sync-protocols (README update) — separate try/catch, always runs
	try {
		const syncRes = await fetch(
			"https://api.github.com/repos/VQQLK/Human-AI-Monitor/actions/workflows/sync-protocols.yml/dispatches",
			{
				method: "POST",
				headers: {
					"Accept": "application/vnd.github+json",
					"Authorization": "Bearer " + env.GITHUB_PAT,
					"User-Agent": "human-ai-monitor-worker",
					"X-GitHub-Api-Version": "2022-11-28",
				},
				body: JSON.stringify({ ref: "main" }),
			}
		);
		console.log("[dispatch] sync-protocols HTTP " + syncRes.status);
		if (!syncRes.ok) {
			const txt = await syncRes.text();
			console.error("[dispatch] sync body: " + txt.slice(0, 300));
		}
	} catch (e) {
		console.error("[dispatch] sync error: " + (e as Error).message);
	}
}

export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		const url = new URL(request.url);
		const path = url.pathname;

		const SECURITY_HEADERS = {
			"X-Content-Type-Options": "nosniff",
			"X-Frame-Options": "DENY",
			"Referrer-Policy": "strict-origin-when-cross-origin",
			"Permissions-Policy": "geolocation=(), microphone=(), camera=()",
			"Strict-Transport-Security": "max-age=31536000; includeSubDomains",
			// Second layer against XSS: even if a javascript: URL slips through
			// escapeHtml, the browser refuses to execute it. No <script> in the
			// generated HTML, so script-src 'none' is safe.
			"Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; script-src 'none'; connect-src 'none'; frame-ancestors 'none'",
		};
		const CORS = {
			"Access-Control-Allow-Origin": "*",
			"Access-Control-Allow-Methods": "GET, OPTIONS",
			"Access-Control-Allow-Headers": "Content-Type",
		};
		const json = (data: unknown, status: number) =>
			new Response(JSON.stringify(data, null, 2), {
				status,
				headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-cache, no-store, must-revalidate, max-age=0", "Pragma": "no-cache", "Expires": "0", ...SECURITY_HEADERS, ...CORS },
			});
		if (request.method === "OPTIONS") return new Response(null, { headers: { ...SECURITY_HEADERS, ...CORS } });

		// Authentication: protected paths require a valid Bearer token.
		// See src/auth.ts — supports dual-phase secret rotation.
		if (isProtectedPath(path)) {
			const authResult = await verifyAuth(request, env);
			if (!authResult.ok) {
				const ip = request.headers.get("CF-Connecting-IP") || "unknown";
				console.warn(`[auth] DENIED ${path} from ${ip}: ${authResult.reason}`);
				return json({ error: "Unauthorized", reason: authResult.reason }, 401);
			}
			if (authResult.usedSecret === "previous") {
				console.warn(`[auth] ${path} used PREVIOUS secret — update needed`);
			}
		}

		// ═══════════════════════════════════════════════════════════
		// HTTP Method Guard — reject unauthorized methods
		// ═══════════════════════════════════════════════════════════
		// Public API is read-only: only GET, HEAD, OPTIONS are allowed.
		// POST is permitted solely for /translate-document (protected,
		// behind auth — returns 401 without a valid Bearer token).
		// PUT / DELETE / PATCH and any other method → 405 Method Not Allowed.
		{
			const isMethodAllowed =
				request.method === "GET" ||
				request.method === "HEAD" ||
				request.method === "OPTIONS" ||
				(request.method === "POST" && path === "/translate-document");

			if (!isMethodAllowed) {
				return new Response(JSON.stringify({
					error: "Method Not Allowed",
					method: request.method,
					path: path,
					allowed: ["GET", "HEAD", "OPTIONS"],
					hint: "POST is allowed only on /translate-document",
				}, null, 2), {
					status: 405,
					headers: {
						"Allow": "GET, HEAD, OPTIONS, POST (only /translate-document)",
						"Content-Type": "application/json; charset=utf-8",
						...SECURITY_HEADERS,
						...CORS,
					},
				});
			}
		}

		try {
			if (path === "/") {
				return json({
					project: "Human-AI Monitor",
					version: pkg.version,
					github: "https://github.com/VQQLK/Human-AI-Monitor",
					model: env.CLASSIFIER_MODEL,
					sources_count: SOURCES.length,
					endpoints: ["/", "/health", "/drift-events", "/gap", "/gap-history", "/voices", "/protocols", "/protocols/current", "/protocols/current/ru", "/protocols/current/zh", "/protocols/current/view", "/protocols/current/view/ru", "/protocols/current/view/zh", "/protocols/latest/view", "/protocols/latest/view/ru", "/protocols/latest/view/zh", "/protocols/{week}", "/protocols/{week}/content", "/protocols/{week}/content/ru", "/protocols/{week}/content/zh", "/translate-document", "/translate/{week}", "/axes/{axis}", "/axes-history", "/classify", "/verify", "/collect", "/generate", "/export-weekly", "/backfill-voices"],
				}, 200);
			}
			if (path === "/health") {
				let plan: Record<string, { offset: number; limit: number; batch: number; maxPerSource: number; generateProtocol: boolean }> | null = null;
				try {
					plan = computeBatches(SOURCES.length);
				} catch {
					plan = null; // capacity exceeded — /health stays 200, batches_ok=false is the alert
				}
				return json({
					status: "ok",
					ts: Date.now(),
					version: pkg.version,
					sources_count: SOURCES.length,
					batches_planned: plan ? Object.values(plan).reduce((s, b) => s + b.limit, 0) : 0,
					batches_capacity: BATCH_MAX_SOURCES,
					batches_ok: plan !== null,
				}, 200);
			}

			if (path === "/gap") {
				const row: any = await env.DB.prepare("SELECT * FROM gap_history ORDER BY recorded_at DESC LIMIT 1").first();
				if (!row) return json({ error: "No gap data" }, 404);
				if (typeof row.instrument === "string") {
					try { row.instrument = JSON.parse(row.instrument); } catch { /* keep raw */ }
				}
				return json(row, 200);
			}
			if (path === "/daily-snapshots") {
				const limitParam = url.searchParams.get("limit");
				const limit = Math.min(Math.max(parseInt(limitParam || "90", 10) || 90, 1), 365);
				const rows = await env.DB.prepare(
					"SELECT ds.snapshot_date, ds.week_start, ds.week_end, "
					+ "       ds.ai_score, ds.human_score, ds.gap, "
					+ "       ds.gap_ci95_low, ds.gap_ci95_high, ds.gap_std, "
					+ "       ds.sample_size, ds.is_interim, ds.method, ds.recorded_at, "
					+ "       ds.items_count "
					+ "FROM daily_snapshots ds "
					+ "ORDER BY ds.snapshot_date DESC "
					+ "LIMIT ?"
				).bind(limit).all();
				return json({
					count: rows.results?.length ?? 0,
					snapshots: rows.results ?? [],
				}, 200);
			}

			if (path === "/gap-history") {
				// Full history of gap values, one row per week_start (finals + current interim).
				// Joined with protocols to include week_end, items_count, is_interim.
				const histRows = await env.DB.prepare(
					"SELECT g.week_start, p.week_end, p.is_interim, " +
					"       g.ai_score, g.human_score, g.gap, g.interpretation, g.statistically_significant, " +
					"       g.gap_ci95_low, g.gap_ci95_high, " +
					"       g.sample_size, p.items_count, p.shifts_count, " +
					"       g.recorded_at, p.generated_at " +
					"FROM gap_history g " +
					"LEFT JOIN protocols p ON g.week_start = p.week_start " +
					"ORDER BY g.week_start ASC"
				).all();
				const weeks = (histRows.results ?? []).map((r: any) => ({
					week_start: r.week_start,
					week_end: r.week_end,
					is_interim: r.is_interim,
					ai: r.ai_score,
					human: r.human_score,
					gap: r.gap,
					interpretation: r.interpretation,
					statistically_significant: r.statistically_significant,
					gap_ci95_low: r.gap_ci95_low,
					gap_ci95_high: r.gap_ci95_high,
					items: r.items_count,
					sample: r.sample_size,
					shifts: r.shifts_count,
					recorded_at: r.recorded_at,
					generated_at: r.generated_at,
				}));
				return json({ count: weeks.length, weeks }, 200);
			}

			if (path === "/voices") {
				const limitParam = url.searchParams.get("limit");
				const categoryParam = url.searchParams.get("category");
				const limit = Math.min(Math.max(parseInt(limitParam || "20", 10) || 20, 1), 100);

				let query = "SELECT v.id, v.item_hash, v.speaker, v.affiliation, v.category, v.quote, v.quote_ru, v.quote_zh, v.date, v.source, v.relevance, v.axes, v.created_at, i.url FROM voices v LEFT JOIN items i ON v.item_hash = i.hash ";
				const params: any[] = [];

				if (categoryParam) {
					query += "WHERE v.category = ? ";
					params.push(categoryParam);
				}

				query += "ORDER BY v.created_at DESC LIMIT ?";
				params.push(limit);

				const rows = await env.DB.prepare(query).bind(...params).all();
				const voices = (rows.results ?? []).map((r: any) => ({
					id: r.id,
					item_hash: r.item_hash,
					speaker: r.speaker,
					affiliation: r.affiliation,
					category: r.category,
					quote: r.quote,
					quote_ru: r.quote_ru,
					quote_zh: r.quote_zh,
					date: r.date,
					source: r.source,
					relevance: r.relevance,
					axes: JSON.parse(r.axes || "[]"),
					created_at: r.created_at,
					url: r.url ?? null,
				}));

				return json({ count: voices.length, voices }, 200);
			}

			if (path === "/backfill-voices") {
				if (!verifyAuth(request, env)) {
					return json({ error: "Unauthorized" }, 401);
				}
				
				const items = await env.DB.prepare(
					"SELECT hash, title, summary, source, date, relevance, axes FROM items"
				).all();
				
				let extractedItems = 0;
				let savedVoices = 0;
				for (const rawItem of items.results ?? []) {
					const item = rawItem as any;
					const voices = extractVoice({
						title: item.title,
						summary: item.summary,
						source: item.source,
						date: item.date,
						relevance: item.relevance,
						axes: JSON.parse((item.axes as string) || "[]"),
					});
					
					if (voices.length > 0) {
						extractedItems++;
						for (const v of voices) {
							await saveVoice(env.DB, item.hash, v);
							savedVoices++;
						}
					}
				}
				
				return json({ extracted: extractedItems, voices_saved: savedVoices, total: items.results?.length ?? 0 }, 200);
			}

			if (path === "/backfill-topic-relevance") {
				if (!verifyAuth(request, env)) {
					return json({ error: "Unauthorized" }, 401);
				}

				const daysParam = parseInt(url.searchParams.get("days") ?? "10", 10);
				const days = Math.min(Math.max(daysParam, 1), 30);

				const batchSizeParam = parseInt(url.searchParams.get("batchSize") ?? "6", 10);
				const batchSize = Math.min(Math.max(batchSizeParam, 1), 10);

				const startAfter = url.searchParams.get("startAfter") ?? "";

				const today = new Date().toISOString().slice(0, 10);
				const fromDate = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);

				// Build sourceKind map once
				const sourceKind: Record<string, "ai" | "human"> = {};
				for (const src of SOURCES) sourceKind[src.name] = src.kind;

				// Fetch batch of items with NULL topic_relevance
				const rows = await env.DB.prepare(
					"SELECT hash, title, summary, source, date " +
					"FROM items " +
					"WHERE date >= ? AND date <= ? " +
					"  AND topic_relevance IS NULL " +
					"  AND hash > ? " +
					"ORDER BY hash ASC " +
					"LIMIT ?"
				).bind(fromDate, today, startAfter, batchSize).all();

				const results: any[] = [];
				let lastHash = startAfter;
				let processed = 0;
				let errors = 0;

				const BACKFILL_CONCURRENCY = 5;
				const itemsToProcess = rows.results ?? [];
				for (let bi = 0; bi < itemsToProcess.length; bi += BACKFILL_CONCURRENCY) {
					const itemBatch = itemsToProcess.slice(bi, bi + BACKFILL_CONCURRENCY);
					await Promise.all(itemBatch.map(async (raw) => {
					const item: any = raw;
					try {
						const text = (item.title + ". " + item.summary).slice(0, 800) + "\n /no_think";
						const kind = sourceKind[item.source] ?? "ai";
						const systemPrompt = kind === "human" ? getHumanPrompt(today) : getAIPrompt(today);
						const ai: any = await env.AI.run(env.CLASSIFIER_MODEL, {
							messages: [
								{ role: "system", content: systemPrompt },
								{ role: "user", content: text }
							],
						});
						const parsed = validateParsed(parseAIResponse(ai));
						const topicRel = typeof parsed?.topic_relevance === "number"
							? parsed.topic_relevance
							: (typeof parsed?.relevance === "number" ? parsed.relevance : 0.5);

						await env.DB.prepare(
							"UPDATE items SET topic_relevance = ? WHERE hash = ?"
						).bind(topicRel, item.hash).run();

						results.push({
							hash: String(item.hash).slice(0, 12),
							source: item.source,
							kind,
							topic_relevance: topicRel,
						});
						lastHash = item.hash;
						processed++;
					} catch (e) {
						results.push({
							hash: String(item.hash).slice(0, 12),
							error: (e as Error).message,
						});
						errors++;
					}
					}));
					// After batch: advance cursor to max hash (parallel-safe)
					const batchHashes = itemBatch.map((r: any) => r.hash).sort();
					if (batchHashes.length > 0) lastHash = batchHashes[batchHashes.length - 1];
				}

				// Count remaining in the window
				const remainingRes: any = await env.DB.prepare(
					"SELECT COUNT(*) AS cnt FROM items " +
					"WHERE date >= ? AND date <= ? AND topic_relevance IS NULL"
				).bind(fromDate, today).first();

				return json({
					processed,
					errors,
					remaining: remainingRes?.cnt ?? 0,
					startAfter: lastHash,
					fromDate,
					toDate: today,
					results,
				}, 200);
			}
			if (path === "/grab") {
				if (!verifyAuth(request, env)) {
					return json({ error: "Unauthorized" }, 401);
				}

				const targetUrl = url.searchParams.get("url");
				if (!targetUrl) return json({ error: "Missing 'url' param" }, 400);
				if (!targetUrl.startsWith("https://")) return json({ error: "Only https:// URLs allowed" }, 400);

				let parsedUrl: URL;
				try { parsedUrl = new URL(targetUrl); } catch {
					return json({ error: "Invalid URL" }, 400);
				}

				// 1. Fetch HTML
				const r = await fetchWithRetry(targetUrl);
				if (!r.ok) return json({ error: "Fetch failed: HTTP " + r.status }, 502);
				const html = await r.text();

				// 2. Extract meta
				const titleMatch = html.match(/<meta\s+property="og:title"\s+content="([^"]+)"/i)
				                || html.match(/<title>([^<]+)<\/title>/i);
				const summaryMatch = html.match(/<meta\s+property="og:description"\s+content="([^"]+)"/i)
				                  || html.match(/<meta\s+name="description"\s+content="([^"]+)"/i);
				const dateMatch = html.match(/<meta\s+property="article:published_time"\s+content="([^"]+)"/i);

				const title = titleMatch ? titleMatch[1].trim().slice(0, 500) : "";
				const summary = summaryMatch ? summaryMatch[1].trim().slice(0, 1000) : "";
				const itemDate = dateMatch ? dateMatch[1].slice(0, 10) : new Date().toISOString().slice(0, 10);

				if (!title) return json({ error: "No title extracted from HTML" }, 422);

				// 3. Detect source from hostname
				const hostname = parsedUrl.hostname;
				const sourceMatch = SOURCES.find((s) => {
					try { return new URL(s.url).hostname === hostname; } catch { return false; }
				});
				const source = sourceMatch?.name ?? hostname;
				const kind = sourceMatch?.kind ?? "ai";

				// 4. Hash + duplicate check
				const hash = await sha256Hex(targetUrl);
				const existing: any = await env.DB.prepare(
					"SELECT hash FROM items WHERE hash = ?"
				).bind(hash).first();
				if (existing) {
					return json({ status: "already_exists", hash: hash.slice(0, 12), title }, 200);
				}

				// 5. Classify
				const today = new Date().toISOString().slice(0, 10);
				const systemPrompt = kind === "human" ? getHumanPrompt(today) : getAIPrompt(today);
				const ai: any = await env.AI.run(env.CLASSIFIER_MODEL, {
					messages: [
						{ role: "system", content: systemPrompt },
						{ role: "user", content: (title + ". " + summary).slice(0, 800) + "\n /no_think" }
					],
				});
				const parsed = validateParsed(parseAIResponse(ai));
				if (!parsed) return json({ error: "Classification failed" }, 500);

				// 6. INSERT
				await env.DB.prepare(
					"INSERT OR IGNORE INTO items (hash, title, summary, url, source, date, lang, axes, relevance, topic_relevance, shift, direction, reasoning, temporal_status, event_date, collected_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
				).bind(
					hash, title, summary,
					targetUrl.slice(0, 500), source, itemDate, "en",
					JSON.stringify(parsed.axes ?? []),
					typeof parsed.relevance === "number" ? parsed.relevance : 0.5,
					typeof parsed.topic_relevance === "number" ? parsed.topic_relevance : (typeof parsed.relevance === "number" ? parsed.relevance : 0.5),
					String(parsed.shift ?? "uncertain"),
					String(parsed.direction ?? "uncertain"),
					String(parsed.reasoning ?? "").slice(0, 1000),
					String(parsed.temporal_status ?? "static_fact"),
					parsed.event_date || null,
					new Date().toISOString()
				).run();

				// 7. Extract voices
				const voices = extractVoice({
					title, summary, source, date: itemDate,
					relevance: typeof parsed.relevance === 'number' ? parsed.relevance : 0.5,
					topic_relevance: typeof parsed.topic_relevance === 'number' ? parsed.topic_relevance : undefined,
					axes: Array.isArray(parsed.axes) ? parsed.axes : [],
				});
				for (const v of voices) {
					await saveVoice(env.DB, hash, v);
				}

				return json({
					status: "inserted",
					hash: hash.slice(0, 12),
					title,
					source,
					kind,
					date: itemDate,
					relevance: parsed.relevance,
					topic_relevance: parsed.topic_relevance,
					axes: parsed.axes,
					voices_extracted: voices.length,
				}, 200);
			}

			if (path === "/translate-voices") {
				if (!verifyAuth(request, env)) {
					return json({ error: "Unauthorized" }, 401);
				}

				const langParam = url.searchParams.get("lang");
				if (langParam !== "ru" && langParam !== "zh") {
					return json({ error: "Invalid lang. Use 'ru' or 'zh'" }, 400);
				}
				const lang = langParam as "ru" | "zh";

				const limitParam = url.searchParams.get("limit");
				const limit = Math.min(Math.max(parseInt(limitParam || "10", 10) || 10, 1), 20);

				const result = await translateVoicesBatch(env, lang, limit);
				return json(result, 200);
			}
			if (path === "/protocols/current") {
				const range = getWeekRange(0);
				const markdown = await buildDraftProtocolMarkdown(env, range);
				return new Response(markdown, {
					headers: { "Content-Type": "text/markdown; charset=utf-8", "Cache-Control": "no-cache, no-store, must-revalidate, max-age=0", "Pragma": "no-cache", "Expires": "0", "CDN-Cache-Control": "no-store", ...CORS },
				});
			}
			// Phase 3: multilingual draft endpoints
			const currentLangMatch = path.match(/^\/protocols\/current\/(ru|zh)$/);
			if (currentLangMatch) {
				const lang = currentLangMatch[1] as 'ru' | 'zh';
				const range = getWeekRange(0);
				const englishMarkdown = await buildDraftProtocolMarkdown(env, range);
				const translatedMarkdown = await translateProtocolMarkdown(env, englishMarkdown, lang);
				return new Response(translatedMarkdown, {
					headers: { "Content-Type": "text/markdown; charset=utf-8", "Cache-Control": "no-cache, no-store, must-revalidate, max-age=0", "Pragma": "no-cache", "Expires": "0", "CDN-Cache-Control": "no-store", ...CORS },
				});
			}
			// ── HTML view for draft protocol (live, human-readable) ──
			const currentViewMatch = path.match(/^\/protocols\/current\/view(\/(ru|zh))?$/);
			if (currentViewMatch) {
				const lang = (currentViewMatch[2] || "en") as "en" | "ru" | "zh";
				const range = getWeekRange(0);
				// All three languages read the SAME snapshot from DB.
				// This guarantees EN / RU / ZH consistency: one row of protocols,
				// three columns (content, content_ru, content_zh), written by cron.
				// Previous split ("EN builds live, RU/ZH read stored") caused a
				// numeric mismatch (EN=0.66, RU/ZH=0.61) when translation cron
				// failed on 20KB+ markdown (HTTP 000 CPU timeout).
				// Fallback buildDraftProtocolMarkdown only if row is missing
				// (new week, before first interim generation).
				const col = lang === "en" ? "content" : ("content_" + lang);
				const row: any = await env.DB.prepare(
					"SELECT " + col + " AS content FROM protocols WHERE week_start = ? LIMIT 1"
				).bind(range.start).first();
				const md: string = (row && row.content)
					? row.content
					: await buildDraftProtocolMarkdown(env, range);
				const html = htmlPage("Live Protocol (DRAFT) — " + lang.toUpperCase(), renderMarkdownToHtml(md), lang);
				return new Response(html, {
					headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store, must-revalidate", ...SECURITY_HEADERS, ...CORS },
				});
			}
			// ── HTML view for latest stored protocol (final) ──
			const latestViewMatch = path.match(/^\/protocols\/latest\/view(\/(ru|zh))?$/);
			if (latestViewMatch) {
				const lang = (latestViewMatch[2] || "en") as "en" | "ru" | "zh";
				const col = lang === "en" ? "content" : ("content_" + lang);
				const row: any = await env.DB.prepare("SELECT " + col + " AS content, week_start FROM protocols WHERE is_interim = 0 ORDER BY week_start DESC LIMIT 1").first();
				if (!row || !row.content) return json({ error: "No stored protocol" }, 404);
				const html = htmlPage("Protocol " + row.week_start + " — " + lang.toUpperCase(), renderMarkdownToHtml(row.content), lang);
				return new Response(html, {
					headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=600", ...SECURITY_HEADERS, ...CORS },
				});
			}
			if (path === "/protocols") {
				const res = await env.DB.prepare("SELECT week_start, week_end, ai_score, human_score, gap_index, items_count, shifts_count, path, generated_at, is_interim FROM protocols ORDER BY week_start DESC, is_interim ASC LIMIT 50").all();
				return json({ count: res.results?.length ?? 0, protocols: res.results ?? [] }, 200);
			}
			const cm = path.match(/^\/protocols\/([0-9]{4}-[0-9]{2}-[0-9]{2})\/content$/);
			if (cm) {
				const row: any = await env.DB.prepare(
					"SELECT content FROM protocols WHERE week_start = ?"
				).bind(cm[1]).first();
				if (!row || !row.content) return json({ error: "No content" }, 404);
				return new Response(row.content, {
					headers: { "Content-Type": "text/markdown; charset=utf-8", "Cache-Control": "no-cache, no-store, must-revalidate, max-age=0", "Pragma": "no-cache", "Expires": "0", "CDN-Cache-Control": "no-store", ...CORS },
				});
			}
			const cmLang = path.match(/^\/protocols\/([0-9]{4}-[0-9]{2}-[0-9]{2})\/content\/(ru|zh)$/);
			if (cmLang) {
				const weekStart = cmLang[1];
				const lang = cmLang[2];
				const column = lang === 'ru' ? 'content_ru' : 'content_zh';
				const row: any = await env.DB.prepare(
					"SELECT " + column + " as content FROM protocols WHERE week_start = ?"
				).bind(weekStart).first();
				if (!row || !row.content) {
					return json({ error: "Translation not ready for week " + weekStart }, 404);
				}
				return new Response(row.content, {
					headers: { "Content-Type": "text/markdown; charset=utf-8", "Cache-Control": "no-cache, no-store, must-revalidate, max-age=0", "Pragma": "no-cache", "Expires": "0", "CDN-Cache-Control": "no-store", ...CORS },
				});
			}
			const pm = path.match(/^\/protocols\/([0-9]{4}-[0-9]{2}-[0-9]{2})$/);
			if (pm) {
				const row = await env.DB.prepare("SELECT week_start, week_end, ai_score, human_score, gap_index, items_count, shifts_count, path, generated_at FROM protocols WHERE week_start = ?").bind(pm[1]).first();
				if (!row) return json({ error: "Not found" }, 404);
				return json(row, 200);
			}
			const am = path.match(/^\/axes\/([a-z0-9_]+)$/);
			if (am) {
				const axis = am[1];
				const res = await env.DB.prepare("SELECT hash, title, summary, url, source, date, axes, relevance, shift, direction, reasoning FROM items ORDER BY date DESC LIMIT 200").all();
				const items = (res.results ?? []).filter((row: any) => {
					try {
						const a = JSON.parse(row.axes ?? "[]");
						return Array.isArray(a) && a.includes(axis);
					} catch (e) { return false; }
				});
				return json({ axis, count: items.length, items }, 200);
			}
			if (path === "/classify") {
				const text = url.searchParams.get("text");
				const kind = (url.searchParams.get("kind") ?? "ai").toLowerCase();
				if (!text) return json({ error: "Missing text" }, 400);
				if (text.length > 1000) return json({ error: "Text too long (max 1000 chars)" }, 400);
				const VALID_KINDS = ['ai', 'human'];
				if (!VALID_KINDS.includes(kind)) {
					return json({ error: "Invalid kind", valid_kinds: VALID_KINDS, received: kind }, 400);
				}
				const today = new Date().toISOString().split('T')[0];
				const systemPrompt = kind === 'human' ? getHumanPrompt(today) : getAIPrompt(today);
				const response: any = await env.AI.run(env.CLASSIFIER_MODEL, {
					messages: [
						{ role: "system", content: systemPrompt },
						{ role: "user", content: text }
					],
				});
				return json({ input: text, kind, parsed: validateParsed(parseAIResponse(response)) }, 200);
			}
			if (path === "/run-cycle") {
				const today: any = await env.DB.prepare(
					"SELECT COUNT(*) as n FROM items WHERE date(collected_at) = date('now')"
				).first();
				if (today?.n > 0) {
					return json({ status: "already_collected", items_today: today.n }, 200);
				}
				const batch = Math.min(Math.max(parseInt(url.searchParams.get("batch") ?? "5", 10), 1), 5);
				const genProto = url.searchParams.get("protocol") !== "false";
				// Fire-and-forget: return 202 immediately, run in background
				ctx.waitUntil((async () => {
					const result = await runCollectionCycle(env, ctx, batch, genProto);
					console.log("[run-cycle] " + JSON.stringify(result));
				})());
				return json({ status: "accepted", batch, generate_protocol: genProto }, 202);
			}

			if (path === "/collect") {
				const limit = Math.min(parseInt(url.searchParams.get("limit") ?? "3", 10), SOURCES.length);
				const maxPerSource = Math.min(parseInt(url.searchParams.get("max") ?? "2", 10), 25);
				const offset = Math.max(0, parseInt(url.searchParams.get("offset") ?? "0", 10));
				return json(await runCollection(env, limit, maxPerSource, offset), 200);
			}
			// Translate arbitrary markdown document to ru or zh
			if (path === "/translate-document" && request.method === "POST") {
				const ct = request.headers.get("Content-Type") ?? "";
				if (!ct.includes("application/json")) {
					return json({ error: "Content-Type must be application/json" }, 415);
				}
				let body: any;
				try {
					body = await request.json();
				} catch {
					return json({ error: "Invalid JSON" }, 400);
				}
				const markdown: string = body.markdown;
				const lang: string = body.lang;
				if (!markdown || typeof markdown !== "string") {
					return json({ error: "Missing or invalid 'markdown' field" }, 400);
				}
				const MAX_MARKDOWN_CHARS = 200_000;
				if (markdown.length > MAX_MARKDOWN_CHARS) {
					return json({ error: `markdown too large (max ${MAX_MARKDOWN_CHARS} chars)` }, 413);
				}
				if (lang !== "ru" && lang !== "zh") {
					return json({ error: "lang must be 'ru' or 'zh'" }, 400);
				}
				const translated = await translateProtocolMarkdown(env, markdown, lang as 'ru' | 'zh');
				const encoder = new TextEncoder();
				return json({
					lang,
					original_bytes: encoder.encode(markdown).length,
					translated_bytes: encoder.encode(translated).length,
					translated: translated,
				}, 200);
			}
			if (path === "/translate" || path.startsWith("/translate/")) {
				const weekParam = url.searchParams.get("week");
				const pathMatch = path.match(/^\/translate\/([0-9]{4}-[0-9]{2}-[0-9]{2})$/);
				const week = pathMatch ? pathMatch[1] : weekParam;
				if (!week) return json({ error: "Missing week parameter (YYYY-MM-DD format)" }, 400);
				const result = await translateAndSaveProtocol(env, week);
				// A week without a protocol row must not look like success:
				// the GitHub workflow gates on HTTP status via curl -f.
				return json(result, result && result.error ? 404 : 200);
			}
			if (path === "/generate") {
				const weekParam = url.searchParams.get("week");
				// Default: previous (already closed) week, matching the weekly cron.
				// Generating the current still-open week is disallowed (offset < 1).
				let offset = 1;
				if (weekParam) {
					if (/^\d+$/.test(weekParam)) {
						// Numeric offset: ?week=1 → previous closed week
						offset = parseInt(weekParam, 10);
					} else {
						// Date of Monday: ?week=2026-09-14
						const target = new Date(weekParam + "T00:00:00Z");
						if (isNaN(target.getTime())) {
							return json({ error: "Invalid week format. Use numeric offset (1,2,3…) or ISO date (YYYY-MM-DD)" }, 400);
						}
						const now = new Date();
						offset = Math.floor((now.getTime() - target.getTime()) / (7 * 24 * 3600 * 1000));
					}
				}
				// Interim mode: ?interim=1 generates a draft for the CURRENT (open) week.
				// Same code path as the Friday cron job (generateInterimProtocol, offset=0).
				// The Monday cron will later overwrite this row with the final protocol
				// (same week_start, is_interim=0) via INSERT OR REPLACE.
				if (url.searchParams.get("interim") === "1") {
					return json(await generateInterimProtocol(env, 0), 200);
				}
				if (offset < 1) {
					return json({
						error: "Cannot generate protocol for the current (still-open) week. Use offset >= 1 (previous closed week) or a past Monday date (YYYY-MM-DD)."
					}, 400);
				}
				return json(await generateAndSaveProtocol(env, offset), 200);
			}

			if (path === "/export-weekly") {
				return await handleExport(request, env);
			}

			if (path === "/verify") {
				const text = url.searchParams.get("trace");
				if (!text) return json({ error: "Missing ?trace= parameter" }, 400);
				if (text.length > 10000) return json({ error: "Trace too long (max 10000 chars)" }, 400);
				const result = detectCheating(text);
				return json({ input_length: text.length, ...result }, 200);
			}
			// /axes-history — вернуть все записи из index_history (для прозрачности)
			if (path === "/drift-events") {
			const res = await env.DB.prepare(
				"SELECT id, cron_expr, expected_offset, computed_offset, " +
				"expected_limit, computed_limit, sources_count, detected_at, metadata " +
				"FROM cron_drift_events ORDER BY detected_at DESC LIMIT 100"
			).all();
			return json({
				count: res.results?.length ?? 0,
				events: res.results ?? [],
			}, 200);
		}
		if (path === "/axes-history") {
				const all = await env.DB.prepare(
					"SELECT axis, level, date, note, recorded_at, " +
					"       level_ci95_low, level_ci95_high, level_std, alpha, beta, sample_size " +
					"FROM index_history ORDER BY date DESC, axis"
				).all();
				const grouped: Record<string, any[]> = {};
				for (const row of all.results) {
					const date = row.date as string;
					if (!grouped[date]) grouped[date] = [];
					grouped[date].push({
						axis: row.axis,
						level: row.level,
						note: row.note,
						recorded_at: row.recorded_at,
						level_ci95_low: row.level_ci95_low,
						level_ci95_high: row.level_ci95_high,
						level_std: row.level_std,
						alpha: row.alpha,
						beta: row.beta,
						sample_size: row.sample_size,
					});
				}
				return json({
					total_entries: all.results.length,
					dates: Object.keys(grouped).sort((a, b) => b.localeCompare(a)),
					by_date: grouped,
				}, 200);
			}

			return json({ error: "Not Found", path }, 404);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			return json({ error: "Server Error", message }, 500);
		}
	},

	async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
		// Dedicated dispatch slot: clean worker, no collection, 1-2 subrequests.
		if (event.cron === "5 16 * * *") {
			ctx.waitUntil(handleDedicatedDispatch(env));
			return;
		}

		// Architecture v2: 5 cron triggers (Cloudflare Free plan limit)
		// 13:00-13:45 UTC: 4 batches of 8 (daytime, covers 32 of the 41 currently-enabled sources)
		// 23:00 UTC: 1 batch of 9 at reduced depth (evening, covers the remaining 9 sources)
		// Each batch runs as separate request to stay under 50-subrequest limit
		// (sources x maxPerSource x 2 subrequests; 8x3x2=48, 9x2x2=36 - both under 50)
		// NOTE: offsets/limit must be re-checked whenever a source is added or removed
		// (SOURCES.length is currently 41 - see src/config/sources.ts)
		let batchConfig: Record<string, { offset: number; limit: number; batch: number; maxPerSource: number; generateProtocol: boolean }>;
		try {
			batchConfig = computeBatches(SOURCES.length);
		} catch (capErr) {
			console.error("[cron] BATCH CAPACITY EXCEEDED: " + (capErr as Error).message + " — refusing partial coverage (rule 5)");
			try {
				await env.DB.prepare(`INSERT INTO cron_drift_events (cron_expr, sources_count, metadata) VALUES (?, ?, ?)`)
					.bind(event.cron, SOURCES.length, JSON.stringify({ reason: "capacity_exceeded", capacity: BATCH_MAX_SOURCES }));
			} catch (dbErr) {
				console.error("[cron] Failed to record capacity event:", dbErr);
			}
			return; // better no data than silently incomplete
		}
		const cfg = batchConfig[event.cron] ?? batchConfig["0 13 * * *"];
		console.log("[cron] Batch " + cfg.batch + "/5 triggered at " + new Date(event.scheduledTime).toISOString() + " cron=" + event.cron);
		console.log("[cron] offset=" + cfg.offset + " limit=" + cfg.limit + " maxPerSource=" + cfg.maxPerSource + " generateProtocol=" + cfg.generateProtocol);

		// Determine day of week: 0=Sunday, 1=Monday, 2=Tuesday, ..., 5=Friday, 6=Saturday
		const dayOfWeek = new Date(event.scheduledTime).getUTCDay();
		const isMonday = dayOfWeek === 1;
		const isFriday = dayOfWeek === 5;

		try {
			const collectResult = await runCollection(env, cfg.limit, cfg.maxPerSource, cfg.offset);
			console.log("[cron] collected: " + JSON.stringify(collectResult));

			if (cfg.generateProtocol) {
				// Architecture v2: daily protocols
				// Monday: FINAL protocol for previous week (offset=1)
				// Tue-Sun: INTERIM protocol for current week (offset=0)
				if (isMonday) {
					console.log("[cron] Monday: generating FINAL protocol for previous week (offset=1)");
					const gen = await generateAndSaveProtocol(env, 1);
					console.log("[cron] final protocol: " + JSON.stringify(gen));
				} else {
					console.log("[cron] Day " + dayOfWeek + ": generating INTERIM protocol for current week (offset=0)");
					const gen = await generateInterimProtocol(env, 0);
					console.log("[cron] interim protocol: " + JSON.stringify(gen));
				}
			}

			// Self-heal: if this batch's sources have 0 items today, force collection
			const batchSources = SOURCES.slice(cfg.offset, cfg.offset + cfg.limit);
			const batchSourceNames = batchSources.map(s => s.name);
			if (batchSourceNames.length > 0) {
				const placeholders = batchSourceNames.map(() => '?').join(',');
				const todayItems: any = await env.DB.prepare(
					`SELECT COUNT(*) as n FROM items WHERE date(collected_at) = date('now') AND source IN (${placeholders})`
				).bind(...batchSourceNames).first();
				if (todayItems?.n === 0) {
					console.log("[self-heal] No items for batch " + cfg.batch + " today — forcing collection");
					await runCollectionCycle(env, ctx, cfg.batch, false, new Date(event.scheduledTime).toISOString());
				}
			}
		} catch (e) {
			console.error("[cron] scheduled() failed:", e);
			try {
				await env.DB.prepare(
					`INSERT INTO cron_drift_events (cron_expr, sources_count, metadata) VALUES (?, ?, ?)`
				).bind(event.cron, SOURCES.length, JSON.stringify({ reason: "scheduled_failed", error: String(e) })).run();
			} catch (dbErr) {
				console.error("[cron] failed to record error:", dbErr);
			}
		}
	},
};
