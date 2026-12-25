export type ProviderKey = "openai" | "anthropic" | "gemini" | "replicate" | "huggingface" | "suno" | "nexora";

export type Modality = "text" | "image" | "document" | "audio" | "video";

export interface ModelCapabilities {
  supportsStreaming: boolean;
  supportsTools: boolean;
  supportsVision: boolean;
  supportsDocumentInput: boolean;
  supportsWebSearch: boolean;
  supportsJsonOutput: boolean;
  supportsImageGeneration?: boolean;
  supportsImageEditing?: boolean;
  supportsMusicGeneration?: boolean;
  supportsVideoGeneration?: boolean;
  supportsAudioTranscription?: boolean;
  supportsVoiceGeneration?: boolean;
  supportedInputTypes?: string[];
  supportedOutputTypes?: string[];
  maxResolution?: string;
  maxDurationSeconds?: number;
}

export interface ModelReliabilityConfig {
  timeoutMs: number;
  maxRetries: number;
  backoffMs?: number;
}

export interface ModelUsageLimits {
  requestsPerMinute?: number;
  monthlyQuota?: number;
}

export interface ExternalModel {
  id: string;
  providerKey: ProviderKey;
  providerModelId: string;
  displayName: string;
  description: string;
  version?: string;
  identifierKind: "immutable_snapshot" | "mutable_alias";
  capabilities: ModelCapabilities;
  contextWindow: number;
  maxOutputTokens: number;
  inputPricePerMillionUSD?: number;
  outputPricePerMillionUSD?: number;
  status: "active" | "deprecated" | "disabled" | "draft" | "unavailable";
  verifiedAt: string;
  endpointUrl?: string;
  planEligibility?: Array<"free" | "pro" | "family" | "enterprise">;
  usageLimits?: ModelUsageLimits;
  reliability?: ModelReliabilityConfig;
  providerConfig?: Record<string, any>;
}

export interface NexoraModelFamily {
  id: string;
  slug:
    | "nexora-chat"
    | "nexora-swift"
    | "nexora-core"
    | "nexora-reason"
    | "nexora-vision"
    | "nexora-image"
    | "nexora-music"
    | "nexora-video"
    | "nexora-lyrics";
  displayName: string;
  description: string;
  status: "active" | "disabled";
  primaryModality?: Modality;
  versionLabel?: string;
}

export interface NexoraModelVersion {
  id: string; // e.g. "nexora-core@1.0.0"
  familySlug: string;
  versionMajor: number;
  versionMinor: number;
  versionPatch: number;
  versionLabel: string;
  status: "draft" | "testing" | "published" | "deprecated" | "retired" | "disabled";
  capabilities: ModelCapabilities;
  planEligibility?: Array<"free" | "pro" | "family" | "enterprise">;
  publishedAt: string;
}

export interface NexoraModelRoute {
  modelVersionId: string;
  externalModelId: string;
  priority: number;
  routeRole: "primary" | "fallback";
  enabled: boolean;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  createdAt: string;
  modelUsed?: string;
  attachments?: Array<{
    fileId: string;
    fileName: string;
    mimeType: string;
  }>;
  sources?: Array<{
    title: string;
    url: string;
    snippet: string;
  }>;
}

export interface ChatCompletionRequest {
  modelSelectionId: string; // Either a Nexora profile ID (e.g., 'nexora-core') or an external model ID
  messages: Array<{
    role: "user" | "assistant" | "system";
    content: string;
  }>;
  temperature?: number;
  maxTokens?: number;
  includeWebSearch?: boolean;
  fileContexts?: string[];
  userId?: string;
  orgId?: string;
  userPlanId?: "free" | "pro" | "family" | "enterprise";
}

export interface ChatChunk {
  id: string;
  textDelta: string;
  isComplete: boolean;
  finishReason?: string;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
}

export interface ChatCompletionResponse {
  id: string;
  content: string;
  modelUsed: string;
  providerKey: ProviderKey;
  promptTokens: number;
  completionTokens: number;
  finishReason: string;
}

export interface AIProviderAdapter {
  providerKey: ProviderKey;
  generateCompletion(
    modelId: string,
    messages: Array<{ role: string; content: string }>,
    options?: { temperature?: number; maxTokens?: number }
  ): Promise<ChatCompletionResponse>;
  streamCompletion(
    modelId: string,
    messages: Array<{ role: string; content: string }>,
    options?: { temperature?: number; maxTokens?: number }
  ): AsyncIterable<ChatChunk>;
}
