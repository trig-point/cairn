export type EventStreamLineHandler = (line: string) => boolean;

/** Accumulates decoded text chunks and dispatches complete, non-empty lines to a stream handler. */
export class EventStreamReceiver {
  private responseBuffer = "";
  private readonly handleLine: EventStreamLineHandler;

  public constructor(handleLine: EventStreamLineHandler) {
    this.handleLine = handleLine;
  }

  public receive(chunk: string): void {
    this.responseBuffer += chunk;
    let newlineIndex = this.responseBuffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const line = this.responseBuffer.slice(0, newlineIndex).trim();
      this.responseBuffer = this.responseBuffer.slice(newlineIndex + 1);
      if (line.length > 0 && this.handleLine(line)) {
        return;
      }
      newlineIndex = this.responseBuffer.indexOf("\n");
    }
  }
}
