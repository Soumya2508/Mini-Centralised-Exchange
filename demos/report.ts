/**
 * The shape every demonstration prints.
 *
 * Five sections, in the same order, so a reader can compare one run against
 * another without re-reading the prose: what was true at the start, what was
 * actually done, what came back, what that establishes, and whether it
 * passed. Anything a demonstration cannot show is said, rather than implied
 * by its absence.
 */
export class Demonstration {
  readonly #title: string;
  readonly #checks: Array<{ name: string; pass: boolean; detail: string }> = [];
  #section = "";

  public constructor(title: string, summary: string) {
    this.#title = title;
    process.stdout.write(`\n${"=".repeat(74)}\n${title}\n${"=".repeat(74)}\n${summary}\n`);
  }

  public section(name: string): void {
    this.#section = name;
    process.stdout.write(`\n${name}\n${"-".repeat(name.length)}\n`);
  }

  public say(line: string): void { process.stdout.write(`  ${line}\n`); }

  public check(name: string, pass: boolean, detail: string): void {
    this.#checks.push({ name, pass, detail });
    process.stdout.write(`  ${pass ? "PASS" : "FAIL"}  ${name}\n`);
    if (!pass) process.stdout.write(`        ${detail}\n`);
  }

  /** Print the verdict and set the exit code. Returns true when it passed. */
  public finish(guarantees: readonly string[]): boolean {
    process.stdout.write("\nverified guarantees\n-------------------\n");
    for (const g of guarantees) process.stdout.write(`  - ${g}\n`);

    const failed = this.#checks.filter((c) => !c.pass);
    if (this.#checks.length === 0) {
      // A demonstration that asserted nothing has shown nothing.
      process.stdout.write(`\nFAIL: ${this.#title} asserted nothing\n`);
      process.exitCode = 1;
      return false;
    }
    const passed = failed.length === 0;
    process.stdout.write(
      `\n${passed ? "PASS" : "FAIL"}: ${this.#checks.length - failed.length}`
      + `/${this.#checks.length} checks passed\n`);
    if (!passed) process.exitCode = 1;
    void this.#section;
    return passed;
  }
}
