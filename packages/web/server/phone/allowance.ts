/** How often something may happen: up to `burst` at once, and `perSecond` over time. */
export class Allowance {
  private left: number;
  private at = Date.now();

  constructor(private readonly burst: number, private readonly perSecond: number) {
    this.left = burst;
  }

  /** Whether one more may happen now, counting it when it may. */
  take(): boolean {
    const now = Date.now();
    this.left = Math.min(this.burst, this.left + (Math.max(0, now - this.at) / 1000) * this.perSecond);
    this.at = now;
    if (this.left < 1) return false;
    this.left -= 1;
    return true;
  }
}
