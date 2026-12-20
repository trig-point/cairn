export function snooze(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 1));
}
