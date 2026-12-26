import { basenameAnySeparator } from "../shared/projectName";

/** Only the main process retains the mapping, for this run of the app. */
export class ProjectCatalog {
  private readonly aliases = new Map<string, string>();

  label(value: string | undefined, anonymous: boolean): string {
    const name = basenameAnySeparator(value) ?? "Unknown project";
    if (!anonymous || name === "Unknown project") return name;
    if (!this.aliases.has(name)) this.aliases.set(name, `Project ${this.aliases.size + 1}`);
    return this.aliases.get(name)!;
  }

  resolve(label: string, anonymous: boolean): string | null {
    if (!anonymous || label === "Unknown project") return label;
    for (const [name, alias] of this.aliases) if (alias === label) return name;
    return null;
  }
}
