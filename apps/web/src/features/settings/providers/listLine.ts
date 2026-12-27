/** The line for a list that can't be read. During a move the reason says it all. */
export function listLine(read: Readonly<{ status: string; reason?: string }> | undefined, reason: string, list = "Live list"): string {
  return read?.status === "unavailable" && read.reason === "moving" ? reason : `${list} unavailable: ${reason}`;
}
