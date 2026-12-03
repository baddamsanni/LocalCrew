/** Public library surface consumed by @localcrew/cli. */
export { buildServer, startServer } from "./app.js";
export type { BuildResult, ServerOptions } from "./app.js";
export { DB_PATH, ensureDirs, HOME_DIR, MODELS_DIR } from "./paths.js";
export { detectHardware, type HardwareSpecs } from "./hardware.js";
export { MODEL_REGISTRY, getModelById, type ModelDefinition } from "./models.config.js";
export { isModelAllowed, modelCards, selectModels, type ModelSelection } from "./models.js";
export type { AgentMessagePayload, ServerEvent, TaskPayload } from "./events.js";
