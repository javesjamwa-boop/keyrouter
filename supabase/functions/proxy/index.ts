// KeyRouter Proxy — Supabase Edge Function
// Deploy: supabase functions deploy proxy
// Handles: OpenAI, Anthropic, Google, Mistral, Groq, Qwen (Alibaba), DeepSeek
// Core feature: automatic key failover on 429 / quota errors

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SUPABASE_SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

// ── Provider endpoint config ──────────────────────────────────────────────────
const PROVIDERS: Record<string, ProviderConfig> = {
  openai: {
    baseUrl: 'https://api.openai.com/v1',
    authHeader: (key) => ({ Authorization: `Bearer ${key}` }),
    chatPath: '/chat/completions',
    isQuotaError: (status, body) => status === 429 || (body?.error?.code === 'insufficient_quota'),
    transformRequest: (body) => body,
    transformResponse: (body) => body,
  },
  anthropic: {
    baseUrl: 'https://api.anthropic.com/v1',
    authHeader: (key) => ({ 'x-api-key': key, 'anthropic-version': '2023-06-01' }),
    chatPath: '/messages',
    isQuotaError: (status, body) => status === 429 || status === 529,
    // Convert OpenAI format → Anthropic format
    transformRequest: (body) => {
      const system = body.messages?.find((m: any) => m.role === 'system')?.content;
      const messages = (body.messages || []).filter((m: any) => m.role !== 'system');
      return {
        model: body.model || 'claude-sonnet-4-6',
        max_tokens: body.max_tokens || 4096,
        ...(system ? { system } : {}),
        messages,
        ...(body.stream ? { stream: true } : {}),
        ...(body.temperature !== undefined ? { temperature: body.temperature } : {}),
      };
    },
    // Convert Anthropic response → OpenAI format
    transformResponse: (body) => {
      if (body.type === 'error') return body;
      return {
        id: body.id,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: body.model,
        choices: [{
          index: 0,
          message: { role: 'assistant', content: body.content?.[0]?.text || '' },
          finish_reason: body.stop_reason || 'stop',
        }],
        usage: {
          prompt_tokens: body.usage?.input_tokens || 0,
          completion_tokens: body.usage?.output_tokens || 0,
          total_tokens: (body.usage?.input_tokens || 0) + (body.usage?.output_tokens || 0),
        },
      };
    },
  },
  google: {
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    authHeader: () => ({}), // Google uses ?key= param
    chatPath: '/models/{model}:generateContent',
    isQuotaError: (status, body) => status === 429 || status === 503,
    transformRequest: (body) => ({
      contents: (body.messages || []).map((m: any) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }],
      })),
      generationConfig: {
        ...(body.temperature !== undefined ? { temperature: body.temperature } : {}),
        ...(body.max_tokens ? { maxOutputTokens: body.max_tokens } : {}),
      },
    }),
    transformResponse: (body) => ({
      id: 'google-' + Date.now(),
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: body.modelVersion || 'gemini',
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: body.candidates?.[0]?.content?.parts?.[0]?.text || '',
        },
        finish_reason: body.candidates?.[0]?.finishReason?.toLowerCase() || 'stop',
      }],
      usage: {
        prompt_tokens: body.usageMetadata?.promptTokenCount || 0,
        completion_tokens: body.usageMetadata?.candidatesTokenCount || 0,
        total_tokens: body.usageMetadata?.totalTokenCount || 0,
      },
    }),
  },
  mistral: {
    baseUrl: 'https://api.mistral.ai/v1',
    authHeader: (key) => ({ Authorization: `Bearer ${key}` }),
    chatPath: '/chat/completions',
    isQuotaError: (status) => status === 429,
    transformRequest: (body) => body,
    transformResponse: (body) => body,
  },
  groq: {
    baseUrl: 'https://api.groq.com/openai/v1',
    authHeader: (key) => ({ Authorization: `Bearer ${key}` }),
    chatPath: '/chat/completions',
    isQuotaError: (status) => status === 429,
    transformRequest: (body) => body,
    transformResponse: (body) => body,
  },
  qwen: {
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    authHeader: (key) => ({ Authorization: `Bearer ${key}` }),
    chatPath: '/chat/completions',
    isQuotaError: (status, body) => status === 429 || body?.code === 'Throttling.RateQuota',
    transformRequest: (body) => body,
    transformResponse: (body) => body,
  },
  deepseek: {
    baseUrl: 'https://api.deepseek.com/v1',
    authHeader: (key) => ({ Authorization: `Bearer ${key}` }),
    chatPath: '/chat/completions',
    isQuotaError: (status) => status === 429,
    transformRequest: (body) => body,
    transformResponse: (body) => body,
  },
};

// ── Types ─────────────────────────────────────────────────────────────────────
interface ProviderConfig {
  baseUrl: string;
  authHeader: (key: string) => Record<string, string>;
  chatPath: string;
  isQuotaError: (status: number, body: any) => boolean;
  transformRequest: (body: any) => any;
  transformResponse: (body: any) => any;
}

// ── Token cost estimates per 1M tokens (prompt/completion) ────────────────────
const COSTS: Record<string, [number, number]> = {
  'gpt-4o': [5, 15], 'gpt-4o-mini': [0.15, 0.6], 'o3-mini': [1.1, 4.4],
  'claude-sonnet-4-6': [3, 15], 'claude-opus-4-6': [15, 75], 'claude-haiku-4-5': [0.8, 4],
  'gemini-2.0-flash': [0.1, 0.4], 'gemini-1.5-pro': [1.25, 5],
  'mistral-large-latest': [2, 6], 'codestral-latest': [1, 3],
  'llama-3.3-70b-versatile': [0.59, 0.79], 'llama-3.1-8b-instant': [0.05, 0.08],
  'qwen-plus': [0.4, 1.2], 'qwen-turbo': [0.05, 0.2], 'qwen-max': [1.6, 6.4],
  'deepseek-chat': [0.27, 1.1], 'deepseek-reasoner': [0.55, 2.19],
};

function estimateCost(model: string, promptTokens: number, completionTokens: number): number {
  const rates = COSTS[model] || [1, 3];
  return (promptTokens * rates[0] + completionTokens * rates[1]) / 1_000_000;
}

// ── Decrypt stored key ─────────────────────────────────────────────────────────
function decryptKey(encryptedKey: string): string {
  // Base64 fallback (production would use pgcrypto symmetric decrypt)
  try { return atob(encryptedKey); } catch { return encryptedKey; }
}

// ── Core failover request engine ───────────────────────────────────────────────
async function proxyWithFailover(
  providerName: string,
  keys: any[],
  requestBody: any,
  supabase: any,
  userId: string,
): Promise<{ response: Response; usedKeyId: string | null; failoverCount: number }> {
  const provider = PROVIDERS[providerName];
  if (!provider) throw new Error(`Unknown provider: ${providerName}`);

  const transformedBody = provider.transformRequest(requestBody);
  const isStream = requestBody.stream === true;

  let failoverCount = 0;
  let lastError = '';

  // Sort by priority (ascending = highest priority first)
  const sortedKeys = [...keys].filter(k => k.is_active).sort((a, b) => a.priority - b.priority);

  for (const key of sortedKeys) {
    const rawKey = decryptKey(key.encrypted_key);
    const startTime = Date.now();

    try {
      let url = provider.baseUrl + provider.chatPath;

      // Google uses model in path + API key as query param
      if (providerName === 'google') {
        url = url.replace('{model}', requestBody.model || 'gemini-2.0-flash') + `?key=${rawKey}`;
      }

      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...provider.authHeader(rawKey),
      };

      const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(transformedBody),
      });

      const latency = Date.now() - startTime;

      // Handle quota/rate-limit errors → failover
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        const isQuota = provider.isQuotaError(res.status, errBody);

        // Update key status in DB
        await supabase.from('api_keys').update({
          status: isQuota ? 'exhausted' : 'error',
          last_error: JSON.stringify(errBody),
          last_used_at: new Date().toISOString(),
        }).eq('id', key.id);

        lastError = `${providerName} key "${key.label}" failed (${res.status})`;

        if (isQuota) {
          failoverCount++;
          continue; // try next key
        }

        // Non-quota error (auth, bad request) — return error immediately
        return {
          response: new Response(JSON.stringify(errBody), { status: res.status, headers: { 'Content-Type': 'application/json', 'x-keyrouter-key': key.label } }),
          usedKeyId: key.id,
          failoverCount,
        };
      }

      // Success — update key health
      await supabase.from('api_keys').update({
        status: 'healthy',
        last_used_at: new Date().toISOString(),
        last_error: null,
        total_requests: key.total_requests + 1,
      }).eq('id', key.id);

      if (isStream) {
        // Pass stream straight through
        return {
          response: new Response(res.body, {
            headers: {
              'Content-Type': 'text/event-stream',
              'Cache-Control': 'no-cache',
              'x-keyrouter-provider': providerName,
              'x-keyrouter-key': key.label,
              'x-keyrouter-failovers': String(failoverCount),
            },
          }),
          usedKeyId: key.id,
          failoverCount,
        };
      }

      const responseBody = await res.json();
      const transformed = provider.transformResponse(responseBody);

      // Extract token counts for logging
      const promptTokens = transformed.usage?.prompt_tokens || 0;
      const completionTokens = transformed.usage?.completion_tokens || 0;

      // Log request
      await supabase.from('request_logs').insert({
        user_id: userId,
        api_key_id: key.id,
        provider: providerName,
        model: requestBody.model || 'unknown',
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
        cost_usd: estimateCost(requestBody.model || '', promptTokens, completionTokens),
        latency_ms: latency,
        status_code: res.status,
        failover_count: failoverCount,
      });

      return {
        response: new Response(JSON.stringify(transformed), {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'x-keyrouter-provider': providerName,
            'x-keyrouter-key': key.label,
            'x-keyrouter-failovers': String(failoverCount),
          },
        }),
        usedKeyId: key.id,
        failoverCount,
      };

    } catch (err) {
      lastError = String(err);
      failoverCount++;
      continue;
    }
  }

  // All keys exhausted
  await supabase.from('request_logs').insert({
    user_id: userId,
    provider: providerName,
    model: requestBody.model || 'unknown',
    status_code: 402,
    error: 'All keys exhausted: ' + lastError,
    failover_count: failoverCount,
  });

  return {
    response: new Response(JSON.stringify({
      error: {
        type: 'all_keys_exhausted',
        message: `All ${providerName} API keys are exhausted or rate-limited. Add more keys in your KeyRouter dashboard.`,
        failover_attempts: failoverCount,
        provider: providerName,
      }
    }), { status: 402, headers: { 'Content-Type': 'application/json' } }),
    usedKeyId: null,
    failoverCount,
  };
}

// ── Edge Function entry point ─────────────────────────────────────────────────
Deno.serve(async (req: Request) => {
  // CORS preflight
  if (req.method === 'OPTIONS') {
    return new Response(null, {
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, x-api-key',
      },
    });
  }

  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), { status: 405 });
  }

  // Parse route: /functions/v1/proxy/{provider}
  const url = new URL(req.url);
  const pathParts = url.pathname.split('/').filter(Boolean);
  const providerName = pathParts[pathParts.length - 1]?.toLowerCase();

  if (!providerName || !PROVIDERS[providerName]) {
    return new Response(JSON.stringify({
      error: 'Unknown provider. Use: /proxy/openai, /proxy/anthropic, /proxy/google, /proxy/mistral, /proxy/groq, /proxy/qwen, /proxy/deepseek'
    }), { status: 400, headers: { 'Content-Type': 'application/json' } });
  }

  // Authenticate with KeyRouter API key
  const authHeader = req.headers.get('Authorization') || '';
  const apiKey = authHeader.replace('Bearer ', '').trim();

  if (!apiKey) {
    return new Response(JSON.stringify({ error: 'Missing Authorization header' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
  }

  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);

  // Look up user by router_api_key
  const { data: profile, error: profileErr } = await supabase
    .from('profiles')
    .select('id, router_api_key')
    .eq('router_api_key', apiKey)
    .single();

  if (profileErr || !profile) {
    return new Response(JSON.stringify({ error: 'Invalid API key' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
  }

  // Get user's keys for this provider
  const { data: keys, error: keysErr } = await supabase
    .from('api_keys')
    .select('*')
    .eq('user_id', profile.id)
    .eq('provider', providerName)
    .eq('is_active', true)
    .order('priority', { ascending: true });

  if (keysErr || !keys || keys.length === 0) {
    return new Response(JSON.stringify({
      error: `No active ${providerName} keys found. Add keys in your KeyRouter dashboard.`,
      dashboard: 'https://keyrouter.app'
    }), { status: 404, headers: { 'Content-Type': 'application/json' } });
  }

  // Parse request body
  let requestBody: any;
  try {
    requestBody = await req.json();
  } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON body' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
  }

  // Run proxy with failover
  try {
    const { response } = await proxyWithFailover(providerName, keys, requestBody, supabase, profile.id);
    // Add CORS headers
    const newHeaders = new Headers(response.headers);
    newHeaders.set('Access-Control-Allow-Origin', '*');
    return new Response(response.body, { status: response.status, headers: newHeaders });
  } catch (err) {
    return new Response(JSON.stringify({ error: String(err) }), {
      status: 500,
      headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
    });
  }
});
