import * as genericAdapter from "./generic.mjs";

const CUSTOM_ADAPTERS = {};

export function getAdapter(projectId) {
  return CUSTOM_ADAPTERS[projectId] || genericAdapter;
}

export function listAdapterIds() {
  return ["generic", ...Object.keys(CUSTOM_ADAPTERS)];
}
