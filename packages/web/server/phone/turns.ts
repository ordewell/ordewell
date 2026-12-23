/** Work that takes turns: up to `most()` of it at once, asked each time one ends, and the rest waits in the order it came. */
export class Turns {
  private busy = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(private readonly most: () => number) {}

  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.busy < this.most()) this.busy += 1;
    else await new Promise<void>((begin) => { this.waiting.push(begin); });
    try {
      return await work();
    } finally {
      this.busy -= 1;
      while (this.waiting.length > 0 && this.busy < this.most()) {
        this.busy += 1;
        this.waiting.shift()?.();
      }
    }
  }
}
