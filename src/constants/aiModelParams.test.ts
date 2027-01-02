import { describe, expect, it } from 'vitest';
import {
  NUMBER_PARAM_FIELDS,
  PARAM_BOUNDS,
  PROVIDER_PARAM_KEYS,
  REASONING_EFFORT_OPTIONS,
  STRUCTURED_OUTPUT_POLICIES,
  hasAnyParams,
  validateAiModelParams,
  type AiModelParams,
} from './aiModelParams';
import { PROVIDER_TYPES, type ProviderType } from './aiProviders';

interface Case {
  name: string;
  providerType: ProviderType;
  params: AiModelParams;
  expectErrors: boolean;
  errorIncludes?: string;
}

// Mirrors the server-side table in
// packages/server/src/rbac/constants/aiModelParams.test.ts — the drift guard.
const cases: Case[] = [
  {
    name: 'openai full valid set',
    providerType: 'openai',
    params: {
      temperature: 0.7,
      topP: 0.9,
      frequencyPenalty: 0.5,
      presencePenalty: -0.5,
      maxTokens: 4096,
      stopSequences: ['END'],
      verbosity: 'low',
      reasoningEffort: 'minimal',
      maxRetries: 3,
      requestTimeoutMs: 60_000,
      recursionLimit: 64,
      runTimeoutMs: 120_000,
      structuredOutputPolicy: 'auto',
      extra: { seed: 42 },
    },
    expectErrors: false,
  },
  { name: 'context window above maxTokens', providerType: 'openai-compatible', params: { contextWindow: 32_768, maxTokens: 4096 }, expectErrors: false },
  { name: 'maxTokens at the context window', providerType: 'ollama', params: { contextWindow: 8192, maxTokens: 8192 }, expectErrors: true, errorIncludes: "'contextWindow'" },
  { name: 'anthropic valid thinking config', providerType: 'anthropic', params: { maxTokens: 16_000, thinkingBudgetTokens: 4096, topK: 40 }, expectErrors: false },
  { name: 'google valid set', providerType: 'google', params: { temperature: 1.5, topK: 40, thinkingBudgetTokens: -1, apiVersion: 'v1beta' }, expectErrors: false },
  { name: 'openai rejects topK', providerType: 'openai', params: { topK: 40 }, expectErrors: true, errorIncludes: "'topK'" },
  { name: 'anthropic rejects frequencyPenalty', providerType: 'anthropic', params: { frequencyPenalty: 1 }, expectErrors: true, errorIncludes: "'frequencyPenalty'" },
  { name: 'google rejects extra', providerType: 'google', params: { extra: { a: 1 } }, expectErrors: true, errorIncludes: "'extra'" },
  { name: 'google rejects requestTimeoutMs', providerType: 'google', params: { requestTimeoutMs: 30_000 }, expectErrors: true, errorIncludes: "'requestTimeoutMs'" },
  { name: 'anthropic temperature above 1 rejected', providerType: 'anthropic', params: { temperature: 1.5 }, expectErrors: true, errorIncludes: "'temperature'" },
  { name: 'recursionLimit below 8 rejected', providerType: 'openai', params: { recursionLimit: 4 }, expectErrors: true, errorIncludes: "'recursionLimit'" },
  { name: 'anthropic thinking requires maxTokens', providerType: 'anthropic', params: { thinkingBudgetTokens: 4096 }, expectErrors: true, errorIncludes: "'maxTokens'" },
  { name: 'anthropic maxTokens must exceed budget', providerType: 'anthropic', params: { maxTokens: 2048, thinkingBudgetTokens: 4096 }, expectErrors: true, errorIncludes: 'greater than' },
  { name: 'anthropic effort minimal rejected', providerType: 'anthropic', params: { reasoningEffort: 'minimal' }, expectErrors: true, errorIncludes: "'minimal'" },
  { name: 'google thinking budget above 32768 rejected', providerType: 'google', params: { thinkingBudgetTokens: 64_000 }, expectErrors: true, errorIncludes: '32768' },
  { name: 'openai rejects 5 stop sequences', providerType: 'openai', params: { stopSequences: ['a', 'b', 'c', 'd', 'e'] }, expectErrors: true, errorIncludes: "'stopSequences'" },
  { name: 'extra blocked key stream rejected', providerType: 'openai', params: { extra: { stream: true } }, expectErrors: true, errorIncludes: 'reserved' },
  { name: 'azure-openai accepts openai keys plus apiVersion', providerType: 'azure-openai', params: { reasoningEffort: 'minimal', apiVersion: '2024-10-21' }, expectErrors: false },
  { name: 'groq rejects verbosity', providerType: 'groq', params: { verbosity: 'low' }, expectErrors: true, errorIncludes: "'verbosity'" },
  { name: 'mistral rejects stopSequences', providerType: 'mistral', params: { stopSequences: ['END'] }, expectErrors: true, errorIncludes: "'stopSequences'" },
  { name: 'cohere rejects topP', providerType: 'cohere', params: { topP: 0.9 }, expectErrors: true, errorIncludes: "'topP'" },
  { name: 'ollama allows topK', providerType: 'ollama', params: { topK: 20, maxTokens: 256 }, expectErrors: false },
  { name: 'xai rejects topP', providerType: 'xai', params: { topP: 0.9 }, expectErrors: true, errorIncludes: "'topP'" },
  { name: 'deepseek rejects verbosity', providerType: 'deepseek', params: { verbosity: 'high' }, expectErrors: true, errorIncludes: "'verbosity'" },
  { name: 'bedrock rejects extra', providerType: 'bedrock', params: { extra: { a: 1 } }, expectErrors: true, errorIncludes: "'extra'" },
  { name: 'openrouter mirrors openai keys', providerType: 'openrouter', params: { reasoningEffort: 'minimal', extra: { seed: 2 } }, expectErrors: false },
  { name: 'empty params valid', providerType: 'anthropic', params: {}, expectErrors: false },
  { name: 'plain structured output works for google', providerType: 'google', params: { structuredOutputPolicy: 'plain' }, expectErrors: false },
];

// Guard against the server/frontend mirrors drifting: this hardcoded list must
// match PROVIDER_TYPES in packages/server/src/rbac/constants/aiProviders.ts.
const EXPECTED_PROVIDER_TYPES = [
  'openai',
  'anthropic',
  'google',
  'openai-compatible',
  'azure-openai',
  'groq',
  'mistral',
  'cohere',
  'ollama',
  'xai',
  'deepseek',
  'cerebras',
  'bedrock',
  'fireworks',
  'together',
  'openrouter',
  'aiapi-network',
] as const;

describe('validateAiModelParams (frontend mirror)', () => {
  for (const c of cases) {
    it(c.name, () => {
      const errors = validateAiModelParams(c.params, c.providerType);
      if (c.expectErrors) {
        expect(errors.length).toBeGreaterThan(0);
        if (c.errorIncludes) {
          expect(errors.join('; ')).toContain(c.errorIncludes);
        }
      } else {
        expect(errors).toEqual([]);
      }
    });
  }
});

describe('UI metadata consistency', () => {
  it('matches the expected provider type list (mirror-sync guard)', () => {
    expect([...PROVIDER_TYPES]).toEqual([...EXPECTED_PROVIDER_TYPES]);
  });

  it('covers every provider type in PROVIDER_PARAM_KEYS and REASONING_EFFORT_OPTIONS', () => {
    for (const providerType of PROVIDER_TYPES) {
      expect(PROVIDER_PARAM_KEYS[providerType].length).toBeGreaterThan(0);
      expect(PROVIDER_PARAM_KEYS[providerType]).toContain('structuredOutputPolicy');
      expect(REASONING_EFFORT_OPTIONS[providerType]).toBeDefined();
    }
  });

  it('allows every structured-output policy for every provider', () => {
    for (const providerType of PROVIDER_TYPES) {
      for (const structuredOutputPolicy of STRUCTURED_OUTPUT_POLICIES) {
        expect(validateAiModelParams({ structuredOutputPolicy }, providerType)).toEqual([]);
      }
    }
  });

  it('rejects an invalid structured-output policy defensively', () => {
    const params: AiModelParams = JSON.parse('{"structuredOutputPolicy":"invalid"}');
    expect(validateAiModelParams(params, 'openai').join('; ')).toContain('structuredOutputPolicy');
  });

  it('keeps number-field bounds in sync with PARAM_BOUNDS', () => {
    for (const field of NUMBER_PARAM_FIELDS) {
      const bounds = PARAM_BOUNDS[field.key as keyof typeof PARAM_BOUNDS];
      expect(bounds, `missing bounds for ${field.key}`).toBeDefined();
      expect(field.min).toBe(bounds.min);
      expect(field.max).toBe(bounds.max);
    }
  });

  it('only lists fields that at least one provider accepts', () => {
    const allAllowed = new Set(Object.values(PROVIDER_PARAM_KEYS).flat());
    for (const field of NUMBER_PARAM_FIELDS) {
      expect(allAllowed.has(field.key), `${field.key} not allowed anywhere`).toBe(true);
    }
  });
});

describe('hasAnyParams', () => {
  it('detects meaningful values', () => {
    expect(hasAnyParams(null)).toBe(false);
    expect(hasAnyParams({})).toBe(false);
    expect(hasAnyParams({ temperature: 0 })).toBe(true);
  });
});
