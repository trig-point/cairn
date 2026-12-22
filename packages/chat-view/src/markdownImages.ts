interface TreeNode {
  type: string;
  tagName?: string;
  value?: unknown;
  properties?: Record<string, unknown>;
  children?: TreeNode[];
}

export interface ImagePolicy {
  /** True when an image at this address may load in the page. */
  readonly keepImage: (source: string) => boolean;
}

function imageLabel(image: TreeNode): string {
  const alt = image.properties?.["alt"];
  return typeof alt === "string" && alt !== "" ? alt : "image";
}

// The sanitizer matches schemes case-sensitively, so an absolute address goes out with the parser's lowercase scheme.
function normalizedAddress(source: string): string {
  return URL.canParse(source) ? new URL(source).href : source;
}

function imageReplacement(image: TreeNode, insideLink: boolean): TreeNode {
  const label: TreeNode = { type: "text", value: imageLabel(image) };
  const source = image.properties?.["src"];
  if (insideLink || typeof source !== "string" || source === "") {
    return label;
  }
  return { type: "element", tagName: "a", properties: { href: normalizedAddress(source) }, children: [label] };
}

function keptImage(image: TreeNode, source: string): TreeNode {
  return { ...image, properties: { ...image.properties, src: normalizedAddress(source) } };
}

function replaceImages(node: TreeNode, insideLink: boolean, keepImage: ImagePolicy["keepImage"]): void {
  const childrenInsideLink = insideLink || node.tagName === "a";
  if (node.children === undefined) {
    return;
  }
  node.children = node.children.map((child) => {
    if (child.type === "element" && child.tagName === "img") {
      const source = child.properties?.["src"];
      return typeof source === "string" && source !== "" && keepImage(source)
        ? keptImage(child, source)
        : imageReplacement(child, childrenInsideLink);
    }
    replaceImages(child, childrenInsideLink, keepImage);
    return child;
  });
}

/**
 * A rehype plugin: every image the policy refuses becomes a link to its address, or just its
 * label when it already sits inside a link. A refused image never reaches the page as an img.
 */
export function rehypeImagesAsLinks(policy: ImagePolicy): (tree: TreeNode) => void {
  return (tree) => replaceImages(tree, false, policy.keepImage);
}

/** True when `source`, resolved against `baseUrl`, is an http or https address on `origin`. */
export function isSameOriginAddress(source: string, baseUrl: string, origin: string): boolean {
  let address: URL;
  try {
    address = new URL(source, baseUrl);
  } catch {
    return false;
  }
  return (address.protocol === "http:" || address.protocol === "https:") && address.origin === origin;
}
