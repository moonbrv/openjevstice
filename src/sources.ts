/**
 * What the session opened, for checking quotes against it. A citation need not repeat the locator a
 * source was recorded under: it can be a relative path, a file that was read in parts, or a page with
 * a fragment. All parts of one file or page share a subject.
 */
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { sha256 } from "./state.js";

/** From the strongest claim about where a passage comes from to the weakest. */
const PAGE_KINDS = [
	"public document",
	"script output from a public document",
	"output from several public documents",
] as const;

type SourceKind =
	| (typeof PAGE_KINDS)[number]
	| "local material"
	| "observed execution"
	| "owner text";
const strength = (kind: SourceKind): number => PAGE_KINDS.findIndex(known => known === kind);
/** What holds for text of both kinds. */
const weaker = (a: SourceKind, b: SourceKind): SourceKind => (strength(b) > strength(a) ? b : a);

export interface FactSource {
	kind: SourceKind;
	text: string;
	whole?: boolean;
}

export interface LocalEvidenceFile {
	path: string;
	identity: string | null | undefined;
}

export interface ObservedFactSource extends FactSource {
	/** The file or page this is a part of. The output of a command has none. */
	subject?: string;
	localFile?: LocalEvidenceFile;
}

export interface EvidenceScope {
	objective: string;
	sources: Map<string, ObservedFactSource>;
}

/** Each part of a file and each command counts, so one task easily opens dozens. */
export const MAX_SOURCES = 100;
/** The most text kept of one part or page. */
export const MAX_SOURCE_CHARS = 64_000;
/** Between two parts, so no quote can span them. */
const GAP = "\n\0\n";
const SCHEME = /^[a-z][a-z\d+.-]*:\/\//iu;
const LINE_RANGE = /:(?:raw|(?:raw:)?-?\d[\d,:+-]*(?::raw)?)$/u;
const LOCAL_HOST = /^(?:localhost|.+\.localhost|127(?:\.\d+){3}|0\.0\.0\.0|\[::1?\])$/iu;

const webPage = (locator: string): URL | undefined => {
	if (!/^https?:\/\//iu.test(locator) || !URL.canParse(locator)) return undefined;
	const page = new URL(locator);
	page.hash = "";
	return page;
};

/** Whether a locator is a published page. A server on this machine is not. */
export const isPublicPage = (locator: string): boolean => {
	const page = webPage(locator);
	return page !== undefined && !LOCAL_HOST.test(page.hostname);
};

/** The absolute path a tool call means; `~/` is the home directory. A URI stays as it is. */
export const absolutePath = (path: string, directory: string): string =>
	SCHEME.test(path)
		? path
		: resolve(directory, /^~(?:\/|$)/u.test(path) ? join(homedir(), path.slice(1)) : path);

/** What a locator names: a page without its fragment, or a file without its line range. */
export const subjectOf = (locator: string, directory: string): string =>
	webPage(locator)?.href ?? absolutePath(locator.replace(LINE_RANGE, ""), directory);

/** A published page with what earlier calls returned of it: each call can return another passage. */
const withEarlierText = (
	earlier: ObservedFactSource | undefined,
	page: ObservedFactSource,
): ObservedFactSource => {
	if (earlier === undefined || strength(page.kind) === -1) return page;
	const text = earlier.text.includes(page.text)
		? earlier.text
		: `${earlier.text}${GAP}${page.text}`.slice(-MAX_SOURCE_CHARS);
	return { ...page, kind: weaker(earlier.kind, page.kind), text };
};

/** Records a source as the most recent one. A file or command replaces what it had under that locator. */
export const rememberSource = (
	{ sources }: EvidenceScope,
	locator: string,
	source: ObservedFactSource,
): void => {
	const earlier = sources.get(locator);
	sources.delete(locator);
	sources.set(locator, withEarlierText(earlier, source));
	if (sources.size > MAX_SOURCES) sources.delete(sources.keys().next().value!);
};

/** What the session has read of a cited source: all of it, or each part. */
const partsOf = (
	scope: EvidenceScope | undefined,
	cited: string,
	directory: string,
): ObservedFactSource[] => {
	const exact = scope?.sources.get(cited);
	if (exact !== undefined && exact.subject === undefined) return [exact];
	const subject = subjectOf(cited, directory);
	const parts = [...(scope?.sources.values() ?? [])].filter(source => source.subject === subject);
	const whole = parts.find(part => part.whole === true);
	return whole === undefined ? parts : [whole];
};

export const findSource = (
	scope: EvidenceScope | undefined,
	cited: string,
	directory: string,
): FactSource | undefined => {
	const parts = partsOf(scope, cited, directory);
	return parts.length < 2
		? parts[0]
		: {
				kind: parts.map(part => part.kind).reduce(weaker),
				text: parts.map(part => part.text).join(GAP),
			};
};

const digests = new WeakMap<FactSource, string>();
const digestOf = (source: FactSource): string => {
	const known = digests.get(source);
	if (known !== undefined) return known;
	const digest = sha256(
		`${source.kind}\0${source.whole === true ? "whole" : "excerpt"}\0${source.text}`,
	);
	digests.set(source, digest);
	return digest;
};

/** Changes when what the session has read of a cited source changes, not when it reads the same again. */
export const sourceDigest = (
	scope: EvidenceScope | undefined,
	cited: string,
	directory: string,
): string =>
	[...new Set(partsOf(scope, cited, directory).map(digestOf))].toSorted().join(" ") || "absent";

/** A script that returns an object shows its texts as JSON, with quotes and line breaks escaped. */
export const includesQuote = (text: string, quote: string): boolean =>
	text.includes(quote) || text.includes(JSON.stringify(quote).slice(1, -1));
