import type { ActionInvocationInput, ActionSpec, AppPilotAction } from "./action.ts";

export interface ActionRegistration {
  readonly spec: ActionSpec;
  create(input: ActionInvocationInput): AppPilotAction<unknown>;
}

export class ActionRegistry {
  private readonly registrations = new Map<string, ActionRegistration>();

  register(registration: ActionRegistration): void {
    const { spec } = registration;
    if (!spec.id.trim() || !spec.category.trim() || !spec.description.trim() || spec.params.kind !== "object") {
      throw new Error("An action requires an ID, category, description and object parameter schema.");
    }
    if (this.registrations.has(spec.id)) throw new Error("Duplicate action: " + spec.id);
    this.registrations.set(spec.id, { spec: structuredClone(spec), create: registration.create });
  }

  find(id: string): ActionRegistration | undefined {
    return this.registrations.get(id);
  }

  list(): ActionRegistration[] {
    return [...this.registrations.values()].sort((a, b) => a.spec.id.localeCompare(b.spec.id));
  }
}
