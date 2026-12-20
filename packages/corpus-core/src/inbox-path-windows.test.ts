import fc from "fast-check";
import path from "node:path";
import {describe, expect, it} from "vitest";
import {
	isInboxPath as isPortableInboxPath,
	promotesToPath as portablePromotesToPath,
} from "./inbox/inbox-parser.ts";
import {isInboxPath, promotesToPath} from "./inbox-publisher.ts";

it("returns a POSIX inbox path for a Windows filesystem path", () => {
	const root = path.win32.join("C:\\corpus-fixture", "AIDB");
	const stagedPath = path.win32.join(root, "_inbox", "_global", "personal", "cairn", "doc.md");

	expect(isPortableInboxPath(stagedPath, root)).toBe(true);
	expect(isInboxPath(stagedPath, root, path.win32)).toBe(true);
	expect(portablePromotesToPath(stagedPath, root)).toBe("_global/personal/cairn/doc.md");
	expect(promotesToPath(stagedPath, root, path.win32)).toBe("_global/personal/cairn/doc.md");
});

it("rejects Windows paths outside the inbox", () => {
	const root = path.win32.join("C:\\corpus-fixture", "AIDB");
	const siblingPath = path.win32.join(root, "_inbox-archive", "doc.md");
	const escapedPath = root + "\\_inbox\\..\\escape.md";

	expect(isInboxPath(siblingPath, root, path.win32)).toBe(false);
	expect(promotesToPath(escapedPath, root, path.win32)).toBeNull();
});

it.each([
	"C:\\corpus\\_inbox\\..\\secret.md",
	"C:\\corpus\\_inbox\\foo\\..\\..\\outside.md",
])("rejects raw Windows promotion escapes: %s", (stagedPath) => {
	expect(portablePromotesToPath(stagedPath, "C:\\corpus")).toBeNull();
});

it("converts separators for a Windows UNC root", () => {
	const root = "\\\\server\\share\\corpus";
	const stagedPath = root + "\\_inbox\\folder\\doc.md";

	expect(portablePromotesToPath(stagedPath, root)).toBe("folder/doc.md");
});

/** The destination an accepted id promotes to, resolved segment by segment as a promotion would. */
function staysInside(pathModule: typeof path.win32, inboxRoot: string, promotedPath: string): boolean {
	const destination = pathModule.resolve(inboxRoot, ...promotedPath.split("/"));
	const relativeDestination = pathModule.relative(inboxRoot, destination);
	return (
		relativeDestination !== "" &&
		relativeDestination !== ".." &&
		!relativeDestination.startsWith(`..${pathModule.sep}`) &&
		!pathModule.isAbsolute(relativeDestination)
	);
}

const WINDOWS_INBOX = path.win32.join("C:\\corpus", "_inbox");
const POSIX_INBOX = path.posix.join("/corpus", "_inbox");

function acceptsOnlyContainedIds(segments: string[]): void {
	const rawTail = segments
		.map((segment, segmentIndex) => `${segmentIndex === 0 || segmentIndex % 2 === 0 ? "\\" : "/"}${segment}`)
		.join("");
	const rawStagedPath = "C:\\corpus\\_inbox" + rawTail + "\\outside.md";
	const posixStagedPath = POSIX_INBOX + rawTail.replace(/\\/gu, "/") + "/outside.md";
	const windowsIds = [portablePromotesToPath(rawStagedPath, "C:\\corpus"), promotesToPath(rawStagedPath, "C:\\corpus", path.win32)];
	const posixIds = [portablePromotesToPath(posixStagedPath, "/corpus"), promotesToPath(posixStagedPath, "/corpus", path.posix)];
	expect(windowsIds[1], rawStagedPath).toBe(windowsIds[0]);
	expect(posixIds[1], posixStagedPath).toBe(posixIds[0]);
	const acceptedIds = [...windowsIds, ...posixIds].filter((promotedPath) => promotedPath !== null);

	for (const promotedPath of acceptedIds) {
		expect(staysInside(path.win32, WINDOWS_INBOX, promotedPath), promotedPath).toBe(true);
		expect(staysInside(path.posix, POSIX_INBOX, promotedPath), promotedPath).toBe(true);
	}
}

const escapingSegment = fc.oneof(
	fc.constant(".."),
	fc.constant("."),
	fc.constant("C:"),
	fc.stringMatching(/[a-z0-9_-]{1,8}/u),
);
const escapingSegments = fc.array(escapingSegment, {minLength: 2, maxLength: 8});

it("never accepts an inbox id that resolves outside the inbox, on the seed that found the drive-letter escape", () => {
	fc.assert(fc.property(escapingSegments, acceptsOnlyContainedIds), {seed: -187924147});
});

it("never accepts an inbox id that resolves outside the inbox, on a random seed", () => {
	fc.assert(fc.property(escapingSegments, acceptsOnlyContainedIds));
});

it("never accepts an inbox id that resolves outside the inbox, with drive, root and UNC pieces in the segments", () => {
	const hostileSegment = fc.oneof(
		fc.constantFrom("..", ".", "", "C:", "D:_", "d:\\x", "\\", "\\\\server\\share", "a\\..\\..", "/"),
		fc.stringMatching(/^[a-z0-9_.:\\-]{1,6}$/u),
	);
	fc.assert(fc.property(fc.array(hostileSegment, {minLength: 1, maxLength: 6}), acceptsOnlyContainedIds));
});

it("refuses the drive-letter counterexample under win32 and posix", () => {
	acceptsOnlyContainedIds(["0", "C:", "D:_"]);
	expect(portablePromotesToPath("C:\\corpus\\_inbox\\0/C:\\D:_\\outside.md", "C:\\corpus")).toBeNull();
	expect(promotesToPath("C:\\corpus\\_inbox\\0\\C:\\D:_\\outside.md", "C:\\corpus", path.win32)).toBeNull();
	expect(portablePromotesToPath("/corpus/_inbox/0/C:/D:_/outside.md", "/corpus")).toBeNull();
	expect(promotesToPath("/corpus/_inbox/0/C:/D:_/outside.md", "/corpus", path.posix)).toBeNull();
});

it.each([
	["a UNC segment", "folder/\\\\server\\share/outside.md"],
	["a rooted segment", "folder/\\outside.md"],
	["a drive-rooted segment", "folder/D:\\outside.md"],
	["a backslash climb", "folder/a\\..\\..\\..\\outside.md"],
])("refuses %s in a POSIX inbox id, because a Windows host resolves it outside the inbox", (_kind, inboxId) => {
	expect(portablePromotesToPath(`/corpus/_inbox/${inboxId}`, "/corpus")).toBeNull();
	expect(promotesToPath(`/corpus/_inbox/${inboxId}`, "/corpus", path.posix)).toBeNull();
});

it.each([
	["a staged path on a UNC share", "\\\\server\\share\\outside.md"],
	["a staged path rooted on another drive", "D:\\outside.md"],
	["a drive-rooted segment", "C:\\corpus\\_inbox\\folder\\D:\\outside.md"],
	["a drive-relative segment", "C:\\corpus\\_inbox\\folder\\D:outside.md"],
])("refuses %s under the Windows inbox", (_kind, stagedPath) => {
	expect(portablePromotesToPath(stagedPath, "C:\\corpus")).toBeNull();
	expect(promotesToPath(stagedPath, "C:\\corpus", path.win32)).toBeNull();
});

it.each([
	["a colon in the file name", "_global/personal/proj/notes:v2.md"],
	["a colon in a folder name", "_global/proj:old/notes.md"],
	["a trailing colon", "_global/notes.md:"],
])("refuses %s, because NTFS writes it as an alternate data stream on another file", (_kind, inboxId) => {
	expect(portablePromotesToPath(`/corpus/_inbox/${inboxId}`, "/corpus")).toBeNull();
	expect(promotesToPath(`/corpus/_inbox/${inboxId}`, "/corpus", path.posix)).toBeNull();
	expect(portablePromotesToPath(`C:\\corpus\\_inbox\\${inboxId.replaceAll("/", "\\")}`, "C:\\corpus")).toBeNull();
	expect(promotesToPath(`C:\\corpus\\_inbox\\${inboxId.replaceAll("/", "\\")}`, "C:\\corpus", path.win32)).toBeNull();
});

describe("the parser and the publisher convert a staged path the same way", () => {
	it.each([
		["a colon segment walked back with ..", "/corpus/_inbox/notes:v2/../doc.md", "/corpus", path.posix, null],
		["a Windows folder walked back with ..", "C:\\corpus\\_inbox\\folder\\..\\doc.md", "C:\\corpus", path.win32, null],
		["a Windows path whose root differs only in case", "C:\\Corpus\\_Inbox\\doc.md", "C:\\corpus", path.win32, "doc.md"],
		["a POSIX path whose root differs only in case", "/Corpus/_inbox/doc.md", "/corpus", path.posix, null],
	] as const)("%s", (_kind, stagedPath, root, pathModule, expectedId) => {
		expect(portablePromotesToPath(stagedPath, root)).toBe(expectedId);
		expect(promotesToPath(stagedPath, root, pathModule)).toBe(expectedId);
		expect(isPortableInboxPath(stagedPath, root)).toBe(expectedId !== null);
		expect(isInboxPath(stagedPath, root, pathModule)).toBe(expectedId !== null);
	});
});

it("produces the same POSIX document path under win32 and posix", () => {
	const pathCharacters = Array.from("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-");
	const pathSegment = fc
		.array(fc.constantFrom(...pathCharacters), {minLength: 1, maxLength: 12})
		.map((characters) => characters.join(""))
		.filter((segment) => segment !== "." && segment !== "..");
	const relativeSegments = fc.array(pathSegment, {minLength: 1, maxLength: 6});
	const posixRoot = path.posix.join("/corpus-fixture", "AIDB");
	const windowsRoot = path.win32.join("C:\\corpus-fixture", "AIDB");

	fc.assert(
		fc.property(relativeSegments, (segments) => {
			const expectedRelativePath = segments.join("/");
			const posixStagedPath = path.posix.join(posixRoot, "_inbox", ...segments);
			const windowsStagedPath = path.win32.join(windowsRoot, "_inbox", ...segments);

			expect(promotesToPath(posixStagedPath, posixRoot, path.posix)).toBe(expectedRelativePath);
			expect(promotesToPath(windowsStagedPath, windowsRoot, path.win32)).toBe(expectedRelativePath);
		}),
	);
});
