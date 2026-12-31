import type { Storage } from "@earendil-works/pi-durable";
import type { Lease } from "./types.ts";

export function fenced<S extends Storage>(storage: S, lease: Lease): S {
  return new Proxy(storage, {
    get(target, prop) {
      if (prop === "commit") {
        return (...args: Parameters<Storage["commit"]>) => {
          lease.assertValid();
          return target.commit(...args);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
