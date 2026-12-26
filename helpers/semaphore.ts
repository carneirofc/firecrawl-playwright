export class QueueFullError extends Error {
  constructor() {
    super('Too many scrapes are waiting for a page');
    this.name = 'QueueFullError';
  }
}

export class Semaphore {
  private permits: number;
  private readonly waiting = new Set<() => void>();

  constructor(
    permits: number,
    private readonly maxQueued: number,
  ) {
    this.permits = permits;
  }

  acquire(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(signal.reason);
    if (this.permits > 0) {
      this.permits--;
      return Promise.resolve();
    }
    if (this.waiting.size >= this.maxQueued) {
      return Promise.reject(new QueueFullError());
    }
    return new Promise<void>((resolve, reject) => {
      const leaveQueue = () => {
        this.waiting.delete(grant);
        reject(signal.reason);
      };
      const grant = () => {
        signal.removeEventListener('abort', leaveQueue);
        resolve();
      };
      this.waiting.add(grant);
      signal.addEventListener('abort', leaveQueue, { once: true });
    });
  }

  release(): void {
    const [next] = this.waiting;
    if (next) {
      this.waiting.delete(next);
      next();
    } else {
      this.permits++;
    }
  }

  getAvailablePermits(): number {
    return this.permits;
  }

  getQueueLength(): number {
    return this.waiting.size;
  }
}
