export class SerialTaskQueue {
  private tail: Promise<void> = Promise.resolve();

  public run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(signal.reason);

    let onAbort: (() => void) | undefined;
    const cancelled = signal && new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    const result = this.tail.then(() => {
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      signal?.throwIfAborted();
      return task();
    });
    this.tail = result.then(
      () => undefined,
      () => undefined
    );
    return cancelled ? Promise.race([result, cancelled]) : result;
  }
}
