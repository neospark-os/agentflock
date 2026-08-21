import type { StructuredOutputConfig } from '../config/types.js';

export const COORDINATOR_PROTOCOLS = ['openai-chat-completions', 'anthropic-messages'] as const;
export type CoordinatorProtocol = (typeof COORDINATOR_PROTOCOLS)[number];

export interface ProviderProfile {
  id: string;
  displayName: string;
  baseUrl: string;
  model: string;
  apiKeyEnv?: string;
  protocol: CoordinatorProtocol;
  structuredOutput: StructuredOutputConfig;
  reasoningSplit?: boolean;
  headers?: Readonly<Record<string, string>>;
}

// These profiles describe protocol behavior, not a provider allowlist. An
// unknown provider name remains valid and uses the generic OpenAI-compatible
// contract. Keep model identifiers as onboarding defaults only: `doctor
// --check-provider true` is the authority for the user's chosen account/model.
export const PROVIDER_PROFILES: Readonly<Record<string, ProviderProfile>> = {
  openrouter: {
    id: 'openrouter',
    displayName: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'openai/gpt-5.6-luna',
    apiKeyEnv: 'OPENROUTER_API_KEY',
    protocol: 'openai-chat-completions',
    structuredOutput: 'json_object',
    headers: { 'X-OpenRouter-Title': 'AgentFlock' },
  },
  openai: {
    id: 'openai',
    displayName: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-5.4-mini',
    apiKeyEnv: 'OPENAI_API_KEY',
    protocol: 'openai-chat-completions',
    structuredOutput: 'json_object',
  },
  anthropic: {
    id: 'anthropic',
    displayName: 'Anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    model: 'claude-sonnet-4-6',
    apiKeyEnv: 'ANTHROPIC_API_KEY',
    protocol: 'anthropic-messages',
    // Anthropic's OpenAI compatibility endpoint ignores response_format;
    // the native Messages transport plus AgentFlock's schema gate is honest.
    structuredOutput: 'none',
  },
  gemini: {
    id: 'gemini',
    displayName: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    model: 'gemini-3.7-flash',
    apiKeyEnv: 'GEMINI_API_KEY',
    protocol: 'openai-chat-completions',
    structuredOutput: 'json_object',
    headers: { 'x-goog-api-client': 'neospark-agentflock-oai/0.1' },
  },
  deepseek: {
    id: 'deepseek',
    displayName: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-chat',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
    protocol: 'openai-chat-completions',
    structuredOutput: 'json_object',
  },
  minimax: {
    id: 'minimax',
    displayName: 'MiniMax',
    baseUrl: 'https://api.minimax.io/v1',
    model: 'MiniMax-M2.7',
    apiKeyEnv: 'MINIMAX_API_KEY',
    protocol: 'openai-chat-completions',
    structuredOutput: 'json_object',
    reasoningSplit: true,
  },
  xai: {
    id: 'xai',
    displayName: 'xAI',
    baseUrl: 'https://api.x.ai/v1',
    model: 'grok-4.3',
    apiKeyEnv: 'XAI_API_KEY',
    protocol: 'openai-chat-completions',
    structuredOutput: 'json_object',
  },
  mistral: {
    id: 'mistral',
    displayName: 'Mistral AI',
    baseUrl: 'https://api.mistral.ai/v1',
    model: 'mistral-small-latest',
    apiKeyEnv: 'MISTRAL_API_KEY',
    protocol: 'openai-chat-completions',
    structuredOutput: 'json_object',
  },
  groq: {
    id: 'groq',
    displayName: 'Groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    model: 'openai/gpt-oss-20b',
    apiKeyEnv: 'GROQ_API_KEY',
    protocol: 'openai-chat-completions',
    structuredOutput: 'json_object',
  },
  together: {
    id: 'together',
    displayName: 'Together AI',
    baseUrl: 'https://api.together.xyz/v1',
    model: 'openai/gpt-oss-20b',
    apiKeyEnv: 'TOGETHER_API_KEY',
    protocol: 'openai-chat-completions',
    structuredOutput: 'json_object',
  },
  ollama: {
    id: 'ollama',
    displayName: 'Ollama',
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen3-coder',
    protocol: 'openai-chat-completions',
    structuredOutput: 'none',
  },
  'lm-studio': {
    id: 'lm-studio',
    displayName: 'LM Studio',
    baseUrl: 'http://127.0.0.1:1234/v1',
    model: 'local-model',
    protocol: 'openai-chat-completions',
    structuredOutput: 'none',
  },
};

const PROVIDER_ALIASES: Readonly<Record<string, string>> = {
  claude: 'anthropic',
  google: 'gemini',
  grok: 'xai',
  'x.ai': 'xai',
  lmstudio: 'lm-studio',
};

export function normalizeProviderId(provider: string): string {
  const normalized = provider.trim().toLowerCase();
  return PROVIDER_ALIASES[normalized] ?? normalized;
}

export function resolveProviderProfile(provider: string): ProviderProfile | undefined {
  return PROVIDER_PROFILES[normalizeProviderId(provider)];
}

export function inferCoordinatorProtocol(provider: string): CoordinatorProtocol {
  return resolveProviderProfile(provider)?.protocol ?? 'openai-chat-completions';
}
