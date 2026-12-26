import { basenameAnySeparator } from "../shared/projectName";
import type { PortableUsageEvent } from "../portable/types";

/** Only the main process retains the mapping, for this run of the app. */
export class ProjectCatalog {
  private readonly aliases = new Map<string, string>();

  label(value: string | undefined, anonymous: boolean): string {
    const name = basenameAnySeparator(value) ?? "Unknown project";
    if (!anonymous || name === "Unknown project") return name;
    if (!this.aliases.has(name)) this.aliases.set(name, `Project ${this.aliases.size + 1}`);
    return this.aliases.get(name)!;
  }

  filter(events: PortableUsageEvent[], label: string, anonymous: boolean): PortableUsageEvent[] {
    return events.filter(event => this.label(event.projectName, anonymous) === label);
  }
}
