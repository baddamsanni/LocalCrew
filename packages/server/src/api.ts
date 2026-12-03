/** Public library surface consumed by @localcrew/cli. */
export { buildServer, startServer } from "./app.js";
export type { BuildResult, ServerOptions } from "./app.js";
export { DB_PATH, ensureDirs, HOME_DIR, MODELS_DIR } from "./paths.js";
export { detectHardware, type HardwareSpecs } from "./hardware.js";
export { MODEL_REGISTRY, getModelById, type ModelDefinition } from "./models.config.js";
export { isModelAllowed, modelCards, selectModels, type ModelSelection } from "./models.js";
export { ConfigStore, type AppConfig, type ProviderId } from "./config.js";
export { ProviderManager, type ProviderInfo } from "./providers/manager.js";
export { LocalEngineProvider } from "./providers/local.js";
export { OpenRouterProvider } from "./providers/openrouter.js";
export type { LLMProvider, TurnOptions } from "./providers/types.js";
export { runChat, type CrewEvent, type PlanOutput, type RunChatOptions, type RunResult, type SubagentArtifact } from "./orchestrator/orchestrator.js";
export type { ChatAgent, Mode, SubAgent } from "./orchestrator/prompts.js";
export { WorkspaceStore } from "./workspace/store.js";
export type { ChatSession, ChatSessionMeta, Note, NoteMeta, SessionMessage } from "./workspace/store.js";
export { openPath } from "./openPath.js";
export type { AgentMessagePayload, ServerEvent, TaskPayload } from "./events.js";
