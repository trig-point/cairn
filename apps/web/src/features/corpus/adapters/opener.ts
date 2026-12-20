export function openUrl(url: string): Promise<void> {
	if (typeof window !== "undefined") window.open(url, "_blank", "noopener,noreferrer");
	return Promise.resolve();
}
export function openPath(path: string): Promise<void> {
	void path;
	return Promise.resolve();
}
export function convertFileSrc(path: string): string {
	return path;
}
