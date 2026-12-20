import {DOC_KINDS, detectSuffix, matchDocKind, type TypeSuffix} from "@cairn/core";
import {defaultTreeAdapter as tree, html, parse, type DefaultTreeAdapterTypes} from "parse5";
import {ReadError} from "./errors.ts";
import {hasPinnedSecret} from "./redact.ts";

type Element = DefaultTreeAdapterTypes.Element;
type Node = DefaultTreeAdapterTypes.Node;

export interface HtmlDocument {
	title: string;
	kind: TypeSuffix;
	project?: string;
	date?: string;
	sourceUrl?: string;
	visibleText: string;
}

export const MAX_HTML_BYTES = 128 * 1024;
const MAX_METADATA_CHARS = 1024;
const HTML_META_NAMES = new Set(["aidb:kind", "aidb:project", "aidb:date", "aidb:source_url"]);
const HIDDEN_TAGS = new Set(["audio", "datalist", "desc", "iframe", "noscript", "script", "style", "template", "title", "video"]);
const SVG_DEFINITIONS = new Set(["defs", "metadata", "symbol"]);
const OPTIONAL_HTML_END = new Set(["html", "head", "body", "li", "dt", "dd", "p", "rt", "rp", "optgroup", "option",
	"colgroup", "thead", "tbody", "tfoot", "tr", "td", "th"]);
const VOID_HTML_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta",
	"param", "source", "track", "wbr"]);
const BLOCK_TAGS = new Set([
	"address", "article", "aside", "blockquote", "br", "caption", "dd", "details", "div", "dl", "dt", "fieldset",
	"figcaption", "figure", "footer", "form", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr", "li", "main",
	"nav", "ol", "p", "pre", "section", "summary", "table", "td", "th", "tr", "ul",
]);

function hasUnsupportedControls(text: string): boolean {
	for (let index = 0; index < text.length; index++) {
		const code = text.charCodeAt(index);
		if (code === 127 || (code < 32 && code !== 9 && code !== 10 && code !== 13)) return true;
	}
	return false;
}

export function htmlTooLarge(): ReadError {
	return new ReadError("HTML_TOO_LARGE", `HTML exceeds ${MAX_HTML_BYTES} bytes`);
}

function invalidHtml(reason: string): never {
	throw new ReadError("INVALID_HTML", reason);
}

export function assertHtmlTextSafe(text: string): void {
	if (hasPinnedSecret(text)) throw new ReadError("SECRET_DETECTED", "HTML contains secret-like text");
}

function attribute(element: Element, name: string): string | undefined {
	return element.attrs.find((entry) => entry.name === name && entry.namespace === undefined)?.value;
}

function childElement(parent: DefaultTreeAdapterTypes.ParentNode, tag: string): Element | undefined {
	return parent.childNodes.find((node): node is Element =>
		tree.isElementNode(node) && node.tagName === tag && node.namespaceURI === html.NS.HTML);
}

function isHidden(element: Element): boolean {
	const style = attribute(element, "style")?.replace(/\/\*[\s\S]*?\*\//gu, "");
	return HIDDEN_TAGS.has(element.tagName) || attribute(element, "hidden") !== undefined
		|| (element.namespaceURI === html.NS.SVG && SVG_DEFINITIONS.has(element.tagName))
		|| (element.tagName === "dialog" && attribute(element, "open") === undefined)
		|| attribute(element, "aria-hidden")?.trim().toLowerCase() === "true"
		|| /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse))\s*(?:!important\s*)?(?:;|$)/iu
			.test(style ?? "");
}

function validateElementEnd(node: Element): void {
	const span = node.sourceCodeLocation;
	if (!span?.startTag || span.endTag) return;
	if (node.namespaceURI === html.NS.HTML && (OPTIONAL_HTML_END.has(node.tagName) || VOID_HTML_TAGS.has(node.tagName))) return;
	if (node.namespaceURI !== html.NS.HTML && span.startTag.endOffset === span.endOffset) return;
	invalidHtml("HTML element is missing its closing tag");
}

function collectMetadata(element: Element, head: Element, values: Map<string, string>): void {
	if (element.namespaceURI !== html.NS.HTML || element.tagName !== "meta") return;
	const charset = attribute(element, "charset");
	if ((charset !== undefined && charset.trim().toLowerCase() !== "utf-8")
		|| attribute(element, "http-equiv")?.trim().toLowerCase() === "content-type") {
		invalidHtml("HTML must use UTF-8");
	}
	const name = attribute(element, "name")?.trim().toLowerCase();
	if (!name?.startsWith("aidb:")) return;
	if (element.parentNode !== head || !HTML_META_NAMES.has(name) || values.has(name)) {
		invalidHtml("HTML has unsupported or duplicate AIDB metadata");
	}
	const content = attribute(element, "content")?.trim();
	if (!content || content.length > MAX_METADATA_CHARS || hasUnsupportedControls(content)) {
		invalidHtml("HTML has invalid AIDB metadata");
	}
	assertHtmlTextSafe(content);
	values.set(name, content);
}

interface PendingNode {
	node: Node;
	visible: boolean;
	closeBoundary?: boolean;
}

function enqueueChildren(node: Element, visible: boolean, pending: PendingNode[]): void {
	const children = "content" in node ? (node as DefaultTreeAdapterTypes.Template).content.childNodes : node.childNodes;
	const closedDetails = node.tagName === "details" && attribute(node, "open") === undefined;
	const summary = closedDetails ? childElement(node, "summary") : undefined;
	for (let index = children.length - 1; index >= 0; index--) {
		const child = children[index];
		if (child !== undefined) pending.push({node: child, visible: visible && (!closedDetails || child === summary)});
	}
}

function openTextBoundary(marker: PendingNode, text: string[], decoded: string[], pending: PendingNode[]): void {
	if (marker.visible) text.push("\n");
	decoded.push("\n");
	pending.push(marker);
}

/** Static body text for get and search. CSS layout and generated content require a browser. */
function inspectTree(root: Element, head: Element, body: Element): {visibleText: string; metadata: Map<string, string>} {
	const metadata = new Map<string, string>();
	const text: string[] = [];
	const decodedNodes: string[] = [];
	const decoded: string[] = [];
	const pending: PendingNode[] = [{node: root, visible: false}];
	const showBody = !isHidden(root);
	while (pending.length > 0) {
		const {node, visible, closeBoundary} = pending.pop()!;
		if (closeBoundary) {
			if (visible) text.push("\n");
			decoded.push("\n");
			continue;
		}
		if (tree.isTextNode(node)) {
			decoded.push(node.value);
			decodedNodes.push(node.value);
			if (visible) text.push(node.value);
		}
		if (!tree.isElementNode(node)) continue;
		validateElementEnd(node);
		for (const attr of node.attrs) {
			assertHtmlTextSafe(`${attr.name}=${attr.value}`);
		}
		collectMetadata(node, head, metadata);
		const hidden = isHidden(node);
		const showChildren = ((node === body && showBody) || visible) && !hidden;
		const block = BLOCK_TAGS.has(node.tagName);
		if (block || hidden || node === head || node === body) {
			openTextBoundary({node, visible: showChildren && block, closeBoundary: true}, text, decoded, pending);
		}
		enqueueChildren(node, showChildren, pending);
	}
	assertHtmlTextSafe(decodedNodes.join("\n"));
	assertHtmlTextSafe(decoded.join(""));
	const visibleText = text.join("").split("\n").map((line) => line.replace(/\s+/gu, " ").trim()).filter(Boolean).join("\n");
	assertHtmlTextSafe(visibleText);
	return {visibleText, metadata};
}

function htmlKind(path: string, declared: string | undefined): TypeSuffix {
	const kind = DOC_KINDS.find((rule) => rule.id === declared);
	const markdownPath = path.slice(0, -".html".length) + ".md";
	const namedKind = matchDocKind(markdownPath, {existingDocument: true});
	if (!kind?.filenameSuffix || kind.pathPattern || kind.requiredFrontmatter.length > 0
		|| (namedKind !== null && namedKind.id !== kind.id)) {
		invalidHtml("HTML requires a supported aidb:kind that matches the filename");
	}
	return detectSuffix(`document-${kind.filenameSuffix}.md`);
}

function sourceUrl(value: string): string {
	if (/[\t\r\n]/u.test(value)) invalidHtml("HTML has an invalid source URL");
	const url = URL.parse(value);
	if (url === null || !["https:", "http:"].includes(url.protocol) || url.username || url.password) {
		invalidHtml("HTML source URL must be HTTP or HTTPS");
	}
	try {
		assertHtmlTextSafe(decodeURIComponent(value));
		assertHtmlTextSafe(decodeURIComponent(url.href));
	} catch (error) {
		if (error instanceof ReadError) throw error;
		invalidHtml("HTML has an invalid source URL");
	}
	return value;
}

function documentDate(value: string): string {
	const parsed = new Date(value);
	if (!/^\d{4}-\d{2}-\d{2}$/u.test(value) || Number.isNaN(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== value) {
		invalidHtml("HTML date must be a calendar date");
	}
	return value;
}

export function parseHtmlDocument(bytes: Uint8Array, path: string): {content: string; html: HtmlDocument} {
	if (bytes.byteLength > MAX_HTML_BYTES) throw htmlTooLarge();
	let content: string;
	try {
		content = new TextDecoder("utf-8", {fatal: true, ignoreBOM: true}).decode(bytes);
	} catch {
		invalidHtml("HTML must use UTF-8");
	}
	assertHtmlTextSafe(path);
	assertHtmlTextSafe(content);
	if (hasUnsupportedControls(content)) invalidHtml("HTML contains unsupported control characters");
	let malformed = false;
	const document = parse(content.replace(/^\uFEFF/u, ""), {
		scriptingEnabled: false,
		sourceCodeLocationInfo: true,
		onParseError: () => { malformed = true; },
	});
	const root = childElement(document, "html");
	const head = root && childElement(root, "head");
	const body = root && childElement(root, "body");
	if (malformed || !root || !head || !body) invalidHtml("Malformed HTML document");
	const titles = head.childNodes.filter((node): node is Element =>
		tree.isElementNode(node) && node.tagName === "title" && node.namespaceURI === html.NS.HTML);
	const rawTitle = titles[0]?.childNodes.map((node) => tree.isTextNode(node) ? node.value : "").join("") ?? "";
	if (hasUnsupportedControls(rawTitle)) invalidHtml("HTML title contains unsupported control characters");
	const title = rawTitle.replace(/\s+/gu, " ").trim();
	if (titles.length !== 1 || !title || title.length > MAX_METADATA_CHARS) invalidHtml("HTML requires one title");
	assertHtmlTextSafe(title);
	const {visibleText, metadata} = inspectTree(root, head, body);
	const kind = htmlKind(path, metadata.get("aidb:kind"));
	const project = metadata.get("aidb:project");
	const date = metadata.get("aidb:date");
	const url = metadata.get("aidb:source_url");
	return {content, html: {
		title, kind, visibleText,
		...(project === undefined ? {} : {project}),
		...(date === undefined ? {} : {date: documentDate(date)}),
		...(url === undefined ? {} : {sourceUrl: sourceUrl(url)}),
	}};
}
