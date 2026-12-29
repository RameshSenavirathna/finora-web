'use strict';

/**
 * Zero-dependency LLM client for Miss. Finora using Node 22+ built-in fetch.
 * Supports:
 *  - Google Gemini API (`GEMINI_API_KEY`, default model `gemini-2.5-flash`)
 *  - OpenAI-compatible APIs (`OPENAI_API_KEY`, optional `OPENAI_BASE_URL` for Groq/OpenRouter/DeepSeek/Ollama)
 *
 * API keys stay strictly server-side and are never returned to the browser.
 */

function getAiConfig() {
  const forced = (process.env.FINORA_AI_PROVIDER || '').trim().toLowerCase();
  const geminiKey = (process.env.GEMINI_API_KEY || '').trim();
  const openaiKey = (process.env.OPENAI_API_KEY || '').trim();
  const openaiBase = (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').trim().replace(/\/+$/, '');
  const modelOverride = (process.env.FINORA_AI_MODEL || process.env.OPENAI_MODEL || process.env.GEMINI_MODEL || '').trim();

  if ((forced === 'gemini' || !forced) && geminiKey) {
    return {
      configured: true,
      provider: 'gemini',
      provider_label: 'Google Gemini',
      model: modelOverride || 'gemini-2.5-flash',
      apiKey: geminiKey,
    };
  }
  if ((forced === 'openai' || !forced) && openaiKey) {
    return {
      configured: true,
      provider: 'openai',
      provider_label: openaiBase.includes('openai.com') ? 'OpenAI' : 'OpenAI-Compatible',
      model: modelOverride || 'gpt-4o-mini',
      apiKey: openaiKey,
      baseUrl: openaiBase,
    };
  }
  return {
    configured: false,
    provider: 'local',
    provider_label: 'Local Smart Engine',
    model: 'built-in',
    apiKey: '',
  };
}

function getPublicAiStatus() {
  const cfg = getAiConfig();
  return {
    configured: cfg.configured,
    provider: cfg.provider,
    provider_label: cfg.provider_label,
    model: cfg.model,
  };
}

async function callGemini({ apiKey, model, systemPrompt, history, userMessage, timeoutMs = 15000 }) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const contents = [];
  for (const h of history.slice(-8)) {
    contents.push({
      role: h.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: String(h.content || '').slice(0, 1200) }],
    });
  }
  contents.push({ role: 'user', parts: [{ text: userMessage }] });

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: ctrl.signal,
      body: JSON.stringify({
        system_instruction: { parts: [{ text: systemPrompt }] },
        contents,
        generationConfig: {
          temperature: 0.4,
          maxOutputTokens: 550,
        },
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data?.error?.message || `Gemini HTTP ${res.status}`);
    }
    const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('').trim();
    if (!text) throw new Error('Gemini returned an empty response.');
    return text;
  } finally {
    clearTimeout(timer);
  }
}

async function callOpenAiCompat({ apiKey, baseUrl, model, systemPrompt, history, userMessage, timeoutMs = 15000 }) {
  const url = `${baseUrl}/chat/completions`;
  const messages = [{ role: 'system', content: systemPrompt }];
  for (const h of history.slice(-8)) {
    messages.push({
      role: h.role === 'assistant' ? 'assistant' : 'user',
      content: String(h.content || '').slice(0, 1200),
    });
  }
  messages.push({ role: 'user', content: userMessage });

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      signal: ctrl.signal,
      body: JSON.stringify({
        model,
        messages,
        temperature: 0.4,
        max_tokens: 550,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data?.error?.message || `LLM HTTP ${res.status}`);
    }
    const text = data?.choices?.[0]?.message?.content?.trim();
    if (!text) throw new Error('LLM returned an empty response.');
    return text;
  } finally {
    clearTimeout(timer);
  }
}

async function askLiveLlm({ systemPrompt, history = [], userMessage, fetchImpl = null }) {
  const cfg = getAiConfig();
  if (!cfg.configured) {
    return { ok: false, provider: 'local', reason: 'No API key configured.' };
  }
  const origFetch = global.fetch;
  if (fetchImpl) global.fetch = fetchImpl;
  try {
    let text;
    if (cfg.provider === 'gemini') {
      text = await callGemini({
        apiKey: cfg.apiKey,
        model: cfg.model,
        systemPrompt,
        history,
        userMessage,
      });
    } else {
      text = await callOpenAiCompat({
        apiKey: cfg.apiKey,
        baseUrl: cfg.baseUrl,
        model: cfg.model,
        systemPrompt,
        history,
        userMessage,
      });
    }
    return { ok: true, text, provider: cfg.provider, provider_label: cfg.provider_label, model: cfg.model };
  } catch (err) {
    return { ok: false, provider: cfg.provider, reason: err.message || 'LLM request failed.' };
  } finally {
    if (fetchImpl) global.fetch = origFetch;
  }
}

module.exports = {
  getAiConfig,
  getPublicAiStatus,
  askLiveLlm,
};
