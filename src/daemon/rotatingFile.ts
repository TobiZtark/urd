/**
 * An append-only log file that rotates itself: past `maxBytes` it becomes .1, the old .1
 * becomes .2, and so on, keeping `keep` old files. The daemon owns the file, so rotating
 * needs no help from the system and nothing writes to a renamed file.
 */
import fs from "node:fs";

export class RotatingFile {
  private fd: number | null = null;
  private size = 0;

  constructor(
    readonly file: string,
    private maxBytes = 5 * 1024 * 1024,
    private keep = 3,
  ) {}

  write(line: string): void {
    const text = line.endsWith("\n") ? line : line + "\n";
    try {
      if (this.fd === null) this.open();
      if (this.size + Buffer.byteLength(text) > this.maxBytes && this.size > 0) this.rotate();
      this.size += fs.writeSync(this.fd!, text);
    } catch {
      // Logging must never take the daemon down.
      this.close();
    }
  }

  close(): void {
    if (this.fd !== null) {
      try {
        fs.closeSync(this.fd);
      } catch {
        // already closed
      }
    }
    this.fd = null;
  }

  private open(): void {
    this.fd = fs.openSync(this.file, "a", 0o640);
    this.size = fs.fstatSync(this.fd).size;
  }

  private rotate(): void {
    this.close();
    for (let i = this.keep - 1; i >= 1; i--) {
      try {
        fs.renameSync(`${this.file}.${i}`, `${this.file}.${i + 1}`);
      } catch {
        // that one doesn't exist yet
      }
    }
    if (this.keep > 0) fs.renameSync(this.file, `${this.file}.1`);
    else fs.rmSync(this.file, { force: true });
    this.open();
  }
}
