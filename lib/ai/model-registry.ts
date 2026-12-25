import {
  ExternalModel,
  NexoraModelFamily,
  NexoraModelVersion,
  NexoraModelRoute,
} from "./types";
import { AdminConfigStore, ModelAdminOverride } from "@/lib/admin/config-store";
import { PlanTier } from "@/lib/entitlements/types";

// ============================================================================
// VERIFIED EXTERNAL MODELS (Official IDs & verified capabilities)
// ============================================================================
export const EXTERNAL_MODELS: ExternalModel[] = [
  {
    id: "openai:gpt-4o-mini",
    providerKey: "openai",
    providerModelId: "gpt-4o-mini",
    displayName: "GPT-4o mini",
    description: "Fast, lightweight model for everyday tasks with high efficiency.",
    identifierKind: "mutable_alias",
    capabilities: {
      supportsStreaming: true,
      supportsTools: true,
      supportsVision: true,
      supportsDocumentInput: true,
      supportsWebSearch: true,
      supportsJsonOutput: true,
    },
    contextWindow: 128000,
    maxOutputTokens: 16384,
    inputPricePerMillionUSD: 0.15,
    outputPricePerMillionUSD: 0.6,
    status: "active",
    verifiedAt: "2026-10-21T00:00:00Z",
  },
  {
    id: "openai:gpt-4o",
    providerKey: "openai",
    providerModelId: "gpt-4o",
    displayName: "GPT-4o (Omni)",
    description: "Flagship multimodal intelligence for complex analysis and reasoning.",
    identifierKind: "mutable_alias",
    capabilities: {
      supportsStreaming: true,
      supportsTools: true,
      supportsVision: true,
      supportsDocumentInput: true,
      supportsWebSearch: true,
      supportsJsonOutput: true,
    },
    contextWindow: 128000,
    maxOutputTokens: 16384,
    inputPricePerMillionUSD: 2.5,
    outputPricePerMillionUSD: 10.0,
    status: "active",
    verifiedAt: "2026-10-21T00:00:00Z",
  },
  {
    id: "anthropic:claude-3-5-haiku",
    providerKey: "anthropic",
    providerModelId: "claude-3-5-haiku-20241022",
    displayName: "Claude 3.5 Haiku",
    description: "Next-generation ultra-fast intelligence with exceptional coding responsiveness.",
    identifierKind: "immutable_snapshot",
    capabilities: {
      supportsStreaming: true,
      supportsTools: true,
      supportsVision: false,
      supportsDocumentInput: true,
      supportsWebSearch: true,
      supportsJsonOutput: true,
    },
    contextWindow: 200000,
    maxOutputTokens: 8192,
    inputPricePerMillionUSD: 1.0,
    outputPricePerMillionUSD: 5.0,
    status: "active",
    verifiedAt: "2026-10-21T00:00:00Z",
  },
  {
    id: "anthropic:claude-3-5-sonnet",
    providerKey: "anthropic",
    providerModelId: "claude-3-5-sonnet-20241022",
    displayName: "Claude 3.5 Sonnet",
    description: "Industry-leading reasoning and vision model for sophisticated engineering and research.",
    identifierKind: "immutable_snapshot",
    capabilities: {
      supportsStreaming: true,
      supportsTools: true,
      supportsVision: true,
      supportsDocumentInput: true,
      supportsWebSearch: true,
      supportsJsonOutput: true,
    },
    contextWindow: 200000,
    maxOutputTokens: 8192,
    inputPricePerMillionUSD: 3.0,
    outputPricePerMillionUSD: 15.0,
    status: "active",
    verifiedAt: "2026-10-21T00:00:00Z",
  },
  {
    id: "gemini:gemini-1.5-flash",
    providerKey: "gemini",
    providerModelId: "gemini-1.5-flash",
    displayName: "Gemini 1.5 Flash",
    description: "Fast, versatile multimodal performance with lightweight latency.",
    identifierKind: "mutable_alias",
    capabilities: {
      supportsStreaming: true,
      supportsTools: true,
      supportsVision: true,
      supportsDocumentInput: true,
      supportsWebSearch: true,
      supportsJsonOutput: true,
    },
    contextWindow: 1048576,
    maxOutputTokens: 8192,
    inputPricePerMillionUSD: 0.075,
    outputPricePerMillionUSD: 0.3,
    status: "active",
    verifiedAt: "2026-10-22T00:00:00Z",
  },
  {
    id: "gemini:gemini-1.5-pro",
    providerKey: "gemini",
    providerModelId: "gemini-1.5-pro",
    displayName: "Gemini 1.5 Pro",
    description: "Google's breakthrough 2M token context window model with complex multimodal reasoning.",
    identifierKind: "mutable_alias",
    capabilities: {
      supportsStreaming: true,
      supportsTools: true,
      supportsVision: true,
      supportsDocumentInput: true,
      supportsWebSearch: true,
      supportsJsonOutput: true,
    },
    contextWindow: 2097152,
    maxOutputTokens: 8192,
    inputPricePerMillionUSD: 1.25,
    outputPricePerMillionUSD: 5.0,
    status: "active",
    verifiedAt: "2026-10-22T00:00:00Z",
  },
  {
    id: "nexora:self-hosted-image",
    providerKey: "nexora",
    providerModelId: process.env.NEXORA_IMAGE_ENGINE_MODEL || "sdxl-turbo",
    displayName: "Nexora Image Engine (Self-Hosted / Open-Weight)",
    description: "Dedicated self-hosted open-weight diffusion engine (SDXL Turbo, FLUX.1-schnell, SD 1.5) running via local or remote inference server without commercial cloud API credits.",
    identifierKind: "mutable_alias",
    capabilities: {
      supportsStreaming: false,
      supportsTools: false,
      supportsVision: false,
      supportsDocumentInput: false,
      supportsWebSearch: false,
      supportsJsonOutput: false,
      supportsImageGeneration: true,
    },
    contextWindow: 4096,
    maxOutputTokens: 2048,
    status: "active",
    verifiedAt: "2026-11-04T00:00:00Z",
  },
  {
    id: "gemini:imagen-3",
    providerKey: "gemini",
    providerModelId: "gemini-2.5-flash-image",
    displayName: "Google Imagen 3 / Gemini Image",
    description: "Google's highest quality photorealistic image generation model with invisible SynthID metadata.",
    identifierKind: "mutable_alias",
    capabilities: {
      supportsStreaming: false,
      supportsTools: false,
      supportsVision: false,
      supportsDocumentInput: false,
      supportsWebSearch: false,
      supportsJsonOutput: false,
      supportsImageGeneration: true,
      supportsImageEditing: true,
    },
    contextWindow: 4096,
    maxOutputTokens: 2048,
    status: "active",
    verifiedAt: "2026-10-28T00:00:00Z",
  },
  {
    id: "openai:dall-e-3",
    providerKey: "openai",
    providerModelId: "dall-e-3",
    displayName: "OpenAI DALL-E 3 / GPT-Image",
    description: "High fidelity image synthesis with fine detail, precise style matching, and clean typography.",
    identifierKind: "mutable_alias",
    capabilities: {
      supportsStreaming: false,
      supportsTools: false,
      supportsVision: false,
      supportsDocumentInput: false,
      supportsWebSearch: false,
      supportsJsonOutput: false,
      supportsImageGeneration: true,
      supportsImageEditing: true,
    },
    contextWindow: 4096,
    maxOutputTokens: 2048,
    status: "active",
    verifiedAt: "2026-10-28T00:00:00Z",
  },
  {
    id: "replicate:flux-schnell",
    providerKey: "replicate",
    providerModelId: "black-forest-labs/flux-schnell",
    displayName: "FLUX.1-schnell",
    description: "Ultra-fast high-resolution open weights image generation model.",
    identifierKind: "mutable_alias",
    capabilities: {
      supportsStreaming: false,
      supportsTools: false,
      supportsVision: false,
      supportsDocumentInput: false,
      supportsWebSearch: false,
      supportsJsonOutput: false,
      supportsImageGeneration: true,
      supportedInputTypes: ["text/plain"],
      supportedOutputTypes: ["image/webp", "image/png"],
      maxResolution: "1792x1024",
    },
    contextWindow: 1024,
    maxOutputTokens: 1024,
    status: "active",
    verifiedAt: "2026-10-28T00:00:00Z",
    endpointUrl: "https://api.replicate.com/v1/models/black-forest-labs/flux-schnell/predictions",
    planEligibility: ["free", "pro", "family", "enterprise"],
  },
  {
    id: "huggingface:flux-schnell",
    providerKey: "huggingface",
    providerModelId: "black-forest-labs/FLUX.1-schnell",
    displayName: "FLUX.1-schnell (Hugging Face)",
    description: "Next-generation 12-billion parameter rectified flow transformer generating high fidelity raster images in 1-4 steps via Hugging Face Serverless Inference.",
    identifierKind: "mutable_alias",
    capabilities: {
      supportsStreaming: false,
      supportsTools: false,
      supportsVision: false,
      supportsDocumentInput: false,
      supportsWebSearch: false,
      supportsJsonOutput: false,
      supportsImageGeneration: true,
      supportedInputTypes: ["text/plain"],
      supportedOutputTypes: ["image/jpeg", "image/png", "image/webp"],
      maxResolution: "1792x1024",
    },
    contextWindow: 1024,
    maxOutputTokens: 1024,
    status: "active",
    verifiedAt: "2026-11-04T00:00:00Z",
    endpointUrl: "https://router.huggingface.co/hf-inference/models/black-forest-labs/FLUX.1-schnell",
    planEligibility: ["free", "pro", "family", "enterprise"],
  },
  {
    id: "huggingface:sdxl-base",
    providerKey: "huggingface",
    providerModelId: "stabilityai/stable-diffusion-xl-base-1.0",
    displayName: "Stable Diffusion XL (Hugging Face)",
    description: "Flagship open-weight latent diffusion model delivering detailed 1024x1024 photographic and artistic outputs via Hugging Face Serverless Inference.",
    identifierKind: "mutable_alias",
    capabilities: {
      supportsStreaming: false,
      supportsTools: false,
      supportsVision: false,
      supportsDocumentInput: false,
      supportsWebSearch: false,
      supportsJsonOutput: false,
      supportsImageGeneration: true,
      supportedInputTypes: ["text/plain"],
      supportedOutputTypes: ["image/jpeg", "image/png"],
      maxResolution: "1024x1024",
    },
    contextWindow: 1024,
    maxOutputTokens: 1024,
    status: "active",
    verifiedAt: "2026-11-04T00:00:00Z",
    endpointUrl: "https://router.huggingface.co/hf-inference/models/stabilityai/stable-diffusion-xl-base-1.0",
    planEligibility: ["free", "pro", "family", "enterprise"],
  },
  {
    id: "huggingface:musicgen",
    providerKey: "huggingface",
    providerModelId: "sanchit-gandhi/musicgen-streaming",
    displayName: "Meta MusicGen (Hugging Face ZeroGPU)",
    description: "Open-weight Meta MusicGen generative audio synthesis running on free Hugging Face ZeroGPU Spaces.",
    identifierKind: "mutable_alias",
    capabilities: {
      supportsStreaming: false,
      supportsTools: false,
      supportsVision: false,
      supportsDocumentInput: false,
      supportsWebSearch: false,
      supportsJsonOutput: false,
      supportsMusicGeneration: true,
      supportedInputTypes: ["text/plain"],
      supportedOutputTypes: ["audio/aac", "audio/wav"],
      maxDurationSeconds: 30,
    },
    contextWindow: 1024,
    maxOutputTokens: 1024,
    status: "active",
    verifiedAt: "2026-12-25T00:00:00Z",
    endpointUrl: "https://sanchit-gandhi-musicgen-streaming.hf.space",
    planEligibility: ["free", "pro", "family", "enterprise"],
  },
  {
    id: "huggingface:modelscope-t2v",
    providerKey: "huggingface",
    providerModelId: "mediasynthesismuseum/modelscope-text-to-video",
    displayName: "ModelScope Text-to-Video (Hugging Face ZeroGPU)",
    description: "Open-weight text-to-video diffusion pipeline running on free Hugging Face ZeroGPU Spaces.",
    identifierKind: "mutable_alias",
    capabilities: {
      supportsStreaming: false,
      supportsTools: false,
      supportsVision: false,
      supportsDocumentInput: false,
      supportsWebSearch: false,
      supportsJsonOutput: false,
      supportsVideoGeneration: true,
      supportedInputTypes: ["text/plain"],
      supportedOutputTypes: ["video/mp4"],
      maxResolution: "512x512",
      maxDurationSeconds: 8,
    },
    contextWindow: 1024,
    maxOutputTokens: 1024,
    status: "active",
    verifiedAt: "2026-12-25T00:00:00Z",
    endpointUrl: "https://mediasynthesismuseum-modelscope-text-to-video.hf.space",
    planEligibility: ["free", "pro", "family", "enterprise"],
  },
  {
    id: "replicate:minimax-video",
    providerKey: "replicate",
    providerModelId: "minimax/video-01",
    displayName: "MiniMax Video-01",
    description: "High-definition AI video generator rendering cinematic clips from natural language.",
    identifierKind: "mutable_alias",
    capabilities: {
      supportsStreaming: false,
      supportsTools: false,
      supportsVision: false,
      supportsDocumentInput: false,
      supportsWebSearch: false,
      supportsJsonOutput: false,
      supportsVideoGeneration: true,
      supportedInputTypes: ["text/plain"],
      supportedOutputTypes: ["video/mp4"],
      maxResolution: "1280x720",
      maxDurationSeconds: 6,
    },
    contextWindow: 1024,
    maxOutputTokens: 1024,
    status: "active",
    verifiedAt: "2026-10-30T00:00:00Z",
    endpointUrl: "https://api.replicate.com/v1/models/minimax/video-01/predictions",
    planEligibility: ["pro", "enterprise"],
  },
  {
    id: "suno:v3-5",
    providerKey: "suno",
    providerModelId: "chirp-v3-5",
    displayName: "Suno v3.5 Studio",
    description: "Industry-standard generative music platform for full vocal and instrumental songs.",
    identifierKind: "mutable_alias",
    capabilities: {
      supportsStreaming: false,
      supportsTools: false,
      supportsVision: false,
      supportsDocumentInput: false,
      supportsWebSearch: false,
      supportsJsonOutput: false,
      supportsMusicGeneration: true,
      supportedInputTypes: ["text/plain"],
      supportedOutputTypes: ["audio/mp3"],
      maxDurationSeconds: 120,
    },
    contextWindow: 4096,
    maxOutputTokens: 1024,
    status: "active",
    verifiedAt: "2026-10-30T00:00:00Z",
    endpointUrl: "https://api.suno.ai/v1/generate",
    planEligibility: ["pro", "enterprise"],
  },
  {
    id: "nexora:synthesizer",
    providerKey: "nexora",
    providerModelId: "nexora-synthesizer-v1",
    displayName: "Nexora Studio Multi-Track Synthesizer",
    description: "Deterministic 16-bit 44.1kHz stereo multi-track instrumental synthesis engine.",
    identifierKind: "immutable_snapshot",
    capabilities: {
      supportsStreaming: false,
      supportsTools: false,
      supportsVision: false,
      supportsDocumentInput: false,
      supportsWebSearch: false,
      supportsJsonOutput: false,
      supportsMusicGeneration: true,
      supportedInputTypes: ["text/plain"],
      supportedOutputTypes: ["audio/wav"],
      maxDurationSeconds: 60,
    },
    contextWindow: 2048,
    maxOutputTokens: 1024,
    status: "active",
    verifiedAt: "2026-10-30T00:00:00Z",
    planEligibility: ["free", "pro", "family", "enterprise"],
  },
];

// ============================================================================
// NEXORA BRANDED MODEL FAMILIES
// Transparent routing profiles managed by Nexora
// ============================================================================
export const NEXORA_MODEL_FAMILIES: NexoraModelFamily[] = [
  {
    id: "family-chat",
    slug: "nexora-chat",
    displayName: "Nexora Chat",
    description: "Everyday conversational AI, assistant directives, and fast reasoning.",
    status: "active",
    primaryModality: "text",
    versionLabel: "1.0",
  },
  {
    id: "family-swift",
    slug: "nexora-swift",
    displayName: "Nexora Swift",
    description: "Optimized for ultra-low latency, real-time responses, and high-frequency queries.",
    status: "active",
    primaryModality: "text",
    versionLabel: "1.0",
  },
  {
    id: "family-core",
    slug: "nexora-core",
    displayName: "Nexora Core",
    description: "Balanced, general-purpose intelligence for daily workflows, writing, and summaries.",
    status: "active",
    primaryModality: "text",
    versionLabel: "1.0",
  },
  {
    id: "family-reason",
    slug: "nexora-reason",
    displayName: "Nexora Reason",
    description: "Deep analytical intelligence engineered for multi-step math, logic, and architecture.",
    status: "active",
    primaryModality: "text",
    versionLabel: "1.0",
  },
  {
    id: "family-vision",
    slug: "nexora-vision",
    displayName: "Nexora Vision",
    description: "High-acuity multimodal reasoning across diagrams, documents, and technical imagery.",
    status: "active",
    primaryModality: "document",
    versionLabel: "1.0",
  },
  {
    id: "family-image",
    slug: "nexora-image",
    displayName: "Nexora Image",
    description: "Universal visual synthesis engine with self-hosted open-weight diffusion support (SDXL Turbo, FLUX.1-schnell, SD 1.5) and verified cloud multimodal fallbacks.",
    status: "active",
    primaryModality: "image",
    versionLabel: "1.0",
  },
  {
    id: "family-music",
    slug: "nexora-music",
    displayName: "Nexora Music",
    description: "Studio audio and music composition powering melodies, songs, and instrumental arrangements.",
    status: "active",
    primaryModality: "audio",
    versionLabel: "1.0",
  },
  {
    id: "family-video",
    slug: "nexora-video",
    displayName: "Nexora Video",
    description: "Motion visual and cinematic video generation engine.",
    status: "active",
    primaryModality: "video",
    versionLabel: "1.0",
  },
  {
    id: "family-lyrics",
    slug: "nexora-lyrics",
    displayName: "Nexora Lyrics",
    description: "Structured multilingual songwriting and lyrics engine powered by verified text models.",
    status: "active",
    primaryModality: "text",
    versionLabel: "1.0",
  },
];

// ============================================================================
// IMMUTABLE NEXORA MODEL VERSIONS
// ============================================================================
export const NEXORA_MODEL_VERSIONS: NexoraModelVersion[] = [
  {
    id: "nexora-chat@1.0.0",
    familySlug: "nexora-chat",
    versionMajor: 1,
    versionMinor: 0,
    versionPatch: 0,
    versionLabel: "1.0",
    status: "published",
    capabilities: {
      supportsStreaming: true,
      supportsTools: true,
      supportsVision: true,
      supportsDocumentInput: true,
      supportsWebSearch: true,
      supportsJsonOutput: true,
    },
    publishedAt: "2026-10-21T00:00:00Z",
  },
  {
    id: "nexora-swift@1.0.0",
    familySlug: "nexora-swift",
    versionMajor: 1,
    versionMinor: 0,
    versionPatch: 0,
    versionLabel: "1.0",
    status: "published",
    capabilities: {
      supportsStreaming: true,
      supportsTools: true,
      supportsVision: false,
      supportsDocumentInput: true,
      supportsWebSearch: true,
      supportsJsonOutput: true,
    },
    publishedAt: "2026-10-21T00:00:00Z",
  },
  {
    id: "nexora-core@1.0.0",
    familySlug: "nexora-core",
    versionMajor: 1,
    versionMinor: 0,
    versionPatch: 0,
    versionLabel: "1.0",
    status: "published",
    capabilities: {
      supportsStreaming: true,
      supportsTools: true,
      supportsVision: true,
      supportsDocumentInput: true,
      supportsWebSearch: true,
      supportsJsonOutput: true,
    },
    publishedAt: "2026-10-21T00:00:00Z",
  },
  {
    id: "nexora-reason@1.0.0",
    familySlug: "nexora-reason",
    versionMajor: 1,
    versionMinor: 0,
    versionPatch: 0,
    versionLabel: "1.0",
    status: "published",
    capabilities: {
      supportsStreaming: true,
      supportsTools: true,
      supportsVision: true,
      supportsDocumentInput: true,
      supportsWebSearch: true,
      supportsJsonOutput: true,
    },
    publishedAt: "2026-10-21T00:00:00Z",
  },
  {
    id: "nexora-vision@1.0.0",
    familySlug: "nexora-vision",
    versionMajor: 1,
    versionMinor: 0,
    versionPatch: 0,
    versionLabel: "1.0",
    status: "published",
    capabilities: {
      supportsStreaming: true,
      supportsTools: true,
      supportsVision: true,
      supportsDocumentInput: true,
      supportsWebSearch: true,
      supportsJsonOutput: true,
    },
    publishedAt: "2026-10-21T00:00:00Z",
  },
  {
    id: "nexora-image@1.0.0",
    familySlug: "nexora-image",
    versionMajor: 1,
    versionMinor: 0,
    versionPatch: 0,
    versionLabel: "1.0",
    status: "published",
    capabilities: {
      supportsStreaming: false,
      supportsTools: false,
      supportsVision: false,
      supportsDocumentInput: false,
      supportsWebSearch: false,
      supportsJsonOutput: false,
      supportsImageGeneration: true,
    },
    publishedAt: "2026-10-28T00:00:00Z",
  },
  {
    id: "nexora-music@1.0.0",
    familySlug: "nexora-music",
    versionMajor: 1,
    versionMinor: 0,
    versionPatch: 0,
    versionLabel: "1.0",
    status: "published",
    capabilities: {
      supportsStreaming: false,
      supportsTools: false,
      supportsVision: false,
      supportsDocumentInput: false,
      supportsWebSearch: false,
      supportsJsonOutput: false,
      supportsMusicGeneration: true,
      maxDurationSeconds: 120,
    },
    publishedAt: "2026-10-30T00:00:00Z",
  },
  {
    id: "nexora-video@1.0.0",
    familySlug: "nexora-video",
    versionMajor: 1,
    versionMinor: 0,
    versionPatch: 0,
    versionLabel: "1.0",
    status: "published",
    capabilities: {
      supportsStreaming: false,
      supportsTools: false,
      supportsVision: false,
      supportsDocumentInput: false,
      supportsWebSearch: false,
      supportsJsonOutput: false,
      supportsVideoGeneration: true,
      maxDurationSeconds: 10,
    },
    publishedAt: "2026-10-30T00:00:00Z",
  },
  {
    id: "nexora-lyrics@1.0.0",
    familySlug: "nexora-lyrics",
    versionMajor: 1,
    versionMinor: 0,
    versionPatch: 0,
    versionLabel: "1.0",
    status: "published",
    capabilities: {
      supportsStreaming: true,
      supportsTools: false,
      supportsVision: false,
      supportsDocumentInput: false,
      supportsWebSearch: false,
      supportsJsonOutput: true,
    },
    publishedAt: "2026-12-25T00:00:00Z",
  },
];

// ============================================================================
// IMMUTABLE MODEL ROUTES (Prioritized Primary and Fallback targets)
// ============================================================================
export const MODEL_ROUTES: NexoraModelRoute[] = [
  // Nexora Chat 1.0: Primary GPT-4o-mini, Fallback Gemini 1.5 Flash, Fallback Claude 3.5 Haiku
  {
    modelVersionId: "nexora-chat@1.0.0",
    externalModelId: "openai:gpt-4o-mini",
    priority: 1,
    routeRole: "primary",
    enabled: true,
  },
  {
    modelVersionId: "nexora-chat@1.0.0",
    externalModelId: "gemini:gemini-1.5-flash",
    priority: 2,
    routeRole: "fallback",
    enabled: true,
  },
  {
    modelVersionId: "nexora-chat@1.0.0",
    externalModelId: "anthropic:claude-3-5-haiku",
    priority: 3,
    routeRole: "fallback",
    enabled: true,
  },
  // Nexora Image 1.0: Priority 1 Self-Hosted Open-Weight Engine, Priority 2 Hugging Face Serverless, Priority 3 Google Imagen 3, Priority 4 OpenAI DALL-E 3
  {
    modelVersionId: "nexora-image@1.0.0",
    externalModelId: "nexora:self-hosted-image",
    priority: 1,
    routeRole: "primary",
    enabled: true,
  },
  {
    modelVersionId: "nexora-image@1.0.0",
    externalModelId: "huggingface:flux-schnell",
    priority: 2,
    routeRole: "fallback",
    enabled: true,
  },
  {
    modelVersionId: "nexora-image@1.0.0",
    externalModelId: "gemini:imagen-3",
    priority: 3,
    routeRole: "fallback",
    enabled: true,
  },
  {
    modelVersionId: "nexora-image@1.0.0",
    externalModelId: "openai:dall-e-3",
    priority: 4,
    routeRole: "fallback",
    enabled: true,
  },

  // Nexora Swift 1.0: Primary Anthropic Haiku, Fallback OpenAI GPT-4o-mini, Fallback Gemini 1.5 Flash
  {
    modelVersionId: "nexora-swift@1.0.0",
    externalModelId: "anthropic:claude-3-5-haiku",
    priority: 1,
    routeRole: "primary",
    enabled: true,
  },
  {
    modelVersionId: "nexora-swift@1.0.0",
    externalModelId: "openai:gpt-4o-mini",
    priority: 2,
    routeRole: "fallback",
    enabled: true,
  },
  {
    modelVersionId: "nexora-swift@1.0.0",
    externalModelId: "gemini:gemini-1.5-flash",
    priority: 3,
    routeRole: "fallback",
    enabled: true,
  },

  // Nexora Core 1.0: Primary Gemini 1.5 Flash, Fallback OpenAI GPT-4o-mini, Fallback Anthropic Haiku
  {
    modelVersionId: "nexora-core@1.0.0",
    externalModelId: "gemini:gemini-1.5-flash",
    priority: 1,
    routeRole: "primary",
    enabled: true,
  },
  {
    modelVersionId: "nexora-core@1.0.0",
    externalModelId: "openai:gpt-4o-mini",
    priority: 2,
    routeRole: "fallback",
    enabled: true,
  },
  {
    modelVersionId: "nexora-core@1.0.0",
    externalModelId: "anthropic:claude-3-5-haiku",
    priority: 3,
    routeRole: "fallback",
    enabled: true,
  },

  // Nexora Reason 1.0: Primary Anthropic Sonnet, Fallback OpenAI GPT-4o, Fallback Gemini 1.5 Pro
  {
    modelVersionId: "nexora-reason@1.0.0",
    externalModelId: "anthropic:claude-3-5-sonnet",
    priority: 1,
    routeRole: "primary",
    enabled: true,
  },
  {
    modelVersionId: "nexora-reason@1.0.0",
    externalModelId: "openai:gpt-4o",
    priority: 2,
    routeRole: "fallback",
    enabled: true,
  },
  {
    modelVersionId: "nexora-reason@1.0.0",
    externalModelId: "gemini:gemini-1.5-pro",
    priority: 3,
    routeRole: "fallback",
    enabled: true,
  },

  // Nexora Vision 1.0: Primary OpenAI GPT-4o, Fallback Anthropic Sonnet, Fallback Gemini 1.5 Pro
  {
    modelVersionId: "nexora-vision@1.0.0",
    externalModelId: "openai:gpt-4o",
    priority: 1,
    routeRole: "primary",
    enabled: true,
  },
  {
    modelVersionId: "nexora-vision@1.0.0",
    externalModelId: "anthropic:claude-3-5-sonnet",
    priority: 2,
    routeRole: "fallback",
    enabled: true,
  },
  {
    modelVersionId: "nexora-vision@1.0.0",
    externalModelId: "gemini:gemini-1.5-pro",
    priority: 3,
    routeRole: "fallback",
    enabled: true,
  },

  // Nexora Music 1.0: Primary Free Hugging Face ZeroGPU MusicGen, Fallback Nexora Synthesizer, Fallback Suno v3.5
  {
    modelVersionId: "nexora-music@1.0.0",
    externalModelId: "huggingface:musicgen",
    priority: 1,
    routeRole: "primary",
    enabled: true,
  },
  {
    modelVersionId: "nexora-music@1.0.0",
    externalModelId: "nexora:synthesizer",
    priority: 2,
    routeRole: "fallback",
    enabled: true,
  },
  {
    modelVersionId: "nexora-music@1.0.0",
    externalModelId: "suno:v3-5",
    priority: 3,
    routeRole: "fallback",
    enabled: true,
  },

  // Nexora Lyrics 1.0: Primary Gemini 1.5 Flash (Free tier compatible), Fallback OpenAI GPT-4o-mini, Fallback Anthropic Haiku
  {
    modelVersionId: "nexora-lyrics@1.0.0",
    externalModelId: "gemini:gemini-1.5-flash",
    priority: 1,
    routeRole: "primary",
    enabled: true,
  },
  {
    modelVersionId: "nexora-lyrics@1.0.0",
    externalModelId: "openai:gpt-4o-mini",
    priority: 2,
    routeRole: "fallback",
    enabled: true,
  },
  {
    modelVersionId: "nexora-lyrics@1.0.0",
    externalModelId: "anthropic:claude-3-5-haiku",
    priority: 3,
    routeRole: "fallback",
    enabled: true,
  },

  // Nexora Video 1.0: Primary Free HF ZeroGPU ModelScope T2V, Fallback Replicate MiniMax Video-01
  {
    modelVersionId: "nexora-video@1.0.0",
    externalModelId: "huggingface:modelscope-t2v",
    priority: 1,
    routeRole: "primary",
    enabled: true,
  },
  {
    modelVersionId: "nexora-video@1.0.0",
    externalModelId: "replicate:minimax-video",
    priority: 2,
    routeRole: "fallback",
    enabled: true,
  },
];

function getDefaultPlanEligibility(m: ExternalModel): PlanTier[] {
  if (m.planEligibility && m.planEligibility.length > 0) {
    return m.planEligibility;
  }
  if (
    m.id === "openai:gpt-4o-mini" ||
    m.id === "gemini:gemini-1.5-flash" ||
    m.id === "nexora:synthesizer" ||
    m.id === "nexora:self-hosted-image" ||
    m.id === "gemini:imagen-3" ||
    m.id === "openai:dall-e-3"
  ) {
    return m.id === "openai:dall-e-3" ? ["pro", "family", "enterprise"] : ["free", "pro", "family", "enterprise"];
  }
  return ["pro", "family", "enterprise"];
}

function normalizeExternalModel(base: ExternalModel): ExternalModel {
  const override = AdminConfigStore.getModelOverride(base.id);
  const isMedia = Boolean(
    base.capabilities.supportsImageGeneration ||
      base.capabilities.supportsMusicGeneration ||
      base.capabilities.supportsVideoGeneration
  );
  const defaultReliability = {
    timeoutMs: base.capabilities.supportsVideoGeneration ? 90000 : isMedia ? 45000 : 30000,
    maxRetries: isMedia ? 0 : 1,
    backoffMs: 500,
  };
  const defaultUsageLimits = {
    requestsPerMinute: isMedia ? 15 : 60,
    monthlyQuota: undefined as number | undefined,
  };

  return {
    ...base,
    displayName: override?.displayName || base.displayName,
    providerModelId: override?.providerModelId || base.providerModelId,
    version: override?.version || base.version || "1.0",
    status: override?.status || base.status,
    contextWindow: override?.contextWindow ?? base.contextWindow,
    maxOutputTokens: override?.maxOutputTokens ?? base.maxOutputTokens,
    planEligibility: override?.planEligibility || getDefaultPlanEligibility(base),
    capabilities: {
      ...base.capabilities,
      ...(override?.capabilities || {}),
    },
    usageLimits: {
      ...defaultUsageLimits,
      ...(base.usageLimits || {}),
      ...(override?.usageLimits || {}),
    },
    reliability: {
      ...defaultReliability,
      ...(base.reliability || {}),
      ...(override?.reliability || {}),
    },
  };
}

// ============================================================================
// MODEL REGISTRY SERVICE
// ============================================================================
export class ModelRegistry {
  static getEffectiveModel(
    id: string,
    options?: { includeDisabled?: boolean }
  ): ExternalModel | undefined {
    const base = EXTERNAL_MODELS.find((m) => m.id === id);
    if (!base) return undefined;
    const merged = normalizeExternalModel(base);
    if (!options?.includeDisabled && merged.status !== "active") {
      return undefined;
    }
    return merged;
  }

  static getExternalModel(id: string): ExternalModel | undefined {
    return this.getEffectiveModel(id, { includeDisabled: false });
  }

  static updateModelConfig(
    modelId: string,
    patch: Partial<Omit<ModelAdminOverride, "updatedAt" | "updatedBy">>,
    actor?: string
  ): ExternalModel {
    const base = EXTERNAL_MODELS.find((m) => m.id === modelId);
    if (!base) {
      throw new Error(`Unknown model ID '${modelId}'.`);
    }

    const sanitized: Partial<ModelAdminOverride> = {};
    if (
      patch.status === "active" ||
      patch.status === "disabled" ||
      patch.status === "deprecated" ||
      patch.status === "unavailable"
    ) {
      sanitized.status = patch.status;
    }
    if (typeof patch.displayName === "string" && patch.displayName.trim()) {
      sanitized.displayName = patch.displayName.trim();
    }
    if (typeof patch.providerModelId === "string" && patch.providerModelId.trim()) {
      sanitized.providerModelId = patch.providerModelId.trim();
    }
    if (typeof patch.version === "string" && patch.version.trim()) {
      sanitized.version = patch.version.trim();
    }
    if (patch.contextWindow !== undefined) {
      const cw = Number(patch.contextWindow);
      if (!Number.isFinite(cw) || cw < 256) {
        throw new Error("contextWindow must be >= 256 tokens.");
      }
      sanitized.contextWindow = Math.floor(cw);
    }
    if (patch.maxOutputTokens !== undefined) {
      const mo = Number(patch.maxOutputTokens);
      if (!Number.isFinite(mo) || mo < 64) {
        throw new Error("maxOutputTokens must be >= 64 tokens.");
      }
      sanitized.maxOutputTokens = Math.floor(mo);
    }
    if (Array.isArray(patch.planEligibility)) {
      const validPlans = new Set<PlanTier>(["free", "pro", "family", "enterprise"]);
      sanitized.planEligibility = patch.planEligibility.filter((p): p is PlanTier =>
        validPlans.has(p)
      );
    }
    if (patch.capabilities) {
      sanitized.capabilities = { ...patch.capabilities };
    }
    if (patch.usageLimits) {
      sanitized.usageLimits = { ...patch.usageLimits };
    }
    if (patch.reliability) {
      const timeoutMs = Math.max(1000, Math.min(180000, Math.floor(Number(patch.reliability.timeoutMs) || 30000)));
      const maxRetries = Math.max(0, Math.min(5, Math.floor(Number(patch.reliability.maxRetries) || 0)));
      sanitized.reliability = {
        timeoutMs,
        maxRetries,
        backoffMs: patch.reliability.backoffMs !== undefined ? Math.max(100, Math.floor(patch.reliability.backoffMs)) : undefined,
      };
    }

    AdminConfigStore.setModelOverride(modelId, sanitized, actor);
    const updated = this.getEffectiveModel(modelId, { includeDisabled: true });
    if (!updated) {
      throw new Error(`Failed to load updated model '${modelId}'.`);
    }
    return updated;
  }

  static setModelEnabled(modelId: string, enabled: boolean, actor?: string): ExternalModel {
    return this.updateModelConfig(modelId, { status: enabled ? "active" : "disabled" }, actor);
  }

  static getModelVersion(id: string): NexoraModelVersion | undefined {
    return NEXORA_MODEL_VERSIONS.find((v) => v.id === id && v.status === "published");
  }

  static getRoutesForVersion(modelVersionId: string): NexoraModelRoute[] {
    return MODEL_ROUTES.filter((r) => {
      if (r.modelVersionId !== modelVersionId || !r.enabled) return false;
      const effective = this.getEffectiveModel(r.externalModelId);
      return Boolean(effective && effective.status === "active");
    }).sort((a, b) => a.priority - b.priority);
  }

  static getEligibleModelsForPlan(planId: "free" | "pro" | "family" | "enterprise") {
    const activeExternal = EXTERNAL_MODELS.map(normalizeExternalModel).filter(
      (m) => m.status === "active" && Boolean(m.planEligibility?.includes(planId))
    );

    if (planId === "free") {
      // Free/Basic users retain Chat, Swift, Core, Lyrics, Image, and Music profiles
      return {
        nexoraModels: NEXORA_MODEL_FAMILIES.filter(
          (f) =>
            f.slug === "nexora-chat" ||
            f.slug === "nexora-swift" ||
            f.slug === "nexora-core" ||
            f.slug === "nexora-lyrics" ||
            f.slug === "nexora-image" ||
            f.slug === "nexora-music"
        ),
        externalModels: activeExternal,
      };
    }

    // Pro, Family, and Enterprise see all active models permitted for their tier
    return {
      nexoraModels: NEXORA_MODEL_FAMILIES,
      externalModels: activeExternal,
    };
  }

  /**
   * Resolves a creative API model parameter against the registry without silent model substitution.
   */
  static resolveCreativeSelection(
    modality: "image" | "music" | "lyrics" | "video",
    requestedModel: string | undefined,
    userPlan: "free" | "pro" | "family" | "enterprise"
  ): {
    canonicalModelId: string;
    externalModel?: ExternalModel;
    providerOverride?: string;
    allowModelFallback: boolean;
  } {
    const clean = requestedModel?.trim();

    const defaultFamily =
      modality === "image"
        ? "nexora-image"
        : modality === "music"
        ? "nexora-music"
        : modality === "video"
        ? "nexora-video"
        : "nexora-lyrics";

    if (!clean || clean === defaultFamily || clean === `${defaultFamily}@1.0.0`) {
      return {
        canonicalModelId: defaultFamily,
        allowModelFallback: true,
      };
    }

    // Support documented creative /api/v1/models aliases cleanly
    const aliasMap: Record<string, string> = {
      "nexora-image-flux": "huggingface:flux-schnell",
      "flux-schnell": "huggingface:flux-schnell",
      "nexora-music-v1": "nexora-music",
      "nexora-lyrics-v1": "nexora-lyrics",
      "nexora-video-v1": "nexora-video",
    };
    const lookupId = aliasMap[clean] || clean;

    if (lookupId === defaultFamily || lookupId === `${defaultFamily}@1.0.0`) {
      return {
        canonicalModelId: clean,
        allowModelFallback: true,
      };
    }

    // Check branded text family for lyrics (e.g., nexora-core, nexora-swift, nexora-reason)
    const familyVersionId = lookupId.includes("@") ? lookupId : `${lookupId}@1.0.0`;
    const branded = this.getModelVersion(familyVersionId);
    if (branded) {
      if (modality !== "lyrics") {
        throw Object.assign(
          new Error(`Model '${clean}' does not support ${modality} generation.`),
          { code: "CAPABILITY_MISMATCH", status: 400 }
        );
      }
      if (
        userPlan === "free" &&
        branded.familySlug !== "nexora-swift" &&
        branded.familySlug !== "nexora-core" &&
        branded.familySlug !== "nexora-chat" &&
        branded.familySlug !== "nexora-lyrics"
      ) {
        throw Object.assign(
          new Error(`Model '${clean}' requires a Pro or Enterprise subscription.`),
          { code: "PLAN_RESTRICTED", status: 403 }
        );
      }
      return {
        canonicalModelId: branded.familySlug,
        allowModelFallback: true,
      };
    }

    const maybeDisabled = this.getEffectiveModel(lookupId, { includeDisabled: true });
    if (maybeDisabled && maybeDisabled.status !== "active") {
      throw Object.assign(
        new Error(`Model '${maybeDisabled.displayName}' is currently disabled by administrator policy.`),
        { code: "MODEL_DISABLED", status: 403 }
      );
    }

    const external = maybeDisabled;
    if (!external) {
      throw Object.assign(
        new Error(`Unsupported or unrecognized ${modality} model '${clean}'.`),
        { code: "UNSUPPORTED_MODEL", status: 400 }
      );
    }

    if (
      (modality === "image" && !external.capabilities.supportsImageGeneration) ||
      (modality === "music" && !external.capabilities.supportsMusicGeneration) ||
      (modality === "video" && !external.capabilities.supportsVideoGeneration) ||
      (modality === "lyrics" && !external.capabilities.supportsStreaming)
    ) {
      throw Object.assign(
        new Error(`Model '${clean}' does not support ${modality} generation.`),
        { code: "CAPABILITY_MISMATCH", status: 400 }
      );
    }

    const isAllowedForPlan = Boolean(external.planEligibility?.includes(userPlan));
    if (!isAllowedForPlan) {
      throw Object.assign(
        new Error(`Model '${external.displayName}' requires a Pro or Enterprise subscription.`),
        { code: "PLAN_RESTRICTED", status: 403 }
      );
    }

    const providerOverride =
      external.providerKey === "nexora" && modality === "music"
        ? "synthesizer"
        : external.providerKey;

    return {
      canonicalModelId: external.id,
      externalModel: external,
      providerOverride,
      allowModelFallback: false,
    };
  }
}
