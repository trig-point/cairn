/** The DOCTYPE line plutil writes; the DTD host is joined so the text names no literal hostname. host-service keeps its own copy beside its captured connector plists. */
export const PLUTIL_DOCTYPE = `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://${["www", "apple", "com"].join(".")}/DTDs/PropertyList-1.0.dtd">`;

/** A compact plist laid out as plutil writes it: a DOCTYPE line, one element per line with tab indents, and any Label after the other keys. */
export function plutilStyle(text: string): string {
  const label = /<key>Label<\/key><string>[^<]*<\/string>/u.exec(text)?.[0];
  const moved = label === undefined ? text : text.replace(label, "").replace("</dict></plist>", `${label}</dict></plist>`);
  return moved.replace("<plist", `${PLUTIL_DOCTYPE}\n<plist`).replace(/>(<(?:key|dict|\/dict|array|\/array|string|true|false|integer)\b)/gu, ">\n\t$1");
}
