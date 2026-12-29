/**
 * Whether the project's files changed between two looks at them.
 *
 * The text of a command can't tell: `bun test` usually writes nothing, and may update a snapshot. So git
 * names every file that is tracked, or new and not ignored, and the size, times and inode of each show
 * whether it changed. Where that is unknown or takes too long, there is no answer, and the caller has to
 * assume a change. Ignored files, such as build output, aren't looked at.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { absolutePath } from "./sources.js";
import { asRecord } from "./types.js";

const MAX_FILES = 50_000;
/** Commands wait for a look, so a longer one isn't worth it. */
const MAX_MS = 1_000;
/** After this many looks that took too long, the project is too large or its disk too slow. */
const MAX_SLOW = 3;
/**
 * All files of the repository, except for what Jevstice writes itself. Turning `core.fsmonitor` off keeps
 * a look from running a hook the repository's own config names.
 */
const LIST_FILES =
	"-c core.fsmonitor=false ls-files -z --cached --others --exclude-standard -- :/ :(exclude).opencode/jev".split(
		" ",
	);

export interface Worktree {
	/** Stands for the state of the files: equal states mean that no file changed. */
	look(): Promise<string | undefined>;
	/** Whether a look can show what a call does. One that works elsewhere changes other files. */
	covers(input: unknown): boolean;
}

/** `slow` when git ran into a limit. No files when it can't list them, as outside a repository. */
const listFiles = (directory: string): Promise<{ files?: string[]; slow?: boolean }> =>
	new Promise(done => {
		const options = { cwd: directory, timeout: MAX_MS, maxBuffer: 32 * 1024 * 1024 };
		execFile("git", LIST_FILES, options, (error, stdout) => {
			if (error !== null) {
				done({ slow: error.killed === true || error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });
				return;
			}
			// A name that isn't UTF-8 can't be looked up.
			if (stdout.includes("\uFFFD")) {
				done({});
				return;
			}
			// A file with a merge conflict is listed once per version, and `git add` changes the order.
			const files = [...new Set(stdout.split("\0"))].filter(Boolean).toSorted();
			done(files.length > MAX_FILES ? { slow: true } : { files });
		});
	});

/** Changes whenever the file does. `undefined` when that can't be known. */
const identityOf = async (path: string): Promise<string | undefined> => {
	try {
		const stat = await lstat(path, { bigint: true });
		// Another repository inside this one is a single entry, whatever changes in it.
		if (stat.isDirectory()) return undefined;
		return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
	} catch (error) {
		const code = asRecord(error)?.["code"];
		return code === "ENOENT" || code === "ENOTDIR" ? "deleted" : undefined;
	}
};

/** Where a command works: the argument of each `cd`, or of `-C`, as in `make -C ../lib`. */
const WORKS_IN =
	/(?:^|[\n;&|(])\s*(?:cd|pushd|popd)\b([^\n;&|)]*)|\s-C\s*("[^"]*"|'[^']*'|[^\s;&|)]+)/gu;

/** The directory such an argument names, or `undefined` if only the shell knows. */
const cdTarget = (argument: string, from: string): string | undefined => {
	const path = argument.trim().replace(/^(["'])(.*)\1$/u, "$2");
	const remote = !isAbsolute(path) && /^[\w.-]+:/u.test(path);
	return path === "" || path.startsWith("-") || /[$`]/u.test(path) || remote
		? undefined
		: absolutePath(path, from);
};

export const createWorktree = (directory: string): Worktree => {
	let slow = 0;
	/** The look asked for last, and the one that hasn't started yet. */
	let latest: Promise<unknown> = Promise.resolve();
	let next: Promise<string | undefined> | undefined;

	const takeLook = async (): Promise<string | undefined> => {
		if (slow >= MAX_SLOW) return undefined;
		const deadline = performance.now() + MAX_MS;
		const list = await listFiles(directory);
		if (list.slow === true) slow += 1;
		if (list.files === undefined) return undefined;
		const state = createHash("sha256");
		for (let start = 0; start < list.files.length; start += 1_000) {
			if (performance.now() > deadline) {
				slow += 1;
				return undefined;
			}
			const batch = list.files.slice(start, start + 1_000);
			const identities = await Promise.all(batch.map(file => identityOf(resolve(directory, file))));
			for (const [index, identity] of identities.entries()) {
				if (identity === undefined) return undefined;
				state.update(`${batch[index]}\0${identity}\0`);
			}
		}
		return state.digest("hex");
	};

	const isInside = (path: string | undefined): boolean => {
		if (path === undefined) return false;
		const name = relative(directory, path);
		return name !== ".." && !name.startsWith(`..${sep}`) && !isAbsolute(name);
	};

	return {
		look() {
			// A look that hasn't started shows everything done until now, so parallel calls can share it.
			next ??= latest
				.then(() => {
					next = undefined;
					return takeLook();
				})
				.catch(() => undefined);
			latest = next;
			return next;
		},
		covers(input) {
			const { command, workdir, path } = asRecord(input) ?? {};
			const start = typeof workdir === "string" ? cdTarget(workdir, directory) : directory;
			if (start === undefined || !isInside(start)) return false;
			if (typeof path === "string" && !isInside(absolutePath(path, start))) return false;
			return (
				typeof command !== "string" ||
				Array.from(command.matchAll(WORKS_IN), ([, cd, option]) =>
					cdTarget(cd ?? option ?? "", start),
				).every(isInside)
			);
		},
	};
};
