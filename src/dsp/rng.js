// Seeded random numbers, so every simulation can be reproduced exactly.

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class Rng {
  constructor(seed) {
    this.u = mulberry32(seed);
    this._spare = null;
  }
  uniform() {
    return this.u();
  }
  range(a, b) {
    return a + (b - a) * this.u();
  }
  gauss() {
    if (this._spare !== null) {
      const g = this._spare;
      this._spare = null;
      return g;
    }
    let u1 = this.u();
    if (u1 < 1e-12) u1 = 1e-12;
    const u2 = this.u();
    const r = Math.sqrt(-2 * Math.log(u1));
    this._spare = r * Math.sin(2 * Math.PI * u2);
    return r * Math.cos(2 * Math.PI * u2);
  }
  /** Waiting time until the next event of a Poisson process with the given rate. */
  exponential(rate) {
    return -Math.log(1 - this.u()) / rate;
  }
}
