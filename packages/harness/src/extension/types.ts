import type { Extension, ToolRegistration } from "@earendil-works/pi-durable";

export type ConclaveExtension = {
  extension: Extension;
  toolsFor(role: string, scope?: readonly string[]): ToolRegistration[];
  search: ToolRegistration;
  submitResult?: ToolRegistration;
  ask?: ToolRegistration;
};
