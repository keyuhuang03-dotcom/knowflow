// Process-local admission for the candidate's single upload process (§4.3).
// Physical bytes include private files, orphaned objects and current temp files.
// The caller samples one filesystem, counting each inode once, before each decision.
type VolumeSnapshot = {
  privateBytes: bigint;
  availableBytes: bigint;
  volumeBytes: bigint;
};

type UploadLimits = {
  perAccountSlots: number;
  totalSlots: number;
  privateLimitBytes: bigint;
  minimumFreeBytes: bigint;
  minimumFreePercent: number;
  databaseReserveBytes: bigint;
};

const ZERO = BigInt(0);

export class UploadBudget {
  private readonly slots = new Map<symbol, { userId: string; remaining: bigint }>();
  private readonly limits: Readonly<UploadLimits>;

  constructor(limits: UploadLimits) {
    if (![limits.perAccountSlots, limits.totalSlots].every(v => Number.isSafeInteger(v) && v > 0)
      || !Number.isInteger(limits.minimumFreePercent) || limits.minimumFreePercent < 0 || limits.minimumFreePercent > 100
      || limits.minimumFreeBytes < ZERO || limits.privateLimitBytes < ZERO || limits.databaseReserveBytes < ZERO) {
      throw new RangeError("Invalid upload limits");
    }
    this.limits = { ...limits };
  }

  private fits(volume: VolumeSnapshot, extra: bigint): boolean {
    const { privateBytes, availableBytes, volumeBytes } = volume;
    if (volumeBytes <= ZERO || privateBytes < ZERO || privateBytes > volumeBytes
      || availableBytes < ZERO || availableBytes > volumeBytes) return false;

    let promised = extra;
    for (const slot of this.slots.values()) promised += slot.remaining;
    const free = availableBytes - promised - this.limits.databaseReserveBytes;
    return privateBytes + promised <= this.limits.privateLimitBytes
      && free >= this.limits.minimumFreeBytes
      && free * BigInt(100) >= volumeBytes * BigInt(this.limits.minimumFreePercent);
  }

  // Reserve the configured worst case for a new or missing file, independent of Content-Length.
  // Read-only verification of an existing publication still needs a slot, but no temporary bytes.
  acquire(userId: string, temporaryBytes: bigint, sample: () => VolumeSnapshot) {
    if (temporaryBytes < ZERO) throw new RangeError("Negative temporary budget");
    let accountSlots = 0;
    for (const slot of this.slots.values()) if (slot.userId === userId) accountSlots++;
    if (this.slots.size >= this.limits.totalSlots || accountSlots >= this.limits.perAccountSlots) {
      return { ok: false, code: "RATE_LIMITED" } as const;
    }
    if (temporaryBytes > ZERO && !this.fits(sample(), temporaryBytes)) {
      return { ok: false, code: "UPLOAD_CAPACITY_REACHED" } as const;
    }
    const id = Symbol();
    const slot = { userId, remaining: temporaryBytes };
    this.slots.set(id, slot);
    return {
      ok: true,
      // Check before each write and before publication. Sample failures propagate to the caller.
      canWrite: (nextBytes: bigint) => this.slots.has(id) && nextBytes >= ZERO
        && nextBytes <= slot.remaining && this.fits(sample(), ZERO),
      // Call only after the write is reflected in the filesystem usage sample.
      written: (bytes: bigint) => {
        if (!this.slots.has(id) || bytes < ZERO || bytes > slot.remaining) {
          throw new RangeError("Write outside upload reservation");
        }
        slot.remaining -= bytes;
      },
      release: () => { this.slots.delete(id); },
    } as const;
  }
}
