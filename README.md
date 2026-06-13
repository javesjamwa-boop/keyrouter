# KeyRouter

**BYOK AI Gateway with automatic key failover**

Drop-in replacement for provider APIs — bring your own keys, KeyRouter handles rotation automatically when one runs out.

## Supported providers
- OpenAI (gpt-4o, o3-mini…)
- Anthropic (claude-sonnet-4-6, claude-opus-4-6…)
- Google Gemini (gemini-2.0-flash, gemini-1.5-pro…)
- Mistral (mistral-large, codestral…)
- Groq (llama-3.3-70b, mixtral…)
- Qwen / Alibaba Cloud (qwen-plus, qwen-max…)
- DeepSeek (deepseek-chat, deepseek-reasoner…)

## How it works

1. Add your provider API keys in the dashboard (stored encrypted in Supabase)
2. Point your app at the KeyRouter endpoint instead of the provider directly
3. When a key hits its quota or rate limit, KeyRouter automatically tries the next key — zero downtime

## Usage

```bash
# Instead of calling OpenAI directly:
curl https://snzifncawimmhvtxtqva.supabase.co/functions/v1/proxy/openai \
  -H "Authorization: Bearer YOUR_KEYROUTER_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o","messages":[{"role":"user","content":"Hello!"}]}'
```

Works with any OpenAI-compatible SDK — just change `baseURL` and `apiKey`.

## Stack
- **Frontend**: Vanilla HTML/JS (single file, zero build step)
- **Backend**: Supabase Edge Functions (Deno)
- **Database**: Supabase Postgres (pgcrypto encrypted key storage)
- **Hosting**: Netlify

## Deploy

1. Fork this repo
2. Connect to Netlify — set publish directory to `/`
3. Set up Supabase project and run the migration in `supabase/migrations/`
4. Deploy the edge function: `supabase functions deploy proxy`
