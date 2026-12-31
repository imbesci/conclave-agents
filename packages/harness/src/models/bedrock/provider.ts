import type { Model, Api } from "@earendil-works/pi-ai";
import type { Provider } from "@earendil-works/pi-ai/models";
import { baseBedrockState, bedrockModel } from "./catalog.ts";

export function createConclaveBedrockProvider() {
  const {
    provider: base,
    models: baseModels,
    allModels: baseAllModels,
    catalog: baseCatalog,
  } = baseBedrockState();
  const added = new Map<string, Model<Api>>();
  let mergedModels: readonly Model<Api>[] = baseModels;
  let mergedAllModels: readonly unknown[] = baseAllModels;

  const ensureModel = (id: string, baseModel?: string): Model<Api> | undefined => {
    const model = bedrockModel(id, baseModel);
    if (model && !baseCatalog.has(model.id)) {
      const prev = added.get(model.id);
      if (prev !== model) {
        added.set(model.id, model);
        mergedModels = [...baseModels, ...added.values()];
        mergedAllModels = [...baseAllModels, ...added.values()];
      }
    }
    return model;
  };
  const provider = {
    ...base,
    getModels: () => mergedModels,
    getAllModels: () => mergedAllModels,
  } as Provider<Api>;
  return { provider, ensureModel };
}
