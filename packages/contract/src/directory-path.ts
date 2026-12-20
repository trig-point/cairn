export type DirectoryRelativePath = string;

export function parseDirectoryRelativePath(relativePath: string): readonly string[] | null {
  if (relativePath.length === 0) {
    return [];
  }
  if (relativePath.includes("\\") || relativePath.startsWith("/") || /^[A-Za-z]:/u.test(relativePath)) {
    return null;
  }
  const segments = relativePath.split("/");
  while (segments.at(-1) === "") {
    segments.pop();
  }
  if (segments.some((segment) => segment.length === 0 || segment === "..")) {
    return null;
  }
  return segments.filter((segment) => segment !== ".");
}
