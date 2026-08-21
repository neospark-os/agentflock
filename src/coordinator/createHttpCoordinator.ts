import type { GroupConfig } from '../config/types.js';
import { HttpCoordinator } from './HttpCoordinator.js';
import { resolveProviderProfile } from './providerProfiles.js';

export function createHttpCoordinator(
  config: GroupConfig['coordinator'],
  apiKey?: string,
): HttpCoordinator {
  const profile = resolveProviderProfile(config.provider);
  return new HttpCoordinator({
    baseUrl: config.baseUrl,
    ...(apiKey ? { apiKey } : {}),
    model: config.model,
    timeoutMs: config.timeoutMs ?? 60_000,
    structuredOutput: config.structuredOutput ?? profile?.structuredOutput ?? 'json_object',
    protocol: config.protocol,
    reasoningSplit: config.reasoningSplit,
    ...(profile?.headers ? { extraHeaders: profile.headers } : {}),
  });
}
